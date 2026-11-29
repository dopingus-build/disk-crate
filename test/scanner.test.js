'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const dbMod = require('../js/db.js');
const scannerManagerMod = require('../js/scanner-manager.js');
const scannerWorkerMod = require('../js/scanner-worker.js');

const MANAGER_PATH = path.join(__dirname, '..', 'js', 'scanner-manager.js');
const UI_PATH = path.join(__dirname, '..', 'js', 'scanner-ui.js');

function makeMockCacheStorage() {
  const buckets = new Map();
  return {
    async has(name) {
      return buckets.has(name);
    },
    async open(name) {
      if (!buckets.has(name)) {
        buckets.set(name, new Map());
      }
      const map = buckets.get(name);
      return {
        async put(key, response) {
          const urlKey = typeof key === 'string' ? key : key.url;
          const bytes = Buffer.from(await response.arrayBuffer());
          const headers = new Map();
          if (response.headers && typeof response.headers.forEach === 'function') {
            response.headers.forEach((v, k) => headers.set(k.toLowerCase(), v));
          }
          map.set(urlKey, { bytes, headers, status: response.status || 200 });
        },
        async match(key) {
          const urlKey = typeof key === 'string' ? key : key.url;
          const hit = map.get(urlKey);
          if (!hit) return undefined;
          return {
            ok: true,
            status: hit.status,
            headers: { get: (k) => hit.headers.get(String(k).toLowerCase()) || null },
            async arrayBuffer() {
              return hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength);
            },
            async json() {
              return JSON.parse(hit.bytes.toString('utf8'));
            }
          };
        },
        async delete(key) {
          const urlKey = typeof key === 'string' ? key : key.url;
          return map.delete(urlKey);
        }
      };
    },
    async delete(name) {
      return buckets.delete(name);
    },
    _buckets: buckets
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map
  };
}

describe('Phase 3a Scanner Manifest, Manager, Integrity Verification & Wipe', () => {
  it('validates manifest schema, safe relative paths, hex digests, base URL overrides, and byte formatting', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);

    assert.deepEqual(scannerManagerMod.validateManifest(manifest), { valid: true, errors: [] });

    // Reject path traversal, bad sha256, duplicate pack ids, and wrong schemaVersion
    const badSchema = scannerManagerMod.validateManifest(Object.assign({}, manifest, { schemaVersion: 2 }));
    assert.equal(badSchema.valid, false);

    const dupIds = scannerManagerMod.validateManifest({
      schemaVersion: 1,
      packs: [manifest.packs[0], manifest.packs[0]]
    });
    assert.equal(dupIds.valid, false);
    assert.ok(dupIds.errors.some((e) => e.includes('duplicate')));

    const traversal = scannerManagerMod.validateManifest({
      schemaVersion: 1,
      packs: [
        {
          id: 'bad-pack',
          totalBytes: 10,
          files: [{ path: '../evil.wasm', bytes: 10, sha256: 'a'.repeat(64) }]
        }
      ]
    });
    assert.equal(traversal.valid, false);

    const badSha = scannerManagerMod.validateManifest({
      schemaVersion: 1,
      packs: [
        {
          id: 'bad-sha',
          totalBytes: 10,
          files: [{ path: 'ok.wasm', bytes: 10, sha256: 'not-hex' }]
        }
      ]
    });
    assert.equal(badSha.valid, false);

    // Base URL resolution: allow relative ./ & https://, reject javascript:/data:
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('', {}), './scanner-assets/v1/');
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=./custom/assets', {}), './custom/assets/');
    assert.equal(
      scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=https://example.test/scanner', {}),
      'https://example.test/scanner/'
    );
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=javascript:alert(1)', {}), './scanner-assets/v1/');
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=../escape', {}), './scanner-assets/v1/');

    assert.equal(scannerManagerMod.formatBytes(0), '0 B');
    assert.equal(scannerManagerMod.formatBytes(54), '54 B');
    assert.equal(scannerManagerMod.formatBytes(2048), '2.0 KB');
    assert.equal(scannerManagerMod.formatBytes(5 * 1024 * 1024), '5.00 MB');
  });

  it('detects camera, Worker, WebAssembly, Cache Storage, and native EAN-13 capabilities safely', async () => {
    const fullCaps = await scannerManagerMod.detectCapabilities({
      navigator: { mediaDevices: { getUserMedia() {} } },
      Worker: function () {},
      WebAssembly: {},
      caches: { open() {} },
      BarcodeDetector: {
        async getSupportedFormats() { return ['qr_code', 'ean_13']; }
      }
    });
    assert.deepEqual(fullCaps, {
      getUserMedia: true,
      Worker: true,
      WebAssembly: true,
      caches: true,
      nativeEan13: true
    });

    const missingCaps = await scannerManagerMod.detectCapabilities({
      BarcodeDetector: {
        async getSupportedFormats() { throw new Error('unsupported'); }
      }
    });
    assert.deepEqual(missingCaps, {
      getUserMedia: false,
      Worker: false,
      WebAssembly: false,
      caches: false,
      nativeEan13: false
    });
  });

  it('verifies SHA-256 on pack downloads, rejects tampered bytes with 0 cache writes, works offline, and wipes without touching Hunt/Owned DB', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const validWasm = buildEngineShellWasmBytes();
    const validManifest = buildScannerManifest(validWasm);

    const storage = makeMemoryStorage();
    const cachesImpl = makeMockCacheStorage();
    const dbClient = dbMod.createDbClient({ indexedDBImpl: null });

    // Seed Hunt tracks & Owned release in IndexedDB/fallback to assert Wipe leaves them 100% untouched
    await dbClient.putTrackCache({
      releaseKey: 'catno:cpca-1004',
      catNo: 'CPCA-1004',
      trackSource: 'musicbrainz',
      tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: "Ryu's Theme" }]
    });
    await dbClient.putManualTracks({
      releaseKey: 'catno:cpca-1004',
      trackSource: 'manual',
      tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Custom Track' }]
    });
    await dbClient.putOwnedRelease({
      id: 'own-cpca-1004',
      artist: 'Capcom',
      title: 'Breath of Fire III OST',
      category: 'Game',
      catNo: 'CPCA-1004',
      createdAt: 1000,
      clientUpdatedAt: 1000,
      dirty: 1
    });

    // 1) Tampered bytes -> rejected with ZERO Cache Storage bucket creation
    let serveTampered = true;
    let offline = false;
    const manager = scannerManagerMod.createScannerManager({
      baseUrl: 'https://dopingus-build.github.io/disk-crate/scanner-assets/v1/',
      cachesImpl,
      storage,
      db: dbClient,
      ResponseCtor: Response,
      fetchImpl: async (url) => {
        if (offline) throw new Error('Offline simulated');
        if (String(url).endsWith('manifest.json')) {
          return new Response(JSON.stringify(validManifest), { status: 200 });
        }
        if (String(url).endsWith('engine-shell.wasm')) {
          const payload = serveTampered ? Uint8Array.from(validWasm, (b, idx) => (idx === validWasm.length - 1 ? b ^ 0xff : b)) : validWasm;
          return new Response(payload, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const mf = await manager.fetchManifest();
    const preStatus = await manager.getPackStatus(mf);
    assert.equal(preStatus.ready, false);
    assert.equal(await cachesImpl.has(scannerManagerMod.CACHE_BUCKET_NAME), false);

    const badDl = await manager.downloadPack('engine-shell', mf);
    assert.equal(badDl.ok, false);
    assert.ok(badDl.error.includes('SHA-256 verification failed'));
    assert.equal(await cachesImpl.has(scannerManagerMod.CACHE_BUCKET_NAME), false);
    assert.equal(storage.getItem(scannerManagerMod.SCANNER_STATE_KEY), null);

    // 2) Valid download -> verified & cached, readable 100% offline
    serveTampered = false;
    const progressEvents = [];
    const goodDl = await manager.downloadAllAvailablePacks(mf, (ev) => progressEvents.push(ev));
    assert.equal(goodDl.ok, true);
    assert.equal(progressEvents.length, 1);
    assert.equal(await cachesImpl.has(scannerManagerMod.CACHE_BUCKET_NAME), true);

    offline = true;
    const offlineMf = await manager.fetchManifest();
    assert.equal(offlineMf.schemaVersion, 1);
    const readyStatus = await manager.getPackStatus(offlineMf);
    assert.equal(readyStatus.ready, true);
    assert.equal(readyStatus.installedBytes, validWasm.length);

    const cachedBytes = await manager.readCachedFileBytes('engine-shell.wasm', mf.packs[0].files[0].sha256);
    assert.equal(Buffer.from(cachedBytes).equals(Buffer.from(validWasm)), true);

    // 3) Per-pack delete & full Wipe with onBeforeWipe hook
    await manager.deletePack('engine-shell', offlineMf);
    assert.equal((await manager.getPackStatus(offlineMf)).ready, false);

    offline = false;
    await manager.downloadPack('engine-shell', mf);
    assert.equal((await manager.getPackStatus(mf)).ready, true);

    let beforeWipeCalled = false;
    const wipeRes = await manager.wipeAll({
      onBeforeWipe: async () => { beforeWipeCalled = true; }
    });
    assert.equal(beforeWipeCalled, true);
    assert.equal(wipeRes.ok, true);
    assert.equal(wipeRes.cacheDeleted, true);
    assert.equal(await cachesImpl.has(scannerManagerMod.CACHE_BUCKET_NAME), false);
    assert.equal(storage.getItem(scannerManagerMod.SCANNER_STATE_KEY), null);

    // Guarantee ZERO damage to Hunt track_cache, manual_tracks, and Owned Collection
    assert.ok(await dbClient.getTrackCache('catno:cpca-1004'));
    assert.ok(await dbClient.getManualTracks('catno:cpca-1004'));
    assert.equal((await dbClient.getAllOwnedReleases()).length, 1);
    assert.equal((await dbClient.getOwnedRelease('own-cpca-1004')).catNo, 'CPCA-1004');
  });

  it('instantiates single-threaded engine-shell.wasm in scanner-worker.js, processes luma telemetry, and shuts down cleanly', async () => {
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();

    const worker = scannerWorkerMod.createScannerWorkerCore();
    const uninitFrame = await worker.handleMessage({ type: 'frame', sampleLuma: 100 });
    assert.equal(uninitFrame.type, 'error');

    const readyReply = await worker.handleMessage({ type: 'init', wasmBytes, nativeEan13: true });
    assert.deepEqual(readyReply, {
      type: 'ready',
      stage: '3a',
      engineVersion: 1,
      ping: 301,
      nativeEan13: true,
      memoryMode: 'single-threaded-wasm'
    });
    assert.equal(worker.isReady(), true);

    const darkFrame = await worker.handleMessage({ type: 'frame', width: 640, height: 480, sampleLuma: 20 });
    assert.equal(darkFrame.hint, 'low-light');
    assert.equal(darkFrame.framesProcessed, 1);

    const glareFrame = await worker.handleMessage({ type: 'frame', width: 640, height: 480, sampleLuma: 248 });
    assert.equal(glareFrame.hint, 'glare');
    assert.equal(glareFrame.framesProcessed, 2);

    const normalPixels = new Uint8ClampedArray([120, 120, 120, 255, 130, 130, 130, 255]);
    const normalFrame = await worker.handleMessage({ type: 'frame', pixels: normalPixels });
    assert.equal(normalFrame.hint, 'ready');
    assert.equal(normalFrame.luma, 125);
    assert.equal(normalFrame.framesProcessed, 3);

    const stopReply = await worker.handleMessage({ type: 'shutdown' });
    assert.deepEqual(stopReply, { type: 'stopped' });
    assert.equal(worker.isReady(), false);
  });

  it('builds, SHA-256 verifies, and extracts release assets in fetch-scanner-assets.mjs while rejecting tampered tarballs', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest, sha256HexSync } = await import('../scripts/build-scanner-assets.mjs');
    const { fetchAndVerifyScannerAssets, verifyManifestFilesOnDisk } = await import('../scripts/fetch-scanner-assets.mjs');
    const { execFileSync } = require('node:child_process');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-scanner-test-'));
    try {
      const stageDir = path.join(tmpRoot, 'stage');
      const extractDir = path.join(tmpRoot, 'out');
      const tarPath = path.join(tmpRoot, 'scanner-assets-v1.tar.gz');
      fs.mkdirSync(stageDir, { recursive: true });

      const wasmBytes = buildEngineShellWasmBytes();
      const manifest = buildScannerManifest(wasmBytes);
      fs.writeFileSync(path.join(stageDir, 'engine-shell.wasm'), wasmBytes);
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
      execFileSync(
        'tar',
        ['-czf', tarPath, '-C', stageDir, 'manifest.json', 'engine-shell.wasm'],
        { env: Object.assign({}, process.env, { COPYFILE_DISABLE: '1' }) }
      );
      const expectedSha = sha256HexSync(fs.readFileSync(tarPath));

      const okRes = await fetchAndVerifyScannerAssets({
        localFile: tarPath,
        outDir: extractDir,
        expectedSha256: expectedSha
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.verifiedFiles, 1);
      assert.equal(verifyManifestFilesOnDisk(extractDir).verifiedFiles, 1);

      const badExtractDir = path.join(tmpRoot, 'bad-out');
      await assert.rejects(
        () => fetchAndVerifyScannerAssets({ localFile: tarPath, outDir: badExtractDir, expectedSha256: '0'.repeat(64) }),
        /SHA-256 mismatch/
      );
      assert.equal(fs.existsSync(badExtractDir), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('attaches scannerManager and scannerUI to window.DiskCrate with strict window.CDHunt alias parity', () => {
    const context = { console, URL, URLSearchParams, TextDecoder, TextEncoder };
    context.window = context;
    context.self = context;
    context.globalThis = context;
    vm.createContext(context);

    vm.runInContext(fs.readFileSync(MANAGER_PATH, 'utf8'), context, { filename: MANAGER_PATH });
    vm.runInContext(fs.readFileSync(UI_PATH, 'utf8'), context, { filename: UI_PATH });

    assert.equal(context.DiskCrate, context.CDHunt);
    assert.ok(context.DiskCrate.scannerManager);
    assert.ok(context.DiskCrate.scannerUI);
    assert.equal(context.DiskCrate.scannerManager, context.CDHunt.scannerManager);
    assert.equal(context.DiskCrate.scannerUI, context.CDHunt.scannerUI);
  });

  it('covers scanner-manager validation, download error guards, offline cache corruption, and config overrides', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);

    // validateManifest negative branches
    assert.equal(scannerManagerMod.validateManifest(null).valid, false);
    assert.equal(scannerManagerMod.validateManifest([]).valid, false);
    assert.equal(scannerManagerMod.validateManifest({ schemaVersion: 1, packs: 'nope' }).valid, false);
    assert.equal(
      scannerManagerMod.validateManifest({
        schemaVersion: 1,
        packs: [null, { id: 'p1', totalBytes: -1, files: 'nope' }, { id: 'p2', totalBytes: 1, files: [null, { path: '/abs', bytes: -1, sha256: 'a'.repeat(64) }] }]
      }).valid,
      false
    );

    assert.equal(
      scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=http://[::1', { scannerAssetsBaseUrl: 'https://cdn.example/scan' }),
      'https://cdn.example/scan/'
    );
    await assert.rejects(() => scannerManagerMod.sha256Hex(wasmBytes, {}), /Web Crypto subtle\.digest is unavailable/);

    const cachesImpl = makeMockCacheStorage();
    let mode = 'good';
    const mgr = scannerManagerMod.createScannerManager({
      baseUrl: 'https://example.test/scanner/',
      cachesImpl,
      cryptoImpl: globalThis.crypto,
      ResponseCtor: Response,
      fetchImpl: async (url) => {
        if (mode === 'throw') throw new Error('boom');
        if (mode === '404') return new Response('missing', { status: 404 });
        if (String(url).endsWith('manifest.json')) {
          if (mode === 'bad-manifest') return new Response(JSON.stringify({ schemaVersion: 9 }), { status: 200 });
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (mode === 'bad-size') {
          return new Response(new Uint8Array([1, 2]), { status: 200 });
        }
        return new Response(wasmBytes, { status: 200 });
      }
    });

    assert.equal(await mgr.readCachedFileBytes('engine-shell.wasm'), null);
    mode = 'bad-manifest';
    await assert.rejects(() => mgr.fetchManifest(), /Invalid scanner manifest/);
    mode = '404';
    await assert.rejects(() => mgr.fetchManifest(), /Manifest HTTP 404/);
    mode = 'good';
    await mgr.fetchManifest();

    assert.equal((await mgr.downloadPack('missing-pack', manifest)).ok, false);
    assert.equal((await mgr.downloadPack('barcode-wasm', manifest)).ok, false);

    mode = 'throw';
    assert.match((await mgr.downloadPack('engine-shell', manifest)).error, /Failed to download/);
    mode = '404';
    assert.match((await mgr.downloadPack('engine-shell', manifest)).error, /HTTP 404/);
    mode = 'bad-size';
    assert.match((await mgr.downloadPack('engine-shell', manifest)).error, /Size mismatch/);

    const noFetchMgr = scannerManagerMod.createScannerManager({ baseUrl: './scanner-assets/v1/', fetchImpl: null, cachesImpl });
    assert.match((await noFetchMgr.downloadPack('engine-shell', manifest)).error, /Network fetch is unavailable/);

    const noCacheMgr = scannerManagerMod.createScannerManager({
      baseUrl: './scanner-assets/v1/',
      fetchImpl: async () => new Response(wasmBytes, { status: 200 }),
      cachesImpl: null
    });
    assert.match((await noCacheMgr.downloadPack('engine-shell', manifest)).error, /Cache Storage is unavailable/);

    // Verify good download + corrupted cache rejection in readCachedFileBytes
    mode = 'good';
    assert.equal((await mgr.downloadPack('engine-shell', manifest)).ok, true);
    await assert.rejects(
      () => mgr.readCachedFileBytes('engine-shell.wasm', 'f'.repeat(64)),
      /Cached scanner asset corrupted/
    );
  });

  it('covers scanner-worker error paths, DedicatedWorkerGlobalScope onmessage, CLI runners, and db clearScannerCoverIndex', async () => {
    const { buildEngineShellWasmBytes, sha256HexSync, runCli: runBuildCli } = await import('../scripts/build-scanner-assets.mjs');
    const {
      fetchAndVerifyScannerAssets,
      verifyManifestFilesOnDisk,
      parseCliArgs,
      runCli: runFetchCli
    } = await import('../scripts/fetch-scanner-assets.mjs');

    // scanner-worker edge cases + real DedicatedWorkerGlobalScope VM runtime
    const worker = scannerWorkerMod.createScannerWorkerCore();
    assert.equal((await worker.handleMessage({ type: 'init', wasmBytes: new Uint8Array(0) })).type, 'error');
    assert.equal((await worker.handleMessage({ type: 'unknown-op' })).type, 'error');

    const badPingWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // empty valid WASM module without ping() -> ping=0
    assert.match((await worker.handleMessage({ type: 'init', wasmBytes: badPingWasm })).error, /Unexpected WASM ping/);

    const validWasm = buildEngineShellWasmBytes();
    assert.equal((await worker.handleMessage({ type: 'init', wasmBytes: validWasm })).type, 'ready');
    const defaultLuma = await worker.handleMessage({ type: 'frame' });
    assert.equal(defaultLuma.luma, 128);
    assert.equal(defaultLuma.hint, 'ready');

    const postedReplies = [];
    const workerScope = {
      postMessage(msg) { postedReplies.push(msg); },
      WebAssembly,
      Uint8Array,
      ArrayBuffer,
      Date,
      Math,
      Number,
      Promise
    };
    workerScope.self = workerScope;
    const workerFilePath = path.join(__dirname, '..', 'js', 'scanner-worker.js');
    vm.runInNewContext(fs.readFileSync(workerFilePath, 'utf8'), workerScope, { filename: workerFilePath });
    workerScope.onmessage({ data: { type: 'init', wasmBytes: validWasm, nativeEan13: false } });
    await new Promise((r) => setTimeout(r, 25));
    workerScope.onmessage({ data: { type: 'frame', sampleLuma: 150 } });
    workerScope.onmessage({ data: { type: 'init', wasmBytes: new Uint8Array([0x00, 0x01]) } }); // triggers .catch() reply
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(postedReplies.some((r) => r.type === 'ready' && r.ping === 301));
    assert.ok(postedReplies.some((r) => r.type === 'frame-result' && r.luma === 150));
    assert.ok(postedReplies.some((r) => r.type === 'error'));

    // build-scanner-assets & fetch-scanner-assets CLI + error paths
    await assert.rejects(() => runBuildCli([]), /Usage:/);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-cli-test-'));
    try {
      const cliOut = path.join(tmpRoot, 'built');
      const cliTar = path.join(tmpRoot, 'bundle.tar.gz');
      const cliExtract = path.join(tmpRoot, 'extracted');
      await runBuildCli(['--out', cliOut, '--tar', cliTar]);
      const tarBytes = fs.readFileSync(cliTar);
      const cliSha = sha256HexSync(tarBytes);

      const parsedFlags = parseCliArgs(['--out', cliExtract, '--url', 'https://api.github.com/repos/a/b/releases/1', '--file', cliTar, '--sha256', cliSha]);
      assert.equal(parsedFlags.expectedSha256, cliSha);
      const fetchCliRes = await runFetchCli(['--file', cliTar, '--out', cliExtract, '--sha256', cliSha]);
      assert.equal(fetchCliRes.ok, true);

      // Remote fetch success with api.github.com Authorization header + 404 rejection
      const capturedHeaders = [];
      const httpExtract = path.join(tmpRoot, 'http-out');
      await fetchAndVerifyScannerAssets({
        url: 'https://api.github.com/repos/dopingus-build/disk-crate/releases/assets/1',
        outDir: httpExtract,
        expectedSha256: cliSha,
        token: 'tok-abc',
        fetchImpl: async (_u, init) => {
          capturedHeaders.push(init.headers);
          return new Response(tarBytes, { status: 200 });
        }
      });
      assert.equal(capturedHeaders[0].Authorization, 'Bearer tok-abc');
      assert.equal(capturedHeaders[0].Accept, 'application/octet-stream');
      await assert.rejects(
        () => fetchAndVerifyScannerAssets({
          url: 'https://example.test/fail.tar.gz',
          outDir: httpExtract,
          fetchImpl: async () => new Response('nope', { status: 404 })
        }),
        /Failed to fetch scanner assets archive/
      );

      // verifyManifestFilesOnDisk error branches
      const emptyDir = path.join(tmpRoot, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      assert.throws(() => verifyManifestFilesOnDisk(emptyDir), /Missing manifest\.json/);

      const badDir = path.join(tmpRoot, 'bad');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'manifest.json'), JSON.stringify({ schemaVersion: 2 }));
      assert.throws(() => verifyManifestFilesOnDisk(badDir), /Invalid scanner asset manifest schema/);

      fs.writeFileSync(path.join(badDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        packs: [{ id: 'p', available: true, files: [{ path: '../bad', sha256: 'a'.repeat(64), bytes: 1 }] }]
      }));
      assert.throws(() => verifyManifestFilesOnDisk(badDir), /Unsafe manifest file path/);

      fs.writeFileSync(path.join(badDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        packs: [{ id: 'p', available: true, files: [{ path: 'missing.wasm', sha256: 'a'.repeat(64), bytes: 4 }] }]
      }));
      assert.throws(() => verifyManifestFilesOnDisk(badDir), /Missing scanner pack file/);

      fs.writeFileSync(path.join(badDir, 'missing.wasm'), Buffer.from([1, 2]));
      assert.throws(() => verifyManifestFilesOnDisk(badDir), /Byte size mismatch/);
      fs.writeFileSync(path.join(badDir, 'missing.wasm'), Buffer.from([1, 2, 3, 4]));
      assert.throws(() => verifyManifestFilesOnDisk(badDir), /SHA-256 mismatch/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // js/db.js clearScannerCoverIndex & null guards
    const memDb = dbMod.createDbClient({ indexedDBImpl: null });
    assert.equal(await memDb.clearScannerCoverIndex(), false);
    assert.equal(await memDb.putOwnedRelease(null), null);
    await memDb.clearOwnedReleases();
    await memDb.deleteSyncMeta('missing');

    const stores = new Map([
      ['owned_releases', new Map()],
      ['scanner_cover_index', new Map([['k1', { id: 'k1' }]])]
    ]);
    const idbDb = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          const req = { result: null, onsuccess: null, onupgradeneeded: null };
          queueMicrotask(() => {
            req.result = {
              objectStoreNames: { contains: (s) => stores.has(s) },
              transaction(s) {
                const tx = { oncomplete: null };
                tx.objectStore = () => ({
                  clear() {
                    const r = { onsuccess: null };
                    queueMicrotask(() => { stores.get(s).clear(); if (r.onsuccess) r.onsuccess({ target: r }); });
                    return r;
                  }
                });
                setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
                return tx;
              }
            };
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      }
    });
    assert.equal(await idbDb.clearScannerCoverIndex(), true);
    assert.equal(stores.get('scanner_cover_index').size, 0);
  });

  it('covers config, scanner-worker, scanner-manager memory fallback, fetch-scanner-assets errors, and scanner-ui worker/camera/panel branches', async () => {
    const CONFIG_PATH = path.join(__dirname, '..', 'js', 'config.js');
    const WORKER_PATH = path.join(__dirname, '..', 'js', 'scanner-worker.js');
    const configCode = fs.readFileSync(CONFIG_PATH, 'utf8');

    // 1) js/config.js VM branch matrix (existing CDHunt, clean window, no global root)
    const winWithCdHunt = { CDHunt: {} };
    winWithCdHunt.window = winWithCdHunt;
    winWithCdHunt.self = winWithCdHunt;
    winWithCdHunt.globalThis = winWithCdHunt;
    vm.runInNewContext(configCode, winWithCdHunt, { filename: CONFIG_PATH });
    assert.equal(winWithCdHunt.DiskCrate, winWithCdHunt.CDHunt);
    assert.ok(winWithCdHunt.DiskCrate.config.syncApiUrl);

    const winFresh = {};
    winFresh.window = winFresh;
    vm.runInNewContext(configCode, winFresh, { filename: CONFIG_PATH });
    assert.ok(winFresh.CDHunt.config.syncApiUrl);

    vm.runInNewContext(configCode, {}, { filename: CONFIG_PATH });

    // 2) js/scanner-worker.js getFramesProcessed & build-scanner-assets buildScannerManifest default arg
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const defaultManifest = buildScannerManifest();
    assert.equal(defaultManifest.schemaVersion, 1);

    const wasmBytes = buildEngineShellWasmBytes();
    const core = scannerWorkerMod.createScannerWorkerCore();
    await core.handleMessage({ type: 'init', wasmBytes });
    await core.handleMessage({ type: 'frame', sampleLuma: 100 });
    await core.handleMessage({ type: 'frame', sampleLuma: 120 });
    assert.equal(core.getFramesProcessed(), 2);
    await core.handleMessage({ type: 'shutdown' });
    assert.equal(core.getFramesProcessed(), 0);
    assert.ok(fs.existsSync(WORKER_PATH));

    // 3) js/scanner-manager.js memory storage fallback (removeItem), formatBytes tiers, invalid manifest dup ID, caches w/o has()
    const mgrMemCtx = {
      console,
      URL,
      URLSearchParams,
      TextDecoder,
      TextEncoder,
      setTimeout,
      clearTimeout,
      Uint8Array,
      ArrayBuffer,
      WebAssembly,
      crypto: globalThis.crypto,
      Response
    };
    mgrMemCtx.window = mgrMemCtx;
    mgrMemCtx.self = mgrMemCtx;
    mgrMemCtx.globalThis = mgrMemCtx;
    vm.runInNewContext(fs.readFileSync(MANAGER_PATH, 'utf8'), mgrMemCtx, { filename: MANAGER_PATH });
    const vmMgrMod = mgrMemCtx.DiskCrate.scannerManager;
    assert.equal(vmMgrMod.formatBytes(0), '0 B');
    assert.equal(vmMgrMod.formatBytes(512), '512 B');
    assert.equal(vmMgrMod.formatBytes(2048), '2.0 KB');
    assert.equal(vmMgrMod.formatBytes(2 * 1024 * 1024), '2.00 MB');
    assert.equal(
      vmMgrMod.validateManifest({
        schemaVersion: 1,
        packs: [
          { id: 'dup-pack', totalBytes: 0, files: [] },
          { id: 'dup-pack', totalBytes: 0, files: [] }
        ]
      }).valid,
      false
    );

    const bucketMapNoHas = new Map();
    const cachesNoHas = {
      async open(name) {
        if (!bucketMapNoHas.has(name)) bucketMapNoHas.set(name, new Map());
        const b = bucketMapNoHas.get(name);
        return {
          async put(url, res) { b.set(String(url), await res.clone().arrayBuffer()); },
          async match(url) {
            const buf = b.get(String(url));
            return buf ? new Response(buf, { status: 200 }) : undefined;
          },
          async delete(url) { return b.delete(String(url)); }
        };
      },
      async delete(name) { return bucketMapNoHas.delete(name); }
    };
    const memFallbackMgr = vmMgrMod.createScannerManager({
      baseUrl: './scanner-assets/v1/',
      locationHref: 'https://example.test/app/',
      cachesImpl: cachesNoHas,
      cryptoImpl: globalThis.crypto,
      ResponseCtor: Response,
      fetchImpl: async (url) => {
        if (String(url).endsWith('manifest.json')) return new Response(JSON.stringify(defaultManifest), { status: 200 });
        return new Response(wasmBytes, { status: 200 });
      }
    });
    assert.equal((await memFallbackMgr.downloadPack('engine-shell', defaultManifest)).ok, true);
    assert.equal((await memFallbackMgr.wipeAll()).ok, true); // exercises in-memory storage.removeItem

    const offlineNoBucketMgr = vmMgrMod.createScannerManager({
      baseUrl: './scanner-assets/v1/',
      locationHref: '://bad-href',
      cachesImpl: cachesNoHas,
      fetchImpl: async () => { throw new Error('network down'); }
    });
    await assert.rejects(() => offlineNoBucketMgr.fetchManifest(), /network down/);

    // 4) scripts/fetch-scanner-assets.mjs negative validation branches
    const {
      verifyManifestFilesOnDisk,
      fetchAndVerifyScannerAssets,
      parseCliArgs,
      runCli: runFetchCli
    } = await import('../scripts/fetch-scanner-assets.mjs');
    assert.deepEqual(parseCliArgs(['--out', 'a', '--sha256']), { outDir: 'a' });
    const tmpFetchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-fetch-edge-'));
    const origFetch = globalThis.fetch;
    try {
      await assert.rejects(() => runFetchCli(['--out', tmpFetchDir, '--file', path.join(tmpFetchDir, 'nonexistent.tar.gz')]));
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Missing manifest\.json/);
      fs.writeFileSync(path.join(tmpFetchDir, 'manifest.json'), JSON.stringify({ schemaVersion: 2 }));
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Invalid scanner asset manifest schema/);
      fs.writeFileSync(path.join(tmpFetchDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, packs: [null] }));
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Manifest pack missing valid id/);
      fs.writeFileSync(
        path.join(tmpFetchDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 1, packs: [{ id: 'p0', available: false }, { id: 'p1', available: true, files: 'bad' }, { id: 'p2', available: true, files: [{ path: '../evil', sha256: 'a'.repeat(64) }] }] })
      );
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Unsafe manifest file path/);
      fs.writeFileSync(
        path.join(tmpFetchDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 1, packs: [{ id: 'p1', available: true, files: [{ path: 'a.wasm', sha256: 'bad' }] }] })
      );
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Invalid sha256 in manifest/);
      fs.writeFileSync(
        path.join(tmpFetchDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 1, packs: [{ id: 'p1', available: true, files: [{ path: 'missing.wasm', bytes: 1, sha256: 'a'.repeat(64) }] }] })
      );
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Missing scanner pack file on disk/);
      fs.writeFileSync(path.join(tmpFetchDir, 'badsize.wasm'), Buffer.from([1, 2]));
      fs.writeFileSync(
        path.join(tmpFetchDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 1, packs: [{ id: 'p1', available: true, files: [{ path: 'badsize.wasm', bytes: 5, sha256: 'a'.repeat(64) }] }] })
      );
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /Byte size mismatch/);
      fs.writeFileSync(
        path.join(tmpFetchDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 1, packs: [{ id: 'p1', available: true, files: [{ path: 'badsize.wasm', bytes: 2, sha256: '0'.repeat(64) }] }] })
      );
      assert.throws(() => verifyManifestFilesOnDisk(tmpFetchDir), /SHA-256 mismatch/);

      await assert.rejects(() => fetchAndVerifyScannerAssets({ outDir: '' }), /outDir is required/);
      try {
        globalThis.fetch = undefined;
        await assert.rejects(() => fetchAndVerifyScannerAssets({ outDir: tmpFetchDir }), /No fetch implementation/);
      } finally {
        globalThis.fetch = origFetch;
      }
      await assert.rejects(
        () => fetchAndVerifyScannerAssets({
          outDir: tmpFetchDir,
          url: 'https://api.github.com/repos/a/b/releases/assets/1',
          token: 'ghp_test',
          fetchImpl: async () => ({ ok: false, status: 503 })
        }),
        /Failed to fetch scanner assets archive \(503\)/
      );
      await assert.rejects(
        () => fetchAndVerifyScannerAssets({ outDir: tmpFetchDir, fetchImpl: async () => null }),
        /network error/
      );
      await assert.rejects(
        () => fetchAndVerifyScannerAssets({
          outDir: tmpFetchDir,
          expectedSha256: '0'.repeat(64),
          fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
        }),
        /Archive SHA-256 mismatch/
      );
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpFetchDir, { recursive: true, force: true });
    }

    // 5) js/scanner-ui.js: fmt fallback, worker.onerror, enterViewfinderSafely catch, cancelled camera stream, panel toggles & getters
    function makeMockDomHarness() {
      const elementsById = new Map();
      const docListeners = new Map();
      const winListeners = new Map();

      function makeEl(tag, id) {
        const classes = new Set();
        const listeners = new Map();
        let _html = '';
        const el = {
          tagName: String(tag || 'DIV').toUpperCase(),
          _id: id || '',
          get id() { return this._id; },
          set id(v) { this._id = String(v); elementsById.set(this._id, this); },
          textContent: '',
          value: '',
          disabled: false,
          srcObject: null,
          videoWidth: 640,
          videoHeight: 480,
          style: {},
          classList: {
            add(...names) { names.forEach((n) => classes.add(n)); },
            remove(...names) { names.forEach((n) => classes.delete(n)); },
            toggle(n, force) {
              if (force === undefined) {
                if (classes.has(n)) classes.delete(n); else classes.add(n);
              } else if (force) classes.add(n); else classes.delete(n);
            },
            contains(n) { return classes.has(n); }
          },
          setAttribute(k, v) { if (k === 'id') this.id = v; },
          getAttribute() { return null; },
          addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
          },
          dispatchEvent(ev) {
            const list = listeners.get(ev.type) || [];
            list.forEach((fn) => fn(ev));
          },
          click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} }); },
          focus() {},
          play: async () => {},
          appendChild(child) {
            if (child && child.id) elementsById.set(child.id, child);
            return child;
          },
          querySelector() { return null; },
          querySelectorAll() { return []; },
          closest() { return null; },
          getContext() {
            return {
              drawImage() {},
              getImageData() { return { data: new Uint8ClampedArray([120, 120, 120, 255]) }; }
            };
          },
          get innerHTML() { return _html; },
          set innerHTML(val) {
            _html = String(val || '');
            const re = /\bid="([^"]+)"/g;
            let m;
            while ((m = re.exec(_html)) !== null) {
              if (!elementsById.has(m[1])) makeEl('div', m[1]);
            }
          }
        };
        if (id) elementsById.set(id, el);
        return el;
      }

      const body = makeEl('body', '');
      const document = {
        hidden: false,
        body,
        createElement(tag) { return makeEl(tag, ''); },
        getElementById(id) { return elementsById.get(id) || null; },
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
        removeEventListener() {}
      };
      return { elementsById, docListeners, winListeners, document };
    }

    const dom1 = makeMockDomHarness();
    let resolveDelayedStream = null;
    let stoppedCancelledTrack = false;
    let workerBehavior = 'onerror';
    const fakeWorkers = [];
    class MockWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        fakeWorkers.push(this);
      }
      postMessage(msg) {
        if (msg && msg.type === 'init') {
          setTimeout(() => {
            if (workerBehavior === 'onerror' && this.onerror) {
              this.onerror(new Error('worker init crashed'));
            } else if (workerBehavior === 'worker-error' && this.onmessage) {
              this.onmessage({ data: { type: 'error', error: 'bad wasm' } });
            } else if (this.onmessage) {
              this.onmessage({ data: { type: 'ready', stage: '3a', nativeEan13: false } });
            }
          }, 0);
        }
      }
      terminate() {}
    }

    const uiCtx = {
      console,
      URL,
      URLSearchParams,
      Uint8Array,
      Uint8ClampedArray,
      Promise,
      Object,
      Array,
      String,
      Number,
      Math,
      Error,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      document: dom1.document,
      navigator: {
        mediaDevices: {
          getUserMedia: () => new Promise((resolve) => { resolveDelayedStream = resolve; })
        }
      },
      Worker: MockWorker,
      addEventListener(type, fn) {
        if (!dom1.winListeners.has(type)) dom1.winListeners.set(type, []);
        dom1.winListeners.get(type).push(fn);
      },
      removeEventListener() {}
    };
    uiCtx.window = uiCtx;
    uiCtx.self = uiCtx;
    uiCtx.globalThis = uiCtx;
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), uiCtx, { filename: UI_PATH });
    const uiMod = uiCtx.DiskCrate.scannerUI;
    assert.equal(uiMod.isOpen(), false);
    assert.equal(uiMod.getActiveWorker(), null);
    assert.equal(uiMod.getManager(), null);

    // Register minimal scannerManager helper during open(), then clear it briefly in manager view to exercise fmt() fallback line 116
    let packStatusReady = true;
    let emptyPacksMode = false;
    let returnNullWasm = false;
    const readyMgr = {
      isReady: () => packStatusReady,
      async fetchManifest() { return defaultManifest; },
      async getPackStatus() {
        return {
          ready: packStatusReady,
          installedBytes: packStatusReady ? wasmBytes.length : 0,
          packs: emptyPacksMode ? [] : [{ id: 'engine-shell', title: 'Engine', description: 'd', stage: '3a', available: true, installed: packStatusReady, cachedBytes: wasmBytes.length, totalBytes: wasmBytes.length }]
        };
      },
      async readCachedFileBytes() { return returnNullWasm ? null : wasmBytes; }
    };
    const stubScannerManagerMod = {
      async detectCapabilities() {
        return { getUserMedia: true, Worker: typeof uiCtx.Worker === 'function', WebAssembly: true, caches: true, nativeEan13: false };
      },
      createScannerManager() { return readyMgr; },
      formatBytes: scannerManagerMod.formatBytes
    };
    uiCtx.DiskCrate.scannerManager = stubScannerManagerMod;

    // Case A: worker.onerror triggers enterViewfinderSafely catch -> stops camera and renders error status
    uiCtx.navigator.mediaDevices.getUserMedia = async () => ({
      getTracks() { return [{ stop() {} }]; },
      getVideoTracks() { return [{ stop() {} }]; }
    });
    await uiMod.open({ manager: readyMgr, manifest: defaultManifest });
    assert.equal(uiMod.isOpen(), true);
    assert.equal(uiMod.getManager(), readyMgr);
    await new Promise((r) => setTimeout(r, 25));

    // Switch to ready worker & test camera stream cancelled because modal closed while getUserMedia pending
    uiMod.close();
    workerBehavior = 'ready';
    uiCtx.navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => { resolveDelayedStream = resolve; });
    const dom2 = makeMockDomHarness();
    uiCtx.document = dom2.document;
    const ui2 = uiMod.createScannerUI();
    const pendingOpen = ui2.open({ manager: readyMgr, manifest: defaultManifest });
    await new Promise((r) => setTimeout(r, 20)); // allow worker init + getUserMedia() to start
    assert.equal(ui2.isOpen(), true);
    ui2.close(); // closes BEFORE getUserMedia resolves!
    assert.equal(ui2.isOpen(), false);
    resolveDelayedStream({
      getTracks() { return [{ stop() { stoppedCancelledTrack = true; } }]; },
      getVideoTracks() { return [{ stop() { stoppedCancelledTrack = true; } }]; }
    });
    await pendingOpen;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(stoppedCancelledTrack, true);

    // Case B: Full viewfinder + manager + controls + worker-error + missing Worker + null wasm + manual unknown lookup
    const dom3 = makeMockDomHarness();
    uiCtx.document = dom3.document;
    const ui3 = uiMod.createScannerUI();
    workerBehavior = 'worker-error';
    uiCtx.navigator.mediaDevices = {
      getUserMedia: async () => ({
        getTracks() { return [{ stop() {} }]; },
        getVideoTracks() {
          return [{
            stop() {},
            getCapabilities() { return { torch: true }; },
            async applyConstraints() {}
          }];
        }
      })
    };
    await ui3.open({ manager: readyMgr, manifest: defaultManifest });
    await new Promise((r) => setTimeout(r, 20));

    workerBehavior = 'ready';
    ui3.close();
    await ui3.open({ manager: readyMgr, manifest: defaultManifest });
    await new Promise((r) => setTimeout(r, 20));

    // Torch on/off, Switch cam, Guide toggle
    dom3.elementsById.get('scannerTorchBtn').click();
    dom3.elementsById.get('scannerTorchBtn').click();
    dom3.elementsById.get('scannerSwitchCamBtn').click();
    dom3.elementsById.get('scannerSwitchCamBtn').click();
    dom3.elementsById.get('scannerGuideToggleBtn').click();
    dom3.elementsById.get('scannerGuideToggleBtn').click();
    await new Promise((r) => setTimeout(r, 15));

    // Manager view (temporarily remove DiskCrate.scannerManager -> exercises fmt() fallback & empty packs branch) + Back to Scan ready/not-ready
    uiCtx.DiskCrate.scannerManager = null;
    dom3.elementsById.get('scannerViewManagerBtn').click();
    await new Promise((r) => setTimeout(r, 10));
    uiCtx.DiskCrate.scannerManager = stubScannerManagerMod;
    dom3.elementsById.get('scannerBackToScanBtn').click();
    await new Promise((r) => setTimeout(r, 10));

    emptyPacksMode = true;
    packStatusReady = false;
    dom3.elementsById.get('scannerViewManagerBtn').click();
    await new Promise((r) => setTimeout(r, 10));
    dom3.elementsById.get('scannerBackToScanBtn').click();
    await new Promise((r) => setTimeout(r, 10));
    packStatusReady = true;
    emptyPacksMode = false;

    // Manual lookup without onManualLookup callback -> { status: 'unknown' }
    dom3.elementsById.get('scannerManualInput').value = 'UNKNOWN-123';
    dom3.elementsById.get('scannerManualSubmitBtn').click();

    // Missing mediaDevices + null readCachedFileBytes + missing Worker constructor
    const savedMd = uiCtx.navigator.mediaDevices;
    uiCtx.navigator.mediaDevices = null;
    dom3.elementsById.get('scannerStartCamBtn').click();
    await new Promise((r) => setTimeout(r, 10));
    uiCtx.navigator.mediaDevices = savedMd;

    // Backdrop click closes modal
    const modalBackdrop = dom3.elementsById.get('scannerModal');
    modalBackdrop.dispatchEvent({ type: 'click', target: modalBackdrop });
    assert.equal(ui3.isOpen(), false);

    // Null wasmBytes & missing Worker constructor branches
    returnNullWasm = true;
    const ui4 = uiMod.createScannerUI();
    uiCtx.document = makeMockDomHarness().document;
    await ui4.open({ manager: readyMgr, manifest: defaultManifest });
    assert.equal(ui4.getActiveWorker(), null);
    ui4.close();
    returnNullWasm = false;
    uiCtx.Worker = undefined;
    uiCtx.document = makeMockDomHarness().document;
    await ui4.open({ manager: readyMgr, manifest: defaultManifest });
    assert.equal(ui4.getActiveWorker(), null);
    ui4.close();
  });

  it('sweeps remaining scanner-manager, scanner-worker, and scanner-ui branches cleanly without leaking timers', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);

    // --- 1) js/scanner-manager.js remaining branches ---
    assert.ok(scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=./custom/v1').includes('custom/v1'));
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('', { scannerAssetsBaseUrl: '' }), scannerManagerMod.DEFAULT_BASE_URL);
    assert.equal(
      scannerManagerMod.validateManifest({ schemaVersion: 1, packs: [{ id: 'BAD ID!', totalBytes: 0, files: [] }] }).valid,
      false
    );

    const h1 = await scannerManagerMod.sha256Hex(new DataView(wasmBytes.buffer), globalThis.crypto);
    const h2 = await scannerManagerMod.sha256Hex(wasmBytes.buffer, globalThis.crypto);
    assert.equal(h1, h2);
    const throwingArrayLike = { get byteLength() { return 4; }, get 0() { throw new Error('bad view'); } };
    assert.ok(await scannerManagerMod.sha256Hex(throwingArrayLike, globalThis.crypto));

    const defaultArgsMgr = scannerManagerMod.createScannerManager();
    assert.ok(defaultArgsMgr);

    // Throwing localStorage + corrupt meta JSON + missing lastManifest + non-array pack.files + cache miss
    const throwLsCtx = {
      console,
      URL,
      URLSearchParams,
      TextDecoder,
      TextEncoder,
      Uint8Array,
      ArrayBuffer,
      WebAssembly,
      crypto: globalThis.crypto,
      Response,
      localStorage: {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('blocked'); },
        removeItem() { throw new Error('blocked'); }
      }
    };
    throwLsCtx.window = throwLsCtx;
    throwLsCtx.self = throwLsCtx;
    throwLsCtx.globalThis = throwLsCtx;
    vm.runInNewContext(fs.readFileSync(MANAGER_PATH, 'utf8'), throwLsCtx, { filename: MANAGER_PATH });
    const throwLsMgr = throwLsCtx.DiskCrate.scannerManager.createScannerManager({
      cachesImpl: makeMockCacheStorage(),
      ResponseCtor: Response,
      fetchImpl: async () => new Response('miss', { status: 404 })
    });
    assert.equal((await throwLsMgr.wipeAll()).ok, true);
    assert.equal((await throwLsMgr.getPackStatus(null)).ready, false);

    let storedRaw = '{corrupt-json';
    const corruptStorageMgr = scannerManagerMod.createScannerManager({
      baseUrl: 'https://example.test/scanner/',
      cachesImpl: {
        async has() { return true; },
        async open() { return { async match() { return null; } }; }
      },
      storage: {
        getItem() { return storedRaw; },
        setItem() { throw new Error('quota'); },
        removeItem() {}
      }
    });
    const optSt1 = await corruptStorageMgr.getPackStatus({
      schemaVersion: 1,
      packs: [{ id: 'opt', available: true, required: false, files: 'bad' }]
    });
    assert.equal(optSt1.packs[0].title, 'opt');
    storedRaw = '123';
    assert.equal((await corruptStorageMgr.getPackStatus(manifest)).ready, false);
    assert.equal(await corruptStorageMgr.readCachedFileBytes('missing.wasm'), null);

    // --- 2) js/scanner-worker.js remaining branches ---
    const wCore = scannerWorkerMod.createScannerWorkerCore();
    assert.equal((await wCore.handleMessage(null)).type, 'error');
    assert.equal((await wCore.handleMessage({ type: 'init', wasmBytes: new DataView(wasmBytes.buffer) })).type, 'ready');
    assert.equal((await wCore.handleMessage({ type: 'init', wasmBytes: wasmBytes.buffer })).type, 'ready');
    assert.equal((await wCore.handleMessage({ type: 'frame', pixels: new Uint8Array(2) })).luma, 128);

    // --- 3) js/scanner-ui.js remaining branches (capturing intervalFn cleanly) ---
    let canvasThrows = false;
    const elementsById = new Map();
    const docListeners = new Map();
    const winListeners = new Map();
    let throwVideoSrcObject = false;

    function makeEl(tag, id) {
      const classes = new Set();
      const listeners = new Map();
      let _html = '';
      let _src = null;
      const el = {
        tagName: String(tag || 'DIV').toUpperCase(),
        _id: id || '',
        get id() { return this._id; },
        set id(v) { this._id = String(v); elementsById.set(this._id, this); },
        textContent: '',
        value: '',
        disabled: false,
        readyState: 0,
        videoWidth: 640,
        videoHeight: 480,
        get srcObject() { return _src; },
        set srcObject(v) {
          if (throwVideoSrcObject && v === null) throw new Error('srcObject error');
          _src = v;
        },
        style: {},
        classList: {
          add(...names) { names.forEach((n) => classes.add(n)); },
          remove(...names) { names.forEach((n) => classes.delete(n)); },
          toggle(n, f) { if (f === undefined) { if (classes.has(n)) classes.delete(n); else classes.add(n); } else if (f) classes.add(n); else classes.delete(n); },
          contains(n) { return classes.has(n); }
        },
        setAttribute(k, v) { if (k === 'id') this.id = v; },
        getAttribute() { return null; },
        addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
        dispatchEvent(ev) { (listeners.get(ev.type) || []).forEach((fn) => fn(ev)); },
        click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); },
        focus() {},
        async play() { throw new Error('autoplay blocked'); },
        appendChild(c) { if (c && c.id) elementsById.set(c.id, c); return c; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
        getContext() {
          if (canvasThrows) throw new Error('canvas boom');
          return { drawImage() {}, getImageData() { return { data: new Uint8ClampedArray([90, 90, 90, 255]) }; } };
        },
        get innerHTML() { return _html; },
        set innerHTML(val) {
          _html = String(val || '');
          const re = /\bid="([^"]+)"/g;
          let m;
          while ((m = re.exec(_html)) !== null) {
            if (!elementsById.has(m[1])) makeEl('div', m[1]);
          }
        }
      };
      if (id) elementsById.set(id, el);
      return el;
    }

    const docMock = {
      hidden: false,
      visibilityState: 'visible',
      body: makeEl('body', ''),
      createElement(tag) { return makeEl(tag, ''); },
      getElementById(id) { return elementsById.get(id) || null; },
      addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
      dispatchDocEvent(type, ev) { (docListeners.get(type) || []).forEach((fn) => fn(ev)); }
    };

    let intervalFn = null;
    let workerPostThrows = false;
    let workerTermThrows = false;
    let workerMode = 'double-reply';
    let lastMockWorker = null;
    class SweepMockWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        lastMockWorker = this;
      }
      postMessage(msg) {
        if (workerPostThrows) throw new Error('post fail');
        if (msg && msg.type === 'init') {
          setTimeout(() => {
            if (workerMode === 'empty-onerror' && this.onerror) {
              this.onerror({});
            } else if (this.onmessage) {
              if (workerMode === 'double-reply') {
                this.onmessage({ data: null });
                this.onmessage({ data: { type: 'ready', stage: '3a', nativeEan13: false } });
                this.onmessage({ data: { type: 'ready', stage: '3a', nativeEan13: false } }); // settled guard
              }
            }
          }, 0);
        }
      }
      terminate() {
        if (workerTermThrows) throw new Error('term fail');
      }
    }

    const sweepCtx = {
      console,
      URL,
      URLSearchParams,
      Uint8Array,
      Uint8ClampedArray,
      Promise,
      Object,
      Array,
      String,
      Number,
      Math,
      Error,
      setTimeout,
      clearTimeout,
      setInterval(fn) { intervalFn = fn; return 42; },
      clearInterval() { intervalFn = null; },
      document: docMock,
      navigator: {
        mediaDevices: {
          async getUserMedia() {
            return {
              getTracks() { return [{ stop() { throw new Error('track stop'); } }]; }
              // deliberately omit getVideoTracks to exercise L331-332
            };
          }
        }
      },
      Worker: SweepMockWorker,
      addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
      removeEventListener() {}
    };
    sweepCtx.window = sweepCtx;
    sweepCtx.self = sweepCtx;
    sweepCtx.globalThis = sweepCtx;
    sweepCtx.DiskCrate = {
      scannerManager: {
        detectCapabilities: scannerManagerMod.detectCapabilities,
        createScannerManager: scannerManagerMod.createScannerManager,
        formatBytes: scannerManagerMod.formatBytes
      }
    };
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), sweepCtx, { filename: UI_PATH });
    const uiSweep = sweepCtx.DiskCrate.scannerUI;

    let dlAllOk = false;
    let dlPackOk = false;
    let rejectWasm = false;
    let mfThrows = true;
    let readyFlag = false;
    let activeMf = manifest;
    const toasts = [];
    const jumps = [];
    const addedCodes = [];

    const mockMgrSweep = {
      async fetchManifest() { if (mfThrows) throw new Error('offline'); return activeMf; },
      async getPackStatus() {
        return {
          ready: readyFlag,
          requiredBytes: 54,
          installedBytes: readyFlag ? 54 : 0,
          packs: [{ id: 'engine-shell', title: 'Engine', description: 'd', stage: '3a', available: true, required: true, installed: readyFlag, cachedBytes: 54, totalBytes: 54 }]
        };
      },
      async downloadAllAvailablePacks() { return dlAllOk ? { ok: true } : { ok: false, error: 'dl fail' }; },
      async downloadPack() { return dlPackOk ? { ok: true } : { ok: false }; },
      async deletePack() {},
      async wipeAll({ onBeforeWipe }) { if (onBeforeWipe) onBeforeWipe(); },
      async readCachedFileBytes() { if (rejectWasm) throw new Error('idb err'); return wasmBytes; }
    };

    try {
      // A) fetchManifest rejects -> activeManifest=null -> Gate panel -> confirm recovers manifest when mfThrows cleared
      await uiSweep.open({
        manager: mockMgrSweep,
        showToast: (m) => toasts.push(m),
        onJumpToItem: (mode, id) => jumps.push([mode, id]),
        openAddReleaseWithCode: (code) => addedCodes.push(code)
      });
      mfThrows = false;
      elementsById.get('scannerConfirmDownloadBtn').click();
      await new Promise((r) => setTimeout(r, 15));

      // Manager panel: PreDownload fail + ok, delegated pack click (dl fail, del engine-shell, bad target), Wipe
      elementsById.get('scannerOpenManagerBtn').click();
      elementsById.get('scannerPreDownloadAllBtn').click();
      await new Promise((r) => setTimeout(r, 10));
      dlAllOk = true;
      elementsById.get('scannerPreDownloadAllBtn').click();
      await new Promise((r) => setTimeout(r, 10));

      const pList = elementsById.get('scannerManagerPacksList');
      pList.dispatchEvent({ type: 'click', target: { getAttribute: () => null } });
      pList.dispatchEvent({ type: 'click', target: { getAttribute: (k) => (k === 'data-scanner-dl' ? 'engine-shell' : null) } });
      await new Promise((r) => setTimeout(r, 10));
      pList.dispatchEvent({ type: 'click', target: { getAttribute: (k) => (k === 'data-scanner-del' ? 'engine-shell' : null) } });
      await new Promise((r) => setTimeout(r, 10));
      elementsById.get('scannerWipeBtn').click();
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(toasts.some((t) => t.includes('dl fail') || t.includes('Pack download failed') || t.includes('Wiped')));

      // ManualResult delegation: jump, add, and non-button target
      const manRes = elementsById.get('scannerManualResult');
      manRes.dispatchEvent({ type: 'click', target: {} });
      manRes.dispatchEvent({
        type: 'click',
        target: {
          getAttribute: (k) => (k === 'data-scanner-jump' ? 'hunt' : k === 'data-target-id' ? 'item-1' : null)
        }
      });
      manRes.dispatchEvent({
        type: 'click',
        target: {
          getAttribute: (k) => (k === 'data-scanner-add' ? '4547366000011' : null)
        }
      });
      assert.equal(jumps.length, 1);
      assert.equal(addedCodes.length, 1);

      // B) Re-open into Viewfinder -> interval sampler (readyState=0, readyState=4, canvas throw) + lifecycle events
      mfThrows = false;
      readyFlag = true;
      await uiSweep.open({ manager: mockMgrSweep, manifest });
      await new Promise((r) => setTimeout(r, 20));
      const vEl = elementsById.get('scannerVideo');
      if (intervalFn) {
        vEl.readyState = 0;
        intervalFn();
        vEl.readyState = 4;
        intervalFn();
        canvasThrows = true;
        intervalFn();
        canvasThrows = false;
      }

      // Trigger track.getCapabilities() throw & toggleTorch w/o applyConstraints
      sweepCtx.navigator.mediaDevices.getUserMedia = async () => ({
        getTracks() { return [{ stop() { throw new Error('track stop'); } }]; },
        getVideoTracks() {
          return [{
            stop() { throw new Error('track stop'); },
            getCapabilities() { throw new Error('caps fail'); }
          }];
        }
      });
      await elementsById.get('scannerStartCamBtn').click();
      elementsById.get('scannerTorchBtn').click();

      // Trigger Escape, visibilitychange=hidden, pagehide + teardown throw branches
      docMock.dispatchDocEvent('keydown', { key: 'Escape' });
      await uiSweep.open({ manager: mockMgrSweep, manifest });
      docMock.visibilityState = 'hidden';
      docMock.dispatchDocEvent('visibilitychange', {});
      await uiSweep.open({ manager: mockMgrSweep, manifest });
      throwVideoSrcObject = true;
      workerPostThrows = true;
      workerTermThrows = true;
      (winListeners.get('pagehide') || []).forEach((fn) => fn());
      throwVideoSrcObject = false;
      workerPostThrows = false;
      workerTermThrows = false;

      // C) worker.onerror({}) ('Load error'), missing required pack, readCachedFileBytes reject (L244)
      workerMode = 'empty-onerror';
      await uiSweep.open({ manager: mockMgrSweep, manifest });
      await new Promise((r) => setTimeout(r, 15));
      uiSweep.close();

      activeMf = { schemaVersion: 1, packs: [] };
      await uiSweep.open({ manager: mockMgrSweep, manifest: activeMf });
      uiSweep.close();

      rejectWasm = true;
      activeMf = manifest;
      await uiSweep.open({ manager: mockMgrSweep, manifest });
      rejectWasm = false;
      assert.ok(lastMockWorker);
    } finally {
      uiSweep.close();
      docMock.visibilityState = 'visible';
    }
  });

  it('covers scanner-manager storage catch/null guards, detectCapabilities defaults, and scanner-ui download failure/caps branches', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);

    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl(''), './scanner-assets/v1/');
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl(), './scanner-assets/v1/');

    const emptyPathRes = scannerManagerMod.validateManifest({
      schemaVersion: 1,
      packs: [{ id: 'p', totalBytes: 10, files: [{ path: '', bytes: 10, sha256: 'a'.repeat(64) }] }]
    });
    assert.equal(emptyPathRes.valid, false);

    const noArgCaps = await scannerManagerMod.detectCapabilities();
    assert.equal(noArgCaps.getUserMedia, false);
    const partialCaps = await scannerManagerMod.detectCapabilities({
      navigator: {},
      BarcodeDetector: { async getSupportedFormats() { return ['ean_13']; } }
    });
    assert.deepEqual(partialCaps, {
      getUserMedia: false,
      Worker: false,
      WebAssembly: false,
      caches: false,
      nativeEan13: true
    });

    // cachesImpl null & missing .open + null fetch response + missing fetchImpl
    const nullCacheMgr = scannerManagerMod.createScannerManager({
      cachesImpl: null,
      fetchImpl: null,
      storage: makeMemoryStorage(),
      cryptoImpl: crypto.webcrypto
    });
    const noOpenStatus = await nullCacheMgr.getPackStatus(manifest);
    assert.equal(noOpenStatus.ready, false);
    await assert.rejects(() => nullCacheMgr.fetchManifest(), /unavailable offline|Fetch/i);

    const badCacheMgr = scannerManagerMod.createScannerManager({
      cachesImpl: {},
      fetchImpl: async () => null,
      storage: makeMemoryStorage(),
      cryptoImpl: crypto.webcrypto
    });
    const badCacheStatus = await badCacheMgr.getPackStatus(manifest);
    assert.equal(badCacheStatus.ready, false);
    await assert.rejects(() => badCacheMgr.fetchManifest(), /HTTP error|Manifest/i);

    // Default createScannerManager() + sha256Hex() + resolveAssetUrl('') + validateManifest URL catch
    const defaultMgr = scannerManagerMod.createScannerManager();
    assert.equal(defaultMgr.resolveAssetUrl(''), './scanner-assets/v1/');
    assert.equal((await scannerManagerMod.sha256Hex(new Uint8Array([1, 2, 3]).buffer)).length, 64);
    assert.equal(scannerManagerMod.resolveScannerAssetsBaseUrl('?scannerAssets=http://[bad'), './scanner-assets/v1/');
    scannerManagerMod.validateManifest({
      schemaVersion: 1,
      packs: [{ id: 'p', totalBytes: 1, url: 'http://[bad', files: [{ path: 'a.wasm', bytes: 1, sha256: 'a'.repeat(64) }] }]
    });

    // Download/pack edge forms: 2-arg downloadPack, 1-arg/0-arg downloadAllAvailablePacks, lastManifest deletePack, zero-byte pack without version/contentType, caches without .has, missing ResponseCtor
    const zeroBytesBuf = new ArrayBuffer(0);
    const zeroSha = await scannerManagerMod.sha256Hex(zeroBytesBuf, crypto.webcrypto);
    const minManifest = {
      schemaVersion: 1,
      packs: [
        { id: 'min-pack', totalBytes: 0, files: [{ path: 'empty.bin', bytes: 0, sha256: zeroSha }] },
        { id: 'req-0', required: true, available: true, totalBytes: 0, files: [{ path: 'req.bin', bytes: 0, sha256: zeroSha }] }
      ]
    };
    const noHasBuckets = makeMockCacheStorage();
    const cachesWithoutHas = { open: noHasBuckets.open.bind(noHasBuckets) };
    const minStorage = makeMemoryStorage();
    const minMgr = scannerManagerMod.createScannerManager({
      cachesImpl: cachesWithoutHas,
      storage: minStorage,
      cryptoImpl: crypto.webcrypto,
      fetchImpl: async (u) => {
        if (String(u).endsWith('manifest.json')) {
          return { ok: true, status: 200, async json() { return minManifest; } };
        }
        return { ok: true, status: 200, async arrayBuffer() { return zeroBytesBuf.slice(0); } };
      }
    });
    assert.equal((await minMgr.downloadPack('missing')).ok, false);
    assert.equal((await minMgr.getPackStatus(minManifest)).ready, false);
    await minMgr.fetchManifest();
    assert.equal((await minMgr.downloadAllAvailablePacks()).ok, true);
    assert.equal((await minMgr.downloadAllAvailablePacks(() => {})).ok, true);
    assert.equal((await minMgr.downloadPack('min-pack', () => {})).ok, true);
    assert.equal((await minMgr.getPackStatus(minManifest)).ready, true);
    assert.equal((await minMgr.deletePack('min-pack')).ok, true);

    // ResponseCtor unavailable in VM
    const mgrCode = fs.readFileSync(MANAGER_PATH, 'utf8');
    const noRespWin = { caches: makeMockCacheStorage(), crypto: crypto.webcrypto };
    noRespWin.window = noRespWin;
    noRespWin.self = noRespWin;
    noRespWin.globalThis = noRespWin;
    noRespWin.URL = URL;
    noRespWin.URLSearchParams = URLSearchParams;
    vm.runInNewContext(mgrCode, noRespWin, { filename: MANAGER_PATH });
    const noRespMgr = noRespWin.DiskCrate.scannerManager.createScannerManager({
      ResponseCtor: undefined,
      cachesImpl: makeMockCacheStorage(),
      cryptoImpl: crypto.webcrypto,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async arrayBuffer() { return wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength); }
      })
    });
    const noRespDl = await noRespMgr.downloadPack('engine-shell', manifest);
    assert.equal(noRespDl.ok, false);
    assert.match(noRespDl.error, /Response/);

    // Throwing root.localStorage (L226 catch) + throwing opts.storage (writeMetaState L297 catch)
    const throwingLs = {
      getItem() { return '{corrupt'; },
      setItem() { throw new Error('quota exceeded'); },
      removeItem() { throw new Error('remove err'); }
    };
    const throwWin = { localStorage: throwingLs, caches: makeMockCacheStorage(), crypto: crypto.webcrypto };
    throwWin.window = throwWin;
    throwWin.self = throwWin;
    throwWin.globalThis = throwWin;
    throwWin.Response = Response;
    throwWin.URL = URL;
    throwWin.URLSearchParams = URLSearchParams;
    vm.runInNewContext(mgrCode, throwWin, { filename: MANAGER_PATH });
    const fetchGoodWasm = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      async arrayBuffer() {
        return wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
      }
    });
    const rootLsMgr = throwWin.DiskCrate.scannerManager.createScannerManager({
      cachesImpl: makeMockCacheStorage(),
      cryptoImpl: crypto.webcrypto,
      fetchImpl: fetchGoodWasm
    });
    assert.equal((await rootLsMgr.downloadAllAvailablePacks(manifest)).ok, true);
    assert.equal((await rootLsMgr.wipeAll()).ok, true);

    const optStorageMgr = throwWin.DiskCrate.scannerManager.createScannerManager({
      storage: throwingLs,
      cachesImpl: makeMockCacheStorage(),
      cryptoImpl: crypto.webcrypto,
      fetchImpl: fetchGoodWasm
    });
    assert.equal((await optStorageMgr.downloadAllAvailablePacks(manifest)).ok, true);

    // scanner-ui.js: downloadAllAvailablePacks { ok: false } w/o .error, capsText, missing manager, no reqPack, torch toggle, empty escHtml, closest(null)
    const uiCode = fs.readFileSync(UI_PATH, 'utf8');
    const elements = new Map();
    function makeEl(id) {
      const classes = new Set();
      const listeners = new Map();
      return {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        disabled: false,
        style: {},
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, force) {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c); else classes.add(c);
            } else if (force) classes.add(c); else classes.delete(c);
          },
          contains(c) { return classes.has(c); }
        },
        setAttribute() {},
        focus() {},
        querySelectorAll() { return []; },
        closest() { return null; },
        addEventListener(ev, fn) { listeners.set(ev, fn); },
        async trigger(ev, evObj) {
          const fn = listeners.get(ev);
          if (fn) return await fn(Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, evObj || {}));
        }
      };
    }
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerOpenManagerBtn',
      'scannerCancelGateBtn', 'scannerViewManagerBtn', 'closeScannerModalBtn', 'scannerPackList',
      'scannerStorageFooter', 'scannerCapsText', 'scannerVideo', 'scannerCanvas', 'scannerHudStatus',
      'scannerFrameCounter', 'scannerCamError', 'scannerManualInput', 'scannerManualResult',
      'scannerManualGoBtn', 'scannerTorchBtn', 'scannerCancelCameraBtn', 'scannerWipeBtn'
    ].forEach((id) => elements.set(id, makeEl(id)));

    const emptyMgrBox = {
      DiskCrate: {},
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement(tag) { return makeEl(tag); },
        getElementById(id) { return elements.get(id) || null; },
        addEventListener() {}
      },
      setInterval: () => 1,
      clearInterval: () => {}
    };
    emptyMgrBox.window = emptyMgrBox;
    emptyMgrBox.self = emptyMgrBox;
    emptyMgrBox.globalThis = emptyMgrBox;
    vm.runInNewContext(uiCode, emptyMgrBox, { filename: UI_PATH });
    const uiNoMgr = emptyMgrBox.DiskCrate.scannerUI;
    await assert.rejects(() => uiNoMgr.open(), /scanner-manager\.js must load/);

    const uiSandbox = {
      DiskCrate: { scannerManager: scannerManagerMod },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement(tag) { return makeEl(tag); },
        getElementById(id) { return elements.get(id) || null; },
        addEventListener() {}
      },
      setInterval: () => 1,
      clearInterval: () => {}
    };
    uiSandbox.window = uiSandbox;
    uiSandbox.self = uiSandbox;
    uiSandbox.globalThis = uiSandbox;
    vm.runInNewContext(uiCode, uiSandbox, { filename: UI_PATH });
    const ui = uiSandbox.DiskCrate.scannerUI;
    try {
      await ui.open({
        globalObj: {
          navigator: {},
          BarcodeDetector: { async getSupportedFormats() { return ['ean_13']; } }
        },
        navigatorImpl: {
          mediaDevices: {
            async getUserMedia() {
              const track = {
                getCapabilities: () => ({ torch: true }),
                applyConstraints: async () => {},
                stop() {}
              };
              return {
                getTracks: () => [track],
                getVideoTracks: () => [track]
              };
            }
          }
        },
        lookupCodeLocally: () => ({
          status: 'owned',
          owned: { id: '', artist: '', title: '', catNo: '' }
        }),
        manager: {
          async fetchManifest() { return { schemaVersion: 1, packs: [] }; },
          async getPackStatus() {
            return {
              ready: true,
              hasRequired: false,
              installedBytes: 0,
              packs: [{ id: manifest.packs[0].id, label: 'Core', required: true, available: true, installed: false, totalBytes: 100 }]
            };
          },
          async downloadAllAvailablePacks() { return { ok: false }; }
        }
      });
      await elements.get('scannerTorchBtn').trigger('click');
      assert.equal(elements.get('scannerTorchBtn').textContent, 'Torch: On');
      await elements.get('scannerTorchBtn').trigger('click');
      assert.equal(elements.get('scannerTorchBtn').textContent, 'Torch: Off');

      elements.get('scannerManualInput').value = 'CAT-1';
      await elements.get('scannerManualGoBtn').trigger('click');
      await elements.get('scannerPackList').trigger('click', { target: { closest: () => null } });

      await elements.get('scannerConfirmDownloadBtn').trigger('click');
      assert.equal(elements.get('scannerGateError').textContent, 'Download failed');

      await elements.get('scannerViewManagerBtn').trigger('click');
      await new Promise((r) => setTimeout(r, 5));
      assert.ok(elements.get('scannerCapsText').textContent.includes('Unavailable'));
      assert.ok(elements.get('scannerCapsText').textContent.includes('Yes (0 MB)'));
      assert.ok(elements.get('scannerCapsText').textContent.includes('Unsupported'));
    } finally {
      ui.close();
    }

    // js/scanner-worker.js: bare WebAssembly instance, string throw in onmessage, empty luma buffer
    assert.equal(scannerWorkerMod.computeMeanLuma(new Uint8Array(0)), 128);
    const workerReplies2 = [];
    let throwStringInInit = false;
    const bareWasmScope = {
      postMessage(msg) { workerReplies2.push(msg); },
      Uint8Array,
      ArrayBuffer,
      Date,
      Math,
      Number,
      Promise,
      WebAssembly: {
        async instantiate() {
          if (throwStringInInit) throw 'plain-string-error';
          return { exports: { ping: () => 301, version: () => 1 } };
        }
      }
    };
    bareWasmScope.self = bareWasmScope;
    const workerFilePath2 = path.join(__dirname, '..', 'js', 'scanner-worker.js');
    vm.runInNewContext(fs.readFileSync(workerFilePath2, 'utf8'), bareWasmScope, { filename: workerFilePath2 });
    bareWasmScope.onmessage({ data: { type: 'init', wasmBytes: wasmBytes } });
    await new Promise((r) => setTimeout(r, 15));
    throwStringInInit = true;
    bareWasmScope.onmessage({ data: { type: 'init', wasmBytes: wasmBytes } });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(workerReplies2.some((r) => r.type === 'ready' && r.ping === 301));
    assert.ok(workerReplies2.some((r) => r.type === 'error' && r.error === 'plain-string-error'));

    // scripts/fetch-scanner-assets.mjs: outDir required, unsafe tar entries (/abs.wasm, ../bad), and isSafeRelativeAssetPath via manifest paths
    const zlib = require('node:zlib');
    const {
      runCli: runFetchCliUnsafe,
      verifyManifestFilesOnDisk,
      fetchAndVerifyScannerAssets
    } = await import('../scripts/fetch-scanner-assets.mjs');
    await assert.rejects(() => fetchAndVerifyScannerAssets(), /outDir is required/);
    function makeTarGzWithEntry(entryName) {
      const hdr = Buffer.alloc(512, 0);
      hdr.write(entryName, 0, Math.min(entryName.length, 100), 'utf8');
      hdr.write('0000644\0', 100, 'ascii');
      hdr.write('0000000\0', 108, 'ascii');
      hdr.write('0000000\0', 116, 'ascii');
      hdr.write('00000000000\0', 124, 'ascii');
      hdr.write('00000000000\0', 136, 'ascii');
      hdr.fill(0x20, 148, 156);
      hdr.write('0', 156, 'ascii');
      hdr.write('ustar\0', 257, 'ascii');
      hdr.write('00', 263, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i];
      hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
      return zlib.gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)]));
    }
    const unsafeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-unsafe-tar-'));
    try {
      for (const badName of ['/abs.wasm', '../bad']) {
        const tarPath = path.join(unsafeTmp, 'bad.tar.gz');
        const outDir = path.join(unsafeTmp, 'out');
        fs.writeFileSync(tarPath, makeTarGzWithEntry(badName));
        const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
        await assert.rejects(
          () => runFetchCliUnsafe(['--file', tarPath, '--out', outDir, '--sha256', sha]),
          /Unsafe archive member path/
        );
      }
      for (const badManifestPath of ['', '/abs.wasm', 'http://x/y']) {
        fs.writeFileSync(path.join(unsafeTmp, 'manifest.json'), JSON.stringify({
          schemaVersion: 1,
          packs: [{ id: 'p', available: true, files: [{ path: badManifestPath, sha256: 'a'.repeat(64), bytes: 1 }] }]
        }));
        assert.throws(() => verifyManifestFilesOnDisk(unsafeTmp), /Unsafe manifest file path/);
      }
    } finally {
      fs.rmSync(unsafeTmp, { recursive: true, force: true });
    }
  });

  it('covers remaining js/scanner-manager.js and js/scanner-ui.js fallback branches cleanly', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);

    // scanner-manager: blank baseUrl -> DEFAULT_BASE_URL (L17-18), empty packId (L436), pack without files (L466), downloadAllAvailablePacks w/o prior fetchManifest (L568), storage meta w/o .packs (L539), cachesImpl: null deletePack (L301), VM mem storage missing key (L235)
    const blankBaseMgr = scannerManagerMod.createScannerManager({
      baseUrl: '   ',
      cachesImpl: null,
      storage: { getItem: () => '{"schemaVersion":1}', setItem() {}, removeItem() {} },
      fetchImpl: async (u) => {
        if (String(u).endsWith('manifest.json')) return { ok: true, status: 200, async json() { return manifest; } };
        return { ok: true, status: 200, async arrayBuffer() { return wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength); } };
      },
      cryptoImpl: crypto.webcrypto
    });
    assert.equal(blankBaseMgr.resolveAssetUrl('a.wasm'), './scanner-assets/v1/a.wasm');
    assert.equal((await blankBaseMgr.downloadPack('', manifest)).ok, false);
    assert.equal((await blankBaseMgr.downloadPack({ id: 'nofiles', available: true }, manifest)).ok, false);
    assert.equal((await blankBaseMgr.deletePack('engine-shell', manifest)).ok, true);

    const noPriorCacheMgr = scannerManagerMod.createScannerManager({
      cachesImpl: makeMockCacheStorage(),
      storage: { getItem: () => '{"schemaVersion":1}', setItem() {}, removeItem() {} },
      fetchImpl: async (u) => {
        if (String(u).endsWith('manifest.json')) return { ok: true, status: 200, async json() { return manifest; } };
        return { ok: true, status: 200, headers: { get: () => null }, async arrayBuffer() { return wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength); } };
      },
      cryptoImpl: crypto.webcrypto
    });
    assert.equal((await noPriorCacheMgr.downloadAllAvailablePacks()).ok, true);

    // VM mem storage missing key (no root.localStorage)
    const mgrCode = fs.readFileSync(MANAGER_PATH, 'utf8');
    const memBox = { caches: makeMockCacheStorage(), crypto: crypto.webcrypto, URL, URLSearchParams, Response };
    memBox.window = memBox;
    vm.runInNewContext(mgrCode, memBox, { filename: MANAGER_PATH });
    const memMgr = memBox.DiskCrate.scannerManager.createScannerManager({
      cachesImpl: memBox.caches,
      cryptoImpl: crypto.webcrypto
    });
    assert.equal((await memMgr.getPackStatus(manifest)).ready, false);

    // scanner-ui: CommonJS require (L810), closed interval callback (L260), track.getCapabilities()->null (L345), stop() throwing (L325), null scannerManualInput (L413), target w/o getAttribute (L651)
    const uiCommon = require('../js/scanner-ui.js');
    assert.equal(typeof uiCommon.open, 'function');

    let capturedTick = null;
    const uiCode = fs.readFileSync(UI_PATH, 'utf8');
    const els = new Map();
    function mkEl(id) {
      const classes = new Set();
      const listeners = new Map();
      return {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        disabled: false,
        style: {},
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
          contains(c) { return classes.has(c); }
        },
        setAttribute() {},
        focus() {},
        querySelectorAll() { return []; },
        closest() { return this; },
        addEventListener(ev, fn) { listeners.set(ev, fn); },
        async trigger(ev, evObj) {
          const fn = listeners.get(ev);
          if (fn) return await fn(Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, evObj || {}));
        }
      };
    }
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerOpenManagerBtn',
      'scannerCancelGateBtn', 'scannerViewManagerBtn', 'closeScannerModalBtn', 'scannerPackList',
      'scannerStorageFooter', 'scannerCapsText', 'scannerVideo', 'scannerCanvas', 'scannerHudStatus',
      'scannerFrameCounter', 'scannerCamError', 'scannerManualResult',
      'scannerManualGoBtn', 'scannerTorchBtn', 'scannerCancelCameraBtn', 'scannerWipeBtn'
    ].forEach((id) => els.set(id, mkEl(id))); // notice scannerManualInput intentionally omitted -> L413!

    const box = {
      DiskCrate: { scannerManager: scannerManagerMod },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement(t) { return mkEl(t); },
        getElementById(id) { return els.get(id) || null; },
        addEventListener() {}
      },
      setInterval: (fn) => { capturedTick = fn; return 1; },
      clearInterval: () => {}
    };
    box.window = box;
    box.self = box;
    box.globalThis = box;
    vm.runInNewContext(uiCode, box, { filename: UI_PATH });
    const ui2 = box.DiskCrate.scannerUI;
    try {
      await ui2.open({
        navigatorImpl: {
          mediaDevices: {
            async getUserMedia() {
              const t = { getCapabilities: () => null, stop() { throw new Error('stop err'); } };
              return { getTracks: () => [t], getVideoTracks: () => [t] };
            }
          }
        },
        manager: {
          async fetchManifest() { return { schemaVersion: 1, packs: [] }; },
          async getPackStatus() { return { ready: true, installedBytes: 0, packs: [] }; }
        }
      });
      await els.get('scannerManualGoBtn').trigger('click'); // scannerManualInput is null -> L413
      await els.get('scannerPackList').trigger('click', { target: { closest: () => ({}) } }); // target w/o getAttribute -> L651
    } finally {
      ui2.close(); // track.stop() throws -> L325
    }
    if (capturedTick) capturedTick(); // invokes tick when !isOpen -> L260
  });
});
