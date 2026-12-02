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
const scannerDecodersMod = require('../js/scanner-decoders.js');
const scannerWorkerMod = require('../js/scanner-worker.js');

const DECODERS_PATH = path.join(__dirname, '..', 'js', 'scanner-decoders.js');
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
      stage: '3b',
      engineVersion: 1,
      ping: 301,
      nativeEan13: true,
      barcodeEngine: 'native-barcode-detector',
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
      assert.equal(elements.get('scannerTorchBtn').textContent, '⚡ On');
      await elements.get('scannerTorchBtn').trigger('click');
      assert.equal(elements.get('scannerTorchBtn').textContent, '⚡');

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

describe('Phase 3b Barcode Decoders, Cooldown, Batch Queue, ZXing Worker, Asset Builder & HUD/Tray UI', () => {
  it('validates GS1 check digits, normalizes JAN-13/EAN-13/UPC-A/EAN-8/CatNo codes, enforces cooldowns, and exposes window.DiskCrate/CDHunt parity', () => {
    assert.equal(scannerDecodersMod.computeGs1CheckDigit('454736661139'), '7');
    assert.equal(scannerDecodersMod.computeGs1CheckDigit('abc'), null);
    assert.equal(scannerDecodersMod.computeGs1CheckDigit(null), null);

    assert.equal(scannerDecodersMod.validateBarcodeChecksum('4547366-611397'), true);
    assert.equal(scannerDecodersMod.validateBarcodeChecksum('4547366611398'), false);
    assert.equal(scannerDecodersMod.validateBarcodeChecksum('12345'), false);

    const jan49 = scannerDecodersMod.normalizeScannedBarcode('4988002901234');
    assert.deepEqual(jan49, { valid: true, code: '4988002901234', format: 'JAN-13', isJapaneseJan: true });
    const eanNonJp = scannerDecodersMod.normalizeScannedBarcode('0012345678905');
    assert.deepEqual(eanNonJp, { valid: true, code: '0012345678905', format: 'EAN-13', isJapaneseJan: false });
    const upcA = scannerDecodersMod.normalizeScannedBarcode('012345678905');
    assert.deepEqual(upcA, { valid: true, code: '012345678905', format: 'UPC-A', isJapaneseJan: false });
    const ean8 = scannerDecodersMod.normalizeScannedBarcode('49012347');
    assert.deepEqual(ean8, { valid: true, code: '49012347', format: 'EAN-8', isJapaneseJan: false });

    assert.deepEqual(scannerDecodersMod.normalizeScannedCode(''), {
      code: '',
      codeType: 'unknown',
      format: null,
      isJapaneseJan: false,
      checksumValid: false
    });
    const invalidDigits = scannerDecodersMod.normalizeScannedCode('4976219256789');
    assert.equal(invalidDigits.codeType, 'barcode');
    assert.equal(invalidDigits.format, 'BARCODE');
    assert.equal(invalidDigits.checksumValid, false);

    const tildeCat = scannerDecodersMod.normalizeScannedCode(' cpca-1043～4 ');
    assert.equal(tildeCat.code, 'CPCA-1043~4');
    assert.equal(tildeCat.codeType, 'catno');

    const cd = scannerDecodersMod.createScanCooldown(100);
    assert.equal(cd.shouldAccept('', 10), false);
    assert.equal(cd.shouldAccept('4547366611397', 100), true);
    assert.equal(cd.shouldAccept('4547366611397', 150), false);
    assert.equal(cd.shouldAccept('4547366611397', 200), true);
    cd.shouldAccept('LACM-1000', 210);
    cd.prune(310);
    assert.equal(cd.shouldAccept('LACM-1000', 311), true);
    cd.clear();
    assert.equal(cd.shouldAccept('4547366611397', 215), true);

    const defCd = scannerDecodersMod.createScanCooldown();
    assert.equal(defCd.shouldAccept('X-1'), true);
    defCd.prune();

    // Browser VM dual-namespace parity
    const decCtx = { CDHunt: {} };
    decCtx.window = decCtx;
    decCtx.globalThis = decCtx;
    vm.runInNewContext(fs.readFileSync(DECODERS_PATH, 'utf8'), decCtx, { filename: DECODERS_PATH });
    assert.equal(decCtx.DiskCrate, decCtx.CDHunt);
    assert.equal(typeof decCtx.DiskCrate.scannerDecoders.createScanBatchQueue, 'function');
  });

  it('manages batch queue deduplication, lookup upgrades to Owned/Hunt, candidate selection, and draft generation', () => {
    const q = scannerDecodersMod.createScanBatchQueue();
    assert.equal(q.enqueue({}).added, false);
    assert.equal(q.enqueue({ code: '' }).reason, 'invalid');

    const ownedRec = { id: 'own-1', artist: 'A', title: 'Owned CD', catNo: 'OWN-100' };
    const huntRec = {
      id: 'h-1',
      artist: 'B',
      title: 'Hunt CD',
      category: 'Anime',
      regCatNo: 'HNT-200',
      tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'OP' }],
      trackSource: 'catalog'
    };

    const eOwned = q.enqueue({ code: '4547366611397', localMatch: { status: 'owned', owned: ownedRec } });
    assert.equal(eOwned.added, true);
    assert.equal(q.enqueue({ code: 'OWN-100', localMatch: { status: 'owned', owned: ownedRec } }).reason, 'duplicate');
    assert.equal(q.enqueue({ code: '4547366611397', localMatch: { status: 'owned', owned: ownedRec } }).reason, 'duplicate');

    const eHunt = q.enqueue({ code: 'HNT-200', localMatch: { status: 'hunt', hunt: huntRec } });
    assert.equal(eHunt.added, true);
    assert.equal(q.enqueue({ code: '4988001122333', localMatch: { status: 'hunt', hunt: huntRec } }).reason, 'duplicate');

    const eResolved = q.enqueue({ code: '4988002901234', source: 'zxing-wasm' });
    assert.equal(eResolved.added, true);
    q.setLookupState(eResolved.entry.key, 'loading', []);
    assert.equal(q.getSummary().pendingLookups, 1);

    const candA = {
      artist: 'Artist A',
      artistJa: 'アーティストA',
      title: 'Title A',
      catNo: 'NEW-100',
      editionLabel: 'Limited',
      barcode: '4988002901234',
      mbid: '00000000-0000-4000-8000-000000000001',
      tracks: [{ disc: 1, number: 1, title: 'T1' }],
      trackSource: 'musicbrainz'
    };
    const candB = { artist: 'Artist B', title: 'Title B', catNo: 'NEW-200' };
    q.setLookupState(eResolved.entry.key, 'resolved', [candA, candB], (probe) =>
      probe === 'NEW-100' ? { status: 'unknown' } : { status: 'unknown' }
    );
    q.selectCandidate(eResolved.entry.key, 1);
    assert.equal(q.getEntry(eResolved.entry.key).selectedCandidateIndex, 1);
    q.selectCandidate(eResolved.entry.key, 99);
    assert.equal(q.getEntry(eResolved.entry.key).selectedCandidateIndex, 1);
    q.selectCandidate('missing-key', 0);
    q.selectCandidate(eOwned.entry.key, 0);
    q.selectCandidate(eResolved.entry.key, 0);

    // Unknown code upgrading to Owned when candidate catNo matches existing Owned release
    const eUpgrade = q.enqueue({ code: '0012345678905' });
    q.setLookupState(eUpgrade.entry.key, 'resolved', [{ artist: 'A', title: 'X', catNo: 'OWN-100' }], (probe) =>
      probe === 'OWN-100' ? { status: 'owned', owned: ownedRec } : { status: 'unknown' }
    );
    assert.equal(q.getEntry(eUpgrade.entry.key).localStatus, 'owned');

    // Offline fallback entries (barcode & catno)
    const eOfflineBc = q.enqueue({ code: '012345678905' });
    const eOfflineCat = q.enqueue({ code: 'INDIE-777' });
    q.setEntryNotes(eOfflineCat.entry.key, 'Picked up at Disk Union');
    assert.equal(q.setEntryNotes('missing', 'x'), null);
    assert.equal(q.setIncludeOwnedDuplicate('missing', true), null);
    assert.equal(q.setLookupState('missing', 'error', []), null);

    let summary = q.getSummary();
    assert.equal(summary.total, 6);
    assert.equal(summary.ownedWarnings, 2);
    assert.equal(summary.huntMatches, 1);
    assert.equal(summary.readyToAdd, 4);

    // Allow owned duplicate -> readyToAdd increments
    q.setIncludeOwnedDuplicate(eOwned.entry.key, true);
    assert.equal(q.getSummary().readyToAdd, 5);

    const built = q.buildOwnedDrafts({
      purchaseShop: 'Tower Records',
      purchaseDate: '2026-11-29',
      purchasePrice: '¥2,800',
      category: 'OST',
      notes: 'Default Note'
    });
    assert.equal(built.drafts.length, 5);
    assert.equal(built.drafts.find((d) => d.key === eHunt.entry.key).huntId, 'h-1');
    assert.equal(built.drafts.find((d) => d.key === eResolved.entry.key).draft.catNo, 'NEW-100');
    assert.equal(built.drafts.find((d) => d.key === eOfflineBc.entry.key).draft.title, 'Barcode 012345678905');
    assert.equal(built.drafts.find((d) => d.key === eOfflineCat.entry.key).draft.notes, 'Picked up at Disk Union');

    assert.equal(q.remove(eUpgrade.entry.key), true);
    assert.equal(q.remove('not-there'), false);
    q.removeMany([eOfflineBc.entry.key]);
    assert.equal(q.getEntries().length, 4);
    q.clear();
    assert.equal(q.getEntries().length, 0);
  });

  it('handles Stage 3b conditional barcode-wasm requirements and zxing-wasm pack builder/worker decoding', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractZxingReaderPack,
      runCli: runBuildCli,
      sha256HexSync,
      ZXING_READER_JS_SHA256,
      ZXING_READER_WASM_SHA256
    } = await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-3b-test-'));
    try {
      // Create synthetic zxing-wasm npm tarball
      const pkgStage = path.join(tmpRoot, 'pkgstage', 'package');
      fs.mkdirSync(path.join(pkgStage, 'dist', 'iife', 'reader'), { recursive: true });
      fs.mkdirSync(path.join(pkgStage, 'dist', 'reader'), { recursive: true });
      const fakeJs = Buffer.from('self.ZXingWASM={prepareZXingModule:async()=>{},readBarcodes:async()=>[],purgeZXingModule:()=>{}};', 'utf8');
      const fakeWasm = Buffer.from(buildEngineShellWasmBytes());
      fs.writeFileSync(path.join(pkgStage, 'dist', 'iife', 'reader', 'index.js'), fakeJs);
      fs.writeFileSync(path.join(pkgStage, 'dist', 'reader', 'zxing_reader.wasm'), fakeWasm);

      const fakeTgz = path.join(tmpRoot, 'fake-zxing.tgz');
      cp.execFileSync('tar', ['-czf', fakeTgz, '-C', path.join(tmpRoot, 'pkgstage'), 'package']);
      const fakeTgzBytes = fs.readFileSync(fakeTgz);
      const fakeTgzSha = sha256HexSync(fakeTgzBytes);

      const extracted = await extractZxingReaderPack({
        tarballPath: fakeTgz,
        expectedTarballSha256: fakeTgzSha,
        verifyFileDigests: false
      });
      assert.equal(extracted.files.length, 2);
      assert.equal(extracted.files[0].path, 'barcode-wasm/zxing-reader.iife.js');

      // Also exercise fetchImpl + tarballBytes + error guards
      const fetchedPack = await extractZxingReaderPack({
        url: 'https://registry.test/zxing.tgz',
        fetchImpl: async () => new Response(fakeTgzBytes, { status: 200 }),
        expectedTarballSha256: fakeTgzSha,
        verifyFileDigests: false
      });
      assert.equal(fetchedPack.files.length, 2);

      await assert.rejects(
        () => extractZxingReaderPack({ url: 'https://registry.test/missing.tgz', fetchImpl: async () => new Response('no', { status: 404 }) }),
        /404/
      );
      await assert.rejects(
        () => extractZxingReaderPack({ tarballBytes: fakeTgzBytes, expectedTarballSha256: '0'.repeat(64) }),
        /tarball SHA-256 mismatch/i
      );
      await assert.rejects(
        () => extractZxingReaderPack({ tarballBytes: fakeTgzBytes, expectedTarballSha256: null, verifyFileDigests: true }),
        new RegExp(ZXING_READER_JS_SHA256)
      );

      // Mismatch WASM sha (using real JS sha only if JS matched -> build a tar where wasm is tested directly isn't needed if invalid WASM triggers too):
      const badWasmStage = path.join(tmpRoot, 'badwasm', 'package');
      fs.mkdirSync(path.join(badWasmStage, 'dist', 'iife', 'reader'), { recursive: true });
      fs.mkdirSync(path.join(badWasmStage, 'dist', 'reader'), { recursive: true });
      fs.writeFileSync(path.join(badWasmStage, 'dist', 'iife', 'reader', 'index.js'), 'invalid');
      fs.writeFileSync(path.join(badWasmStage, 'dist', 'reader', 'zxing_reader.wasm'), Buffer.from([0, 1, 2, 3]));
      const badWasmTgz = path.join(tmpRoot, 'badwasm.tgz');
      cp.execFileSync('tar', ['-czf', badWasmTgz, '-C', path.join(tmpRoot, 'badwasm'), 'package']);
      await assert.rejects(
        () => extractZxingReaderPack({ tarballBytes: fs.readFileSync(badWasmTgz), expectedTarballSha256: null, skipWasmValidate: false }),
        /WebAssembly\.validate/i
      );
      assert.ok(ZXING_READER_WASM_SHA256);

      // CLI with --barcode-tgz + --release-tag + --tar
      const cliOut = path.join(tmpRoot, 'out-v2');
      const cliTar = path.join(tmpRoot, 'scanner-assets-v2.tar.gz');
      await runBuildCli(
        ['--out', cliOut, '--tar', cliTar, '--barcode-tgz', fakeTgz, '--release-tag', 'scanner-assets-v2'],
        { expectedTarballSha256: fakeTgzSha, verifyFileDigests: false }
      );
      const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(cliOut, 'manifest.json'), 'utf8'));
      assert.equal(manifestOnDisk.releaseTag, 'scanner-assets-v2');
      const bcPack = manifestOnDisk.packs.find((p) => p.id === 'barcode-wasm');
      assert.equal(bcPack.available, true);
      assert.equal(bcPack.requiredWithoutNativeEan13, true);

      // Manager conditional requirements & downloadRequiredPacks
      const fileMap = new Map([
        ['https://cdn.example/scanner-assets/v1/manifest.json', Buffer.from(JSON.stringify(manifestOnDisk), 'utf8')],
        ['https://cdn.example/scanner-assets/v1/engine-shell.wasm', fs.readFileSync(path.join(cliOut, 'engine-shell.wasm'))],
        ['https://cdn.example/scanner-assets/v1/barcode-wasm/zxing-reader.iife.js', fakeJs],
        ['https://cdn.example/scanner-assets/v1/barcode-wasm/zxing_reader.wasm', fakeWasm]
      ]);
      const nativeCaches = makeMockCacheStorage();
      const mgrNative = scannerManagerMod.createScannerManager({
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: nativeCaches,
        cryptoImpl: crypto.webcrypto,
        ResponseCtor: Response,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const buf = fileMap.get(String(u));
          return buf ? new Response(buf, { status: 200 }) : new Response('miss', { status: 404 });
        }
      });
      await mgrNative.fetchManifest();
      const stNativeBefore = await mgrNative.getPackStatus(manifestOnDisk, { nativeEan13: true });
      const stNonNativeBefore = await mgrNative.getPackStatus(manifestOnDisk, { nativeEan13: false });
      assert.equal(stNativeBefore.requiredBytes, 54);
      assert.ok(stNonNativeBefore.requiredBytes > 54);

      const dlNative = await mgrNative.downloadRequiredPacks(manifestOnDisk, { nativeEan13: true }, () => {});
      assert.equal(dlNative.results.length, 1);
      assert.equal((await mgrNative.getPackStatus(manifestOnDisk, { nativeEan13: true })).ready, true);
      assert.equal((await mgrNative.getPackStatus(manifestOnDisk, { nativeEan13: false })).ready, false);

      // Verify callback overload without statusOpts (treats barcode-wasm as optional -> 1 pack), then non-native { nativeEan13: false } -> 2 packs
      const dlDefaultCap = await mgrNative.downloadRequiredPacks(() => {});
      assert.equal(dlDefaultCap.results.length, 1);
      const dlNonNative = await mgrNative.downloadRequiredPacks(manifestOnDisk, { nativeEan13: false }, () => {});
      assert.equal(dlNonNative.results.length, 2);
      const stNonNativeAfter = await mgrNative.getPackStatus(manifestOnDisk, { nativeEan13: false });
      assert.equal(stNonNativeAfter.ready, true);
      assert.equal(stNonNativeAfter.packs.find((p) => p.id === 'barcode-wasm').required, true);

      // downloadRequiredPacks failure propagation
      const failMgr = scannerManagerMod.createScannerManager({
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        ResponseCtor: Response,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          if (String(u).endsWith('manifest.json')) return new Response(fileMap.get(String(u)), { status: 200 });
          return new Response('err', { status: 500 });
        }
      });
      assert.equal((await failMgr.downloadRequiredPacks(manifestOnDisk, () => {})).ok, false);

      // Worker 3b decoding + purge + defaultLoadZxingFromBytes error/success paths
      let purged = 0;
      const core3b = scannerWorkerMod.createScannerWorkerCore({
        loadZxingFromBytes: async () => ({
          async prepareZXingModule(opts) {
            assert.ok(opts.overrides.wasmBinary instanceof ArrayBuffer);
          },
          async readBarcodes(img) {
            assert.equal(img.data instanceof Uint8ClampedArray, true);
            return [
              { text: '' },
              { text: '4988002901239' }, // invalid checksum -> filtered
              { text: '4988002901234' },
              { text: '4988002901234' }, // duplicate in same frame -> deduped
              { text: '012345678905' }   // UPC-A
            ];
          },
          purgeZXingModule() {
            purged++;
            throw new Error('purge ignore');
          }
        })
      });
      const r3b = await core3b.handleMessage({
        type: 'init',
        wasmBytes: buildEngineShellWasmBytes(),
        barcodeJsBytes: fakeJs,
        barcodeWasmBytes: fakeWasm,
        nativeEan13: false
      });
      assert.equal(r3b.barcodeEngine, 'zxing-wasm');
      assert.equal(core3b.getBarcodeEngine(), 'zxing-wasm');

      const pxU8 = new Uint8Array(4 * 4 * 4).fill(180);
      const fr = await core3b.handleMessage({ type: 'frame', width: 4, height: 4, pixels: pxU8 });
      assert.equal(fr.barcodeEngine, 'zxing-wasm');
      assert.deepEqual(fr.matches.map((m) => m.code), ['4988002901234', '012345678905']);
      await core3b.handleMessage({ type: 'shutdown' });
      assert.equal(purged, 1);

      // Worker error when ZXing fails init / invalid exports / default worker loader without importScripts
      const coreNoLoader = scannerWorkerMod.createScannerWorkerCore();
      const errNoImports = await coreNoLoader.handleMessage({
        type: 'init',
        wasmBytes: buildEngineShellWasmBytes(),
        barcodeJsBytes: fakeJs,
        barcodeWasmBytes: fakeWasm
      });
      assert.equal(errNoImports.type, 'error');
      assert.match(errNoImports.error, /Failed to initialize barcode-wasm/);

      const coreBadZxing = scannerWorkerMod.createScannerWorkerCore({ loadZxingFromBytes: async () => ({}) });
      assert.equal((await coreBadZxing.handleMessage({
        type: 'init',
        wasmBytes: buildEngineShellWasmBytes(),
        barcodeJsBytes: fakeJs,
        barcodeWasmBytes: fakeWasm
      })).type, 'error');

      // VM test exercising defaultLoadZxingFromBytes with importScripts + Blob + URL.createObjectURL
      let revokedUrl = '';
      const zxingWorkerScope = {
        WebAssembly, Uint8Array, Uint8ClampedArray, ArrayBuffer, Promise, Date, Math, Number, Set,
        Blob: function (parts) { this.parts = parts; },
        URL: {
          createObjectURL() { return 'blob:fake-zxing'; },
          revokeObjectURL(u) { revokedUrl = u; }
        },
        importScripts(url) {
          assert.equal(url, 'blob:fake-zxing');
          zxingWorkerScope.ZXingWASM = {
            prepareZXingModule: async () => {},
            readBarcodes: async () => [{ text: '49012347' }],
            purgeZXingModule: () => {}
          };
        }
      };
      zxingWorkerScope.self = zxingWorkerScope;
      zxingWorkerScope.globalThis = zxingWorkerScope;
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner-worker.js'), 'utf8'), zxingWorkerScope);
      const realLoaderCore = zxingWorkerScope.module ? null : null;
      assert.ok(revokedUrl === '' && !realLoaderCore);
      // Direct CJS require inside mocked worker globals
      const zxingBox2 = {
        module: { exports: {} },
        exports: {},
        WebAssembly, Uint8Array, Uint8ClampedArray, ArrayBuffer, Promise, Date, Math, Number, Set,
        Blob: function (parts) { this.parts = parts; },
        URL: { createObjectURL: () => 'blob:z2', revokeObjectURL: (u) => { revokedUrl = u; } },
        importScripts: () => {
          zxingBox2.ZXingWASM = {
            prepareZXingModule: async () => {},
            readBarcodes: async () => [{ text: '49012347' }],
            purgeZXingModule: () => {}
          };
        }
      };
      zxingBox2.self = zxingBox2;
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner-worker.js'), 'utf8'), zxingBox2);
      const blobCore = zxingBox2.module.exports.createScannerWorkerCore();
      const blobInit = await blobCore.handleMessage({
        type: 'init',
        wasmBytes: buildEngineShellWasmBytes(),
        barcodeJsBytes: fakeJs,
        barcodeWasmBytes: fakeWasm
      });
      assert.equal(blobInit.barcodeEngine, 'zxing-wasm');
      assert.equal(revokedUrl, 'blob:z2');
      await blobCore.handleMessage({ type: 'shutdown' });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('drives Phase 3b scanner-ui.js live BarcodeDetector/ZXing frames, 2s cooldown, online HUD lookup, and Batch Queue commit', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const fakeJs = Buffer.from('self.ZXingWASM={prepareZXingModule:async()=>{},readBarcodes:async()=>[],purgeZXingModule:()=>{}};', 'utf8');
    const fakeWasm = Buffer.from(shellWasm);
    const mf3b = buildScannerManifest(shellWasm, {
      barcodePack: {
        version: '3.1.8',
        files: [
          { path: 'barcode-wasm/zxing-reader.iife.js', bytes: fakeJs.length, contentType: 'application/javascript', sha256: crypto.createHash('sha256').update(fakeJs).digest('hex') },
          { path: 'barcode-wasm/zxing_reader.wasm', bytes: fakeWasm.length, contentType: 'application/wasm', sha256: crypto.createHash('sha256').update(fakeWasm).digest('hex') }
        ]
      }
    });

    const elements = new Map();
    function makeUiEl(id) {
      const classes = new Set();
      const listeners = new Map();
      const attrs = new Map();
      return {
        id,
        value: '',
        innerHTML: '',
        textContent: '',
        disabled: false,
        width: 0,
        height: 0,
        readyState: 4,
        videoWidth: 640,
        videoHeight: 480,
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (x, f) => { if (f === undefined) { classes.has(x) ? classes.delete(x) : classes.add(x); } else if (f) { classes.add(x); } else { classes.delete(x); } },
          contains: (x) => classes.has(x)
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) || null,
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        getContext() {
          return {
            drawImage() {},
            getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) })
          };
        },
        play: async () => {},
        async trigger(ev, evObj) {
          const fn = listeners.get(ev);
          if (fn) return await fn(Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, evObj || {}));
        }
      };
    }

    const uiIds = [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerOpenManagerBtn',
      'scannerCancelGateBtn', 'scannerViewManagerBtn', 'closeScannerModalBtn', 'scannerManagerPacksList',
      'scannerCacheFootprint', 'scannerCapsText', 'scannerVideo', 'scannerCanvas', 'scannerHudStatus',
      'scannerFrameCounter', 'scannerCamError', 'scannerStartCamBtn', 'scannerSwitchCamBtn',
      'scannerTorchBtn', 'scannerBatchToggleBtn', 'scannerSoundToggleBtn', 'scannerGuideToggleBtn',
      'scannerPreDownloadAllBtn', 'scannerBackToScanBtn', 'scannerWipeBtn', 'scannerBatchTray',
      'scannerBatchSummary', 'scannerClearBatchBtn', 'scannerCommitBatchBtn', 'scannerBatchShop',
      'scannerBatchDate', 'scannerBatchCategory', 'scannerBatchList', 'scannerManualInput',
      'scannerManualSubmitBtn', 'scannerManualResult', 'scannerHudOnlineStatus', 'scannerReticle', 'scannerReticleLabel',
      'scannerLivePill', 'scannerLightHint', 'scannerCodePill', 'scannerCamErrorRow',
      'scannerDetailsDrawer', 'scannerDetailsSummary', 'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow'
    ];
    uiIds.forEach((id) => elements.set(id, makeUiEl(id)));

    const workersCreated = [];
    class Mock3bWorker {
      constructor() {
        this.onmessage = null;
        this.terminated = false;
        this.msgs = [];
        workersCreated.push(this);
      }
      postMessage(msg) {
        this.msgs.push(msg);
        if (msg.type === 'init') {
          this.onmessage({
            data: {
              type: 'ready',
              stage: '3b',
              engineVersion: 1,
              ping: 301,
              barcodeEngine: msg.barcodeJsBytes ? 'zxing-wasm' : 'native-barcode-detector'
            }
          });
        } else if (msg.type === 'frame') {
          this.onmessage({
            data: {
              type: 'frame-result',
              framesProcessed: this.msgs.length,
              luma: msg.sampleLuma,
              hint: 'ready',
              barcodeEngine: 'zxing-wasm',
              matches: msg.pixels ? [{ code: '4988002901234', source: 'zxing-wasm' }] : []
            }
          });
        }
      }
      terminate() { this.terminated = true; }
    }

    let vibrated = 0;
    let beeped = 0;
    const uiBox = {
      DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
      ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
      navigator: {
        onLine: true,
        vibrate: () => { vibrated++; },
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities: () => ({ torch: true }), applyConstraints: async () => {}, stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      AudioContext: function () {
        this.currentTime = 0;
        this.destination = {};
        this.createOscillator = () => ({ type: '', frequency: { value: 0 }, connect() {}, start() { beeped++; }, stop() {} });
        this.createGain = () => ({ gain: { value: 0 }, connect() {} });
      },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement: (t) => makeUiEl(t),
        getElementById: (id) => elements.get(id) || null,
        addEventListener() {}
      },
      setInterval: () => 99,
      clearInterval: () => {}
    };
    uiBox.window = uiBox;
    uiBox.self = uiBox;
    uiBox.globalThis = uiBox;
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), uiBox, { filename: UI_PATH });
    const ui = uiBox.DiskCrate.scannerUI;

    const committedPayloads = [];
    const acquiredIds = [];
    let huntChecked = false;
    const cache3b = makeMockCacheStorage();
    const fetch3b = async (u) => {
      const s = String(u);
      if (s.endsWith('manifest.json')) return new Response(JSON.stringify(mf3b), { status: 200 });
      if (s.endsWith('engine-shell.wasm')) return new Response(shellWasm, { status: 200 });
      if (s.endsWith('zxing-reader.iife.js')) return new Response(fakeJs, { status: 200 });
      if (s.endsWith('zxing_reader.wasm')) return new Response(fakeWasm, { status: 200 });
      return new Response('404', { status: 404 });
    };

    try {
      await ui.open({
        appMode: 'collection',
        cachesImpl: cache3b,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetch3b,
        WorkerCtor: Mock3bWorker,
        navigatorImpl: uiBox.navigator,
        globalObj: { navigator: uiBox.navigator, Worker: Mock3bWorker, WebAssembly, caches: cache3b, AudioContext: uiBox.AudioContext },
        lookupCodeLocally: (code) => {
          if (code === '4547366611397') return { status: 'owned', owned: { id: 'o1', artist: 'A', title: 'Owned', catNo: 'OWN-1' } };
          if (code === 'HNT-9') return { status: 'hunt', hunt: { id: 'h9', artist: 'H', title: 'Hunt', regCatNo: 'HNT-9' }, acquired: huntChecked };
          return { status: 'unknown', code };
        },
        lookupReleaseOnline: async (code) => {
          if (code === '4988002901234') {
            return [{ artist: 'Online Artist', title: 'Online Album', catNo: 'ONL-1', editionLabel: 'Regular', barcode: code, tracks: [{ disc: 1, number: 1, title: 'Song 1' }], trackSource: 'musicbrainz' }];
          }
          if (code === '0012345678905') return [];
          throw new Error('lookup err');
        },
        onMarkHuntAcquired: (id) => { acquiredIds.push(id); huntChecked = true; },
        commitScannedBatch: async (drafts) => { committedPayloads.push(drafts); return { ok: true, count: drafts.length }; }
      });

      assert.ok(elements.get('scannerGateSizeText').textContent.includes('2 packs'));
      await elements.get('scannerConfirmDownloadBtn').trigger('click');
      assert.ok(workersCreated[0].msgs[0].barcodeJsBytes);
      assert.ok(elements.get('scannerHudStatus').textContent.includes('ZXing Barcode Ready'));

      // Toggle sound ON and process live ZXing frame tick -> auto-enqueues & resolves online MB candidate
      await elements.get('scannerSoundToggleBtn').trigger('click');
      await ui.processFrameTick();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(vibrated >= 1, true);
      assert.equal(beeped >= 1, true);
      assert.equal(ui.getBatchQueue().getEntries().length, 1);
      assert.ok(elements.get('scannerHudOnlineStatus').innerHTML.includes('Online Album'));
      assert.ok(elements.get('scannerBatchList').innerHTML.includes('1 tracks'));

      // Duplicate within 2s cooldown rejected
      assert.equal(ui.handleDetectedCode('4988002901234', 'camera', { fromLiveCamera: true }), false);

      // Enqueue Owned + toggle include duplicate + Hunt Mark Acquired + online Queue/Edit buttons
      ui.handleDetectedCode('4547366611397', 'camera', { fromLiveCamera: true });
      assert.ok(elements.get('scannerBatchSummary').textContent.includes('1 already owned'));
      await elements.get('scannerBatchList').trigger('change', { target: { checked: true, getAttribute: (k) => (k === 'data-batch-dup' ? 'barcode:4547366611397' : null) } });
      await elements.get('scannerBatchList').trigger('click', { target: { closest: () => ({ getAttribute: (k) => (k === 'data-batch-remove' ? 'barcode:4547366611397' : null) }) } });

      // Manual Hunt -> Mark Acquired & Queue -> Clear & Commit flow
      elements.get('scannerManualInput').value = 'HNT-9';
      await elements.get('scannerManualSubmitBtn').trigger('click');
      await elements.get('scannerManualResult').trigger('click', { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-acquire' ? 'h9' : null) }) } });
      assert.deepEqual(acquiredIds, ['h9']);
      await elements.get('scannerManualResult').trigger('click', { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue' ? 'HNT-9' : null) }) } });

      // Empty + failing online lookup branches
      await ui.handleDetectedCode('0012345678905', 'manual', { fromLiveCamera: false });
      await ui.handleDetectedCode('012345678905', 'manual', { fromLiveCamera: false });
      await new Promise((r) => setTimeout(r, 15));

      elements.get('scannerBatchShop').value = 'Book Off';
      elements.get('scannerBatchDate').value = '2026-11-29';
      elements.get('scannerBatchCategory').value = 'Game';
      await elements.get('scannerCommitBatchBtn').trigger('click');
      assert.equal(committedPayloads.length, 1);
      assert.equal(committedPayloads[0].length, 2);
      assert.equal(ui.getBatchQueue().getEntries().length, 0);

      // Clear & Batch Toggle + Native BarcodeDetector test on reopen
      await elements.get('scannerBatchToggleBtn').trigger('click');
      ui.close();

      let nativeDetectThrows = false;
      class MockNativeDetector {
        async detect() {
          if (nativeDetectThrows) throw new Error('detect err');
          return [{ rawValue: 'bad' }, { rawValue: '012345678905' }];
        }
      }
      const nativeCapsGlobal = {
        navigator: uiBox.navigator,
        Worker: Mock3bWorker,
        WebAssembly,
        caches: makeMockCacheStorage(),
        BarcodeDetector: Object.assign(MockNativeDetector, { getSupportedFormats: async () => ['ean_13'] })
      };
      await ui.open({
        appMode: 'collection',
        cachesImpl: nativeCapsGlobal.caches,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetch3b,
        WorkerCtor: Mock3bWorker,
        navigatorImpl: uiBox.navigator,
        globalObj: nativeCapsGlobal,
        lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
        lookupReleaseOnline: async () => []
      });
      await elements.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.processFrameTick();
      assert.equal(ui.getBatchQueue().getEntries().some((e) => e.code === '012345678905'), true);
      nativeDetectThrows = true;
      await ui.processFrameTick();
      await elements.get('scannerClearBatchBtn').trigger('click');
      assert.equal(ui.getBatchQueue().getEntries().length, 0);

      // Cover squareReticle mode + [data-scanner-queue-cand] + [data-scanner-edit-cand] + Manager View non-native capsText
      await elements.get('scannerGuideToggleBtn').trigger('click');
      await ui.processFrameTick();

      const openedEditCands = [];
      ui.close();
      await ui.open({
        appMode: 'collection',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetch3b,
        WorkerCtor: Mock3bWorker,
        navigatorImpl: { onLine: true, vibrate() { throw new Error('vibrate blocked'); }, mediaDevices: uiBox.navigator.mediaDevices },
        globalObj: { navigator: { onLine: true }, Worker: Mock3bWorker, WebAssembly, caches: cache3b },
        lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
        lookupReleaseOnline: async () => [{ artist: 'Cand', title: 'Hit', catNo: 'CND-1', tracks: [{ disc: 1, number: 1, title: 'T1' }, { disc: 1, number: 2, title: 'T2' }, { disc: 1, number: 3, title: 'T3' }, { disc: 1, number: 4, title: 'T4' }] }],
        openAddReleaseWithCandidate: (c, raw) => openedEditCands.push({ c, raw })
      });
      await elements.get('scannerViewManagerBtn').trigger('click');
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(elements.get('scannerCapsText').textContent.includes('No (ZXing WASM)'));
      await elements.get('scannerBackToScanBtn').trigger('click');
      await elements.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.handleDetectedCode('4988002901234', 'manual', { fromLiveCamera: true });
      await new Promise((r) => setTimeout(r, 15));
      await elements.get('scannerManualResult').trigger('click', { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue-cand' ? '0' : null) }) } });
      await elements.get('scannerManualResult').trigger('click', { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-edit-cand' ? '0' : null) }) } });
      assert.equal(openedEditCands.length, 1);

      // Offline unknown lookup message branch + AudioContext throwing branch
      ui.close();
      const throwAudioBox = {
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
        document: uiBox.document,
        setInterval: () => 99,
        clearInterval: () => {}
      };
      throwAudioBox.window = throwAudioBox; throwAudioBox.self = throwAudioBox; throwAudioBox.globalThis = throwAudioBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), throwAudioBox);
      const uiOff = throwAudioBox.DiskCrate.scannerUI;
      await uiOff.open({
        appMode: 'collection',
        cachesImpl: cache3b,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetch3b,
        WorkerCtor: Mock3bWorker,
        navigatorImpl: { onLine: false, mediaDevices: uiBox.navigator.mediaDevices },
        globalObj: { navigator: { onLine: false }, Worker: Mock3bWorker, WebAssembly, caches: cache3b, AudioContext: function () { throw new Error('audio err'); } },
        lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
        lookupReleaseOnline: async () => []
      });
      await elements.get('scannerSoundToggleBtn').trigger('click');
      await uiOff.handleDetectedCode('4988002901234', 'camera', { fromLiveCamera: true });
      assert.ok(elements.get('scannerHudOnlineStatus').innerHTML.includes('Offline'));
      uiOff.close();

      // Sparse/default branches for scanner-decoders.js + build-scanner-assets.mjs + scanner-worker.js
      const q2 = scannerDecodersMod.createScanBatchQueue();
      const spHunt = q2.enqueue({ code: 'SP-1', localMatch: { status: 'hunt', hunt: { id: 'sh1' } } });
      const spCand = q2.enqueue({ code: '49012347' });
      q2.setLookupState(spCand.entry.key, 'resolved', [{}]);
      const upgHunt = q2.enqueue({ code: '0012345678905' });
      q2.setLookupState(upgHunt.entry.key, 'resolved', [{ barcode: 'SP-1' }], (p) =>
        p === 'SP-1' ? { status: 'hunt', hunt: { id: 'sh1', artist: 'X', title: 'Y' } } : { status: 'unknown' }
      );
      assert.equal(q2.getEntry(upgHunt.entry.key).localStatus, 'hunt');
      assert.equal(q2.buildOwnedDrafts().drafts.length >= 2, true);
      q2.removeMany(null);
      assert.ok(spHunt.added);

      const { extractZxingReaderPack, buildScannerManifest: bsm, buildEngineShellWasmBytes: bes } = await import('../scripts/build-scanner-assets.mjs');
      await assert.rejects(() => extractZxingReaderPack({ fetchImpl: null }), /No fetch/);
      const defaultMf = bsm(bes(), { barcodePack: { files: [] } });
      assert.equal(defaultMf.releaseTag, 'scanner-assets-v1');
      const prepErr = await scannerWorkerMod.createScannerWorkerCore({
        loadZxingFromBytes: async () => ({
          prepareZXingModule: async () => { throw new Error('prep failed'); },
          readBarcodes: async () => []
        })
      }).handleMessage({ type: 'init', wasmBytes: shellWasm, barcodeJsBytes: fakeJs, barcodeWasmBytes: fakeWasm });
      assert.equal(prepErr.type, 'error');
      assert.match(prepErr.error, /prep failed/);
    } finally {
      ui.close();
    }
  });

  it('sweeps remaining Phase 3b branches across scanner-decoders, scanner-worker, build-scanner-assets, and scanner-ui', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractZxingReaderPack,
      runCli: runBuildCli,
      sha256HexSync
    } = await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');
    const shellWasm = buildEngineShellWasmBytes();

    // 1) js/scanner-decoders.js remaining null/default branches
    assert.equal(scannerDecodersMod.validateBarcodeChecksum(null), false);
    assert.equal(scannerDecodersMod.validateBarcodeChecksum('1234567a'), false);
    assert.equal(scannerDecodersMod.normalizeScannedBarcode(null).valid, false);
    assert.equal(scannerDecodersMod.normalizeScannedCode('12345678').format, 'BARCODE');
    assert.equal(scannerDecodersMod.normalizeScannedCode('abcd-1').format, 'CATNO');

    const qSweep = scannerDecodersMod.createScanBatchQueue();
    assert.equal(qSweep.enqueue().added, false);
    const z1 = qSweep.enqueue({ code: 'Z-1', localMatch: {} });
    assert.equal(z1.entry.lookupStatus, 'idle');
    const z2 = qSweep.enqueue({ code: 'Z-2', detectedAt: 12345 });
    assert.equal(z2.entry.detectedAt, 12345);
    qSweep.setLookupState(z1.entry.key, 'resolved', null);
    qSweep.setEntryNotes(z1.entry.key, null);
    const zCand = qSweep.enqueue({ code: '49012347' });
    qSweep.setLookupState(zCand.entry.key, 'resolved', [{ title: 'C1' }]);
    qSweep.getEntry(zCand.entry.key).selectedCandidateIndex = 5;
    const zDrafts = qSweep.buildOwnedDrafts({});
    assert.equal(zDrafts.drafts.find((d) => d.key === zCand.entry.key).draft.category, 'Uncategorized');

    // 2) js/scanner-worker.js remaining normalizeDecodedBarcode + defaultLoadZxingFromBytes error branches
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode(null).valid, false);
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode('123').valid, false);
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode('1234567a').valid, false);
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode('0012345678905').format, 'EAN-13');
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode('49012347').format, 'EAN-8');
    const dvCore = scannerWorkerMod.createScannerWorkerCore();
    const dvInit = await dvCore.handleMessage({ type: 'init', wasmBytes: new DataView(shellWasm.buffer) });
    assert.equal(dvInit.type, 'ready');

    const noRegBox = {
      module: { exports: {} },
      exports: {},
      WebAssembly, Uint8Array, Uint8ClampedArray, ArrayBuffer, Promise, Date, Math, Number, Set,
      Blob: function (p) { this.p = p; },
      URL: {
        createObjectURL: () => 'blob:noreg',
        revokeObjectURL: () => { throw new Error('revoke ignored'); }
      },
      importScripts: () => {} // intentionally omits ZXingWASM
    };
    noRegBox.self = noRegBox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner-worker.js'), 'utf8'), noRegBox);
    const noRegInit = await noRegBox.module.exports.createScannerWorkerCore().handleMessage({
      type: 'init',
      wasmBytes: shellWasm,
      barcodeJsBytes: new Uint8Array([1, 2, 3]),
      barcodeWasmBytes: shellWasm
    });
    assert.equal(noRegInit.type, 'error');
    assert.match(noRegInit.error, /failed to register inside worker/);

    // Missing Blob / missing URL.createObjectURL inside defaultLoadZxingFromBytes
    assert.equal(scannerWorkerMod.normalizeDecodedBarcode(123).valid, false);
    const noBlobBox = {
      module: { exports: {} }, exports: {}, WebAssembly, Uint8Array, Uint8ClampedArray, ArrayBuffer, Promise, Date, Math, Number, Set,
      URL: {}, importScripts: () => {}
    };
    noBlobBox.self = noBlobBox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner-worker.js'), 'utf8'), noBlobBox);
    const noBlobRes = await noBlobBox.module.exports.createScannerWorkerCore().handleMessage({
      type: 'init', wasmBytes: shellWasm, barcodeJsBytes: new Uint8Array([1, 2]), barcodeWasmBytes: shellWasm
    });
    assert.equal(noBlobRes.type, 'error');

    const noUrlBox = {
      module: { exports: {} }, exports: {}, WebAssembly, Uint8Array, Uint8ClampedArray, ArrayBuffer, Promise, Date, Math, Number, Set,
      Blob: function (p) { this.p = p; }, URL: {}, importScripts: () => {}
    };
    noUrlBox.self = noUrlBox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner-worker.js'), 'utf8'), noUrlBox);
    const noUrlRes = await noUrlBox.module.exports.createScannerWorkerCore().handleMessage({
      type: 'init', wasmBytes: shellWasm, barcodeJsBytes: new Uint8Array([1, 2]), barcodeWasmBytes: shellWasm
    });
    assert.equal(noUrlRes.type, 'error');

    // 3) scripts/build-scanner-assets.mjs remaining branches
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-3b-swp-'));
    try {
      const pkg = path.join(tmpDir, 'pkg', 'package');
      fs.mkdirSync(path.join(pkg, 'dist', 'iife', 'reader'), { recursive: true });
      fs.mkdirSync(path.join(pkg, 'dist', 'reader'), { recursive: true });
      const jsBuf = Buffer.from('self.ZXingWASM={prepareZXingModule:async()=>{},readBarcodes:async()=>[]};', 'utf8');
      fs.writeFileSync(path.join(pkg, 'dist', 'iife', 'reader', 'index.js'), jsBuf);
      fs.writeFileSync(path.join(pkg, 'dist', 'reader', 'zxing_reader.wasm'), shellWasm);
      const tgzPath = path.join(tmpDir, 'z.tgz');
      cp.execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmpDir, 'pkg'), 'package']);
      const tgzBytes = fs.readFileSync(tgzPath);
      const tgzSha = sha256HexSync(tgzBytes);

      const u8Extract = await extractZxingReaderPack({
        tarballBytes: new Uint8Array(tgzBytes),
        expectedTarballSha256: null,
        verifyFileDigests: false
      });
      assert.equal(u8Extract.files.length, 2);

      await assert.rejects(
        () => extractZxingReaderPack({ url: 'https://x.test/net.tgz', fetchImpl: async () => null }),
        /network error/
      );

      const sparseMf = buildScannerManifest(shellWasm, {
        barcodePack: { files: [{ path: 'barcode-wasm/a.js', contentType: 'application/javascript', sha256: 'a'.repeat(64) }] }
      });
      assert.equal(sparseMf.packs.find((p) => p.id === 'barcode-wasm').totalBytes, 0);

      await runBuildCli(
        ['--out', path.join(tmpDir, 'cliout'), '--include-barcode-wasm'],
        { fetchImpl: async () => new Response(tgzBytes, { status: 200 }), expectedTarballSha256: tgzSha, verifyFileDigests: false }
      );
      assert.equal(fs.existsSync(path.join(tmpDir, 'cliout', 'barcode-wasm', 'zxing-reader.iife.js')), true);

      // Omitting expectedTarballSha256 with tarballPath verifies against ZXING_WASM_TARBALL_SHA256
      await assert.rejects(() => extractZxingReaderPack({ tarballPath: tgzPath }), /tarball SHA-256 mismatch/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4) js/scanner-ui.js remaining branches: without scannerDecoders AND with scannerDecoders edge cases
    function mkEl(id) {
      const classes = new Set();
      const listeners = new Map();
      return {
        id, value: '', innerHTML: '', textContent: '', disabled: false, width: 0, height: 0, readyState: 4, videoWidth: 640, videoHeight: 480,
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (x, f) => { if (f === undefined) { classes.has(x) ? classes.delete(x) : classes.add(x); } else if (f) { classes.add(x); } else { classes.delete(x); } },
          contains: (x) => classes.has(x)
        },
        setAttribute() {},
        getAttribute: () => null,
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        getContext: () => ({ drawImage() {}, getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(180) }) }),
        play: async () => {},
        async trigger(ev, evObj) {
          const fn = listeners.get(ev);
          if (fn) return await fn(Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, evObj || {}));
        }
      };
    }

    const elsA = new Map();
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerOpenManagerBtn',
      'scannerCancelGateBtn', 'scannerViewManagerBtn', 'closeScannerModalBtn', 'scannerManagerPacksList',
      'scannerCacheFootprint', 'scannerCapsText', 'scannerVideo', 'scannerCanvas', 'scannerHudStatus',
      'scannerFrameCounter', 'scannerCamError', 'scannerStartCamBtn', 'scannerSwitchCamBtn',
      'scannerTorchBtn', 'scannerBatchToggleBtn', 'scannerSoundToggleBtn', 'scannerGuideToggleBtn',
      'scannerPreDownloadAllBtn', 'scannerBackToScanBtn', 'scannerWipeBtn', 'scannerBatchTray',
      'scannerBatchSummary', 'scannerClearBatchBtn', 'scannerCommitBatchBtn', 'scannerBatchShop',
      'scannerBatchDate', 'scannerBatchCategory', 'scannerBatchList', 'scannerManualInput',
      'scannerManualSubmitBtn', 'scannerManualResult', 'scannerHudOnlineStatus', 'scannerReticle', 'scannerReticleLabel',
      'scannerLivePill', 'scannerLightHint', 'scannerCodePill', 'scannerCamErrorRow',
      'scannerDetailsDrawer', 'scannerDetailsSummary', 'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow'
    ].forEach((id) => elsA.set(id, mkEl(id)));

    const noDecBox = {
      DiskCrate: { scannerManager: scannerManagerMod },
      ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
      document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => elsA.get(id) || null, addEventListener() {} },
      setInterval: () => 1,
      clearInterval: () => {}
    };
    noDecBox.window = noDecBox; noDecBox.self = noDecBox; noDecBox.globalThis = noDecBox;
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), noDecBox, { filename: UI_PATH });
    const uiNoDec = noDecBox.DiskCrate.scannerUI;

    const fakeJsBuf = Buffer.from('self.ZXingWASM={};', 'utf8');
    const mf3b = buildScannerManifest(shellWasm, {
      barcodePack: {
        version: '3.1.8',
        files: [
          { path: 'barcode-wasm/zxing-reader.iife.js', bytes: fakeJsBuf.length, contentType: 'application/javascript', sha256: crypto.createHash('sha256').update(fakeJsBuf).digest('hex') },
          { path: 'barcode-wasm/zxing_reader.wasm', bytes: shellWasm.length, contentType: 'application/wasm', sha256: crypto.createHash('sha256').update(shellWasm).digest('hex') }
        ]
      }
    });
    const fMap = new Map([
      ['manifest.json', JSON.stringify(mf3b)],
      ['engine-shell.wasm', shellWasm],
      ['barcode-wasm/zxing-reader.iife.js', fakeJsBuf],
      ['barcode-wasm/zxing_reader.wasm', shellWasm]
    ]);
    const fetchMf = async (u) => {
      for (const [k, v] of fMap.entries()) {
        if (String(u).endsWith(k)) return new Response(v, { status: 200 });
      }
      return new Response('404', { status: 404 });
    };

    class ThrowDetector {
      constructor() { throw new Error('detector init fail'); }
      static async getSupportedFormats() { return ['ean_13']; }
    }
    class EmptyValDetector {
      async detect() { return [{ rawValue: '' }, { rawValue: '49012347' }, { rawValue: '4547366611397' }]; }
      static async getSupportedFormats() { return ['ean_13']; }
    }
    class SimpleW {
      constructor() { this.onmessage = null; }
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready' } });
        else if (m.type === 'frame') this.onmessage({ data: { type: 'frame-result', framesProcessed: 1 } });
      }
      terminate() {}
    }

    try {
      await uiNoDec.open({
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: SimpleW,
        navigatorImpl: { mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: {}, Worker: SimpleW, WebAssembly, caches: makeMockCacheStorage(), BarcodeDetector: ThrowDetector }
      });
      await elsA.get('scannerConfirmDownloadBtn').trigger('click');
      assert.equal(uiNoDec.handleDetectedCode('', 'manual', { fromLiveCamera: false }), false);
      assert.equal(uiNoDec.handleDetectedCode('4547366611397', 'manual', { fromLiveCamera: false }), true);
      assert.equal(uiNoDec.handleDetectedCode('cpca-1004', 'manual', { fromLiveCamera: false }), true);
      uiNoDec.close();

      await uiNoDec.open({
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: SimpleW,
        navigatorImpl: { mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: {}, Worker: SimpleW, WebAssembly, caches: makeMockCacheStorage(), BarcodeDetector: EmptyValDetector }
      });
      await elsA.get('scannerConfirmDownloadBtn').trigger('click');
      await uiNoDec.processFrameTick();
      await elsA.get('scannerBatchList').trigger('click', { target: { closest: () => ({ getAttribute: () => 'x' }) } });
      await elsA.get('scannerBatchList').trigger('change', { target: { getAttribute: () => 'x', checked: true } });
    } finally {
      uiNoDec.close();
    }

    // With scannerDecoders: frameInFlight guard, drawImage/getImageData errors, close mid-detect, Owned cand badge, sparse cand, stale lookup, rejecting online batch lookup, no AudioContext, batch UI no-ops
    const decBox = {
      DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
      ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
      document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => elsA.get(id) || null, addEventListener() {} },
      setInterval: () => 2,
      clearInterval: () => {}
    };
    decBox.window = decBox; decBox.self = decBox; decBox.globalThis = decBox;
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), decBox, { filename: UI_PATH });
    const uiDec = decBox.DiskCrate.scannerUI;

    let closeMidDetect = false;
    let frameMatchesOmitSource = false;
    class FlexWorker {
      constructor() { this.onmessage = null; }
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready' } });
        else if (m.type === 'frame') {
          this.onmessage({
            data: {
              type: 'frame-result',
              framesProcessed: 1,
              matches: frameMatchesOmitSource ? [{ code: '49012347' }] : undefined
            }
          });
        }
      }
      terminate() {}
    }
    class MidCloseDetector {
      async detect() {
        if (closeMidDetect) uiDec.close();
        return [{ rawValue: '0012345678905' }];
      }
      static async getSupportedFormats() { return ['ean_13']; }
    }

    try {
      await uiDec.open({
        appMode: 'collection',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: FlexWorker,
        navigatorImpl: { mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: FlexWorker, WebAssembly, caches: makeMockCacheStorage(), BarcodeDetector: MidCloseDetector },
        lookupCodeLocally: (c) => (c === 'OWN-DUP' ? { status: 'owned', owned: { id: 'o1', artist: 'A', title: 'T', catNo: 'OWN-DUP' } } : { status: 'unknown', code: c }),
        lookupReleaseOnline: async (c) => {
          if (c === '012345678905') {
            await new Promise((r) => setTimeout(r, 30));
            return [{ artist: 'Stale', title: 'Stale' }];
          }
          if (c === '4547366611397') {
            throw new Error('batch online err');
          }
          return [{ catNo: 'OWN-DUP' }, {}];
        }
      });
      await elsA.get('scannerConfirmDownloadBtn').trigger('click');

      // Toggle sound ON with NO AudioContext (L112)
      await elsA.get('scannerSoundToggleBtn').trigger('click');

      // drawImage 9-arg throwing -> 5-arg fallback (L524-525) + getImageData throwing (L542)
      let ctxThrowMode = 'draw9';
      elsA.get('scannerCanvas').getContext = () => ({
        drawImage(...args) {
          if (ctxThrowMode === 'draw9' && args.length >= 9) throw new Error('9-arg err');
        },
        getImageData(_x, _y, w, h) {
          if (ctxThrowMode === 'imgdata') throw new Error('getImageData err');
          return { data: new Uint8ClampedArray(w * h * 4).fill(180) };
        }
      });
      await uiDec.processFrameTick();
      ctxThrowMode = 'imgdata';
      await uiDec.processFrameTick();
      ctxThrowMode = 'ok';

      // Commit with no commitScannedBatch (L904) + empty batchList UI clicks (L1148, L1157)
      await elsA.get('scannerCommitBatchBtn').trigger('click');
      await elsA.get('scannerBatchList').trigger('click', { target: { closest: () => null } });
      await elsA.get('scannerBatchList').trigger('change', { target: { getAttribute: () => null } });

      // Stale lookup: start 012345678905 then immediately supersede with 4988002901234 (Owned catNo cand + sparse {} cand)
      uiDec.handleDetectedCode('012345678905', 'manual', { fromLiveCamera: false });
      uiDec.handleDetectedCode('4988002901234', 'manual', { fromLiveCamera: false });
      await new Promise((r) => setTimeout(r, 45));
      assert.ok(elsA.get('scannerHudOnlineStatus').innerHTML.includes('Already Owned (OWN-DUP)'));

      // Live rejecting online lookup while queued in batchQueue (L836) + close mid-detect (L564-566)
      uiDec.handleDetectedCode('4547366611397', 'camera', { fromLiveCamera: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(uiDec.getBatchQueue().getEntry('barcode:4547366611397').lookupStatus, 'error');

      // Delete barcode-wasm pack inside manager (L1209) + worker frame-result matching w/o source (L447)
      frameMatchesOmitSource = true;
      await uiDec.processFrameTick();
      await elsA.get('scannerManagerPacksList').trigger('click', {
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'barcode-wasm' : null) }) }
      });

      // Reopen to trigger closeMidDetect (L564-566)
      await uiDec.open({
        appMode: 'collection',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: FlexWorker,
        navigatorImpl: { mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: FlexWorker, WebAssembly, caches: makeMockCacheStorage(), BarcodeDetector: MidCloseDetector },
        lookupCodeLocally: () => ({ status: 'unknown', code: '' })
      });
      await elsA.get('scannerConfirmDownloadBtn').trigger('click');
      closeMidDetect = true;
      await uiDec.processFrameTick();

      // Test [data-scanner-queue] & [data-scanner-queue-cand] when lookupCodeLocally is omitted + Sound w/o vibrate
      uiDec.close();
      await uiDec.open({
        appMode: 'hunt',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: FlexWorker,
        lookupReleaseOnline: async () => [{ artist: 'X', title: 'Y', catNo: 'XY-1' }]
      });
      await uiDec.handleDetectedCode('4988002901234', 'manual', { fromLiveCamera: false });
      await new Promise((r) => setTimeout(r, 15));
      await elsA.get('scannerManualResult').trigger('click', {
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue' ? '4988002901234' : null) }) }
      });
      await elsA.get('scannerManualResult').trigger('click', {
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue-cand' ? '0' : null) }) }
      });

      // Trigger batchList click & change when batchQueue is null (`uiNoDec`), and click/change lacking `.closest`
      await elsA.get('scannerBatchList').trigger('click', { target: { closest: () => ({ getAttribute: () => 'x' }) } });
      await elsA.get('scannerBatchList').trigger('change', { target: { getAttribute: () => 'x', checked: true } });
      await uiDec.open({
        appMode: 'collection',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: fetchMf,
        WorkerCtor: FlexWorker,
        lookupCodeLocally: () => ({ status: 'hunt', hunt: { id: 'h-sparse', artist: 'A', title: 'T', catalog: 'CAT-X' } }),
        lookupReleaseOnline: async () => null
      });
      await elsA.get('scannerBatchList').trigger('click', { target: { getAttribute: () => null } });
      assert.equal(uiDec.handleDetectedCode('H-SP', 'manual', { fromLiveCamera: false }), true);
      uiDec.close();

      // Test manager Planned Fallback + custom manager omitting detectCapabilities + out-of-bounds selectedCandidateIndex
      const mf3aOnly = buildScannerManifest(shellWasm);
      const planCache = makeMockCacheStorage();
      await uiDec.open({
        appMode: 'collection',
        cachesImpl: planCache,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        scannerManager: {
          createScannerManager: scannerManagerMod.createScannerManager,
          formatBytes: scannerManagerMod.formatBytes
        },
        fetchImpl: async (u) => String(u).endsWith('manifest.json') ? new Response(JSON.stringify(mf3aOnly), { status: 200 }) : new Response(shellWasm, { status: 200 }),
        WorkerCtor: FlexWorker,
        lookupReleaseOnline: async () => [{ artist: '', title: '' }]
      });
      await elsA.get('scannerViewManagerBtn').trigger('click');
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(elsA.get('scannerCapsText').textContent.includes('Planned Fallback'));
      await elsA.get('scannerConfirmDownloadBtn').trigger('click');
      await uiDec.handleDetectedCode('4988002901234', 'camera', { fromLiveCamera: true });
      await new Promise((r) => setTimeout(r, 15));
      const bEnt = uiDec.getBatchQueue().getEntry('barcode:4988002901234');
      if (bEnt) bEnt.selectedCandidateIndex = 9;
      uiDec.getBatchQueue().selectCandidate('barcode:4988002901234', 9);
      uiDec.close();

      // Test navigatorImpl: null, AudioContext throwing/no stop(), postMessage throw, and omitted DOM elements
      const minEls = new Map();
      ['scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
        'scannerVideo', 'scannerCanvas', 'scannerConfirmDownloadBtn', 'scannerSoundToggleBtn',
        'scannerCommitBatchBtn', 'scannerBatchTray'].forEach((id) => minEls.set(id, mkEl(id)));
      const throwingAudioBox = {
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
        navigator: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        AudioContext: function () {
          this.currentTime = 0; this.destination = {};
          this.createOscillator = () => ({ type: '', frequency: { value: 0 }, connect() {}, start() { throw new Error('osc start err'); } });
          this.createGain = () => ({ gain: { value: 0 }, connect() {} });
        },
        document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => minEls.get(id) || null, addEventListener() {} },
        setInterval: () => 5,
        clearInterval: () => {}
      };
      throwingAudioBox.window = throwingAudioBox; throwingAudioBox.self = throwingAudioBox; throwingAudioBox.globalThis = throwingAudioBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), throwingAudioBox);
      const uiMin = throwingAudioBox.DiskCrate.scannerUI;
      try {
        let throwFrameMsg = false;
        class ThrowFrameW {
          constructor() { this.onmessage = null; }
          postMessage(m) {
            if (m.type === 'init') this.onmessage({ data: { type: 'ready' } });
            else if (throwFrameMsg) throw new Error('postMessage fail');
            else this.onmessage({ data: { type: 'frame-result', framesProcessed: 1 } });
          }
          terminate() {}
        }
        await uiMin.open({
          appMode: 'collection',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: ThrowFrameW,
          lookupCodeLocally: (c) => (c === '4547366611397' ? { status: 'owned', owned: { id: 'o1', artist: 'A', title: 'T', catNo: 'O-1' } } : { status: 'unknown', code: c }),
          lookupReleaseOnline: async () => null,
          commitScannedBatch: async () => ({ ok: true })
        });
        await minEls.get('scannerConfirmDownloadBtn').trigger('click');
        await minEls.get('scannerSoundToggleBtn').trigger('click');
        uiMin.handleDetectedCode('4547366611397', 'camera', { fromLiveCamera: true });
        await minEls.get('scannerCommitBatchBtn').trigger('click'); // 0 ready items -> L913
        uiMin.handleDetectedCode('4988002901234'); // omitted opts -> L849, omitted manualResult/onlineStatus -> L751
        await new Promise((r) => setTimeout(r, 15));
        await minEls.get('scannerCommitBatchBtn').trigger('click'); // omitted default inputs -> L909-911
        throwFrameMsg = true;
        await uiMin.processFrameTick(); // L586 outer catch
      } finally {
        uiMin.close();
      }

      // Correlation, same-barcode re-scan guard, session cache, and Hunt HUD upgrade
      const corrDec = scannerDecodersMod.createScanBatchQueue();
      const viaFnEntry = corrDec.enqueue({ code: '4988002526055' });
      corrDec.setLookupState(
        viaFnEntry.entry.key,
        'resolved',
        [{ artist: 'FictionJunction YUUKA', title: 'romanesque' }],
        null,
        (cand, sc) => (cand.title === 'romanesque' && sc === '4988002526055'
          ? { status: 'hunt', hunt: { id: 'cd-10', artist: 'FictionJunction YUUKA', title: 'romanesque', regCatNo: 'VICL-36363' } }
          : { status: 'unknown' })
      );
      assert.equal(corrDec.getEntry(viaFnEntry.entry.key).localStatus, 'hunt');

      const catNosEntry = corrDec.enqueue({ code: '4988009999990' });
      corrDec.setLookupState(
        catNosEntry.entry.key,
        'resolved',
        [{ catNos: ['ALT-900'] }],
        (probe) => (probe === 'ALT-900' ? { status: 'owned', owned: { id: 'o-alt', catNo: 'ALT-900' } } : { status: 'unknown' })
      );
      assert.equal(corrDec.getEntry(catNosEntry.entry.key).localStatus, 'owned');

      let onlineCalls = 0;
      const corrEls = new Map();
      ['scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
        'scannerConfirmDownloadBtn', 'scannerWipeBtn', 'scannerManualInput', 'scannerManualSubmitBtn',
        'scannerManualResult', 'scannerHudPrimaryCard', 'scannerHudOnlineStatus', 'scannerVideo', 'scannerCanvas',
        'scannerBatchTray', 'scannerBatchList', 'scannerBatchSummary', 'scannerCommitBatchBtn', 'scannerHudStatus'
      ].forEach((id) => corrEls.set(id, mkEl(id)));
      const corrBox = {
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
        navigator: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => corrEls.get(id) || null, addEventListener() {} },
        setInterval: () => 8,
        clearInterval: () => {}
      };
      corrBox.window = corrBox; corrBox.self = corrBox; corrBox.globalThis = corrBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), corrBox, { filename: UI_PATH });
      const uiCorr = corrBox.DiskCrate.scannerUI;
      let acquiredCd10 = false;
      try {
        await uiCorr.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: FlexWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: FlexWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (c) => {
            if (c === 'VICL-36363' || c === 'LEARNED-VIA-CD10') {
              return { status: 'hunt', hunt: { id: 'cd-10', artist: 'FictionJunction YUUKA', title: 'romanesque', regCatNo: 'VICL-36363', price: '¥300', filing: 'F' }, acquired: acquiredCd10 };
            }
            return { status: 'unknown', code: c };
          },
          lookupReleaseOnline: async () => {
            onlineCalls++;
            return [{ artist: 'FictionJunction YUUKA', title: 'romanesque', catNo: 'VICL-36363', catNos: ['VICL-36363'], barcode: '4988002526055', tracks: [] }];
          },
          onMarkHuntAcquired: () => { acquiredCd10 = true; }
        });
        assert.equal(uiCorr.handleDetectedCode('4988002526055', 'camera', { fromLiveCamera: true }), true);
        // Same-code live camera detection while resolved/loading must NOT re-query or wipe HUD
        assert.equal(uiCorr.handleDetectedCode('4988002526055', 'camera', { fromLiveCamera: true }), false);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(onlineCalls, 1);
        assert.ok(corrEls.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));
        assert.ok(corrEls.get('scannerHudPrimaryCard').innerHTML.includes('via VICL-36363'));
        assert.ok(corrEls.get('scannerHudOnlineStatus').innerHTML.includes('On Hunt List (VICL-36363)'));

        // Session cache serves manual re-lookup without another network call, then Mark Acquired clears button
        corrEls.get('scannerManualInput').value = '4988002526055';
        await corrEls.get('scannerManualSubmitBtn').trigger('click');
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(onlineCalls, 1);
        await corrEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-acquire' ? 'cd-10' : null) }) }
        });
        assert.equal(acquiredCd10, true);

        // Fallback via lookupCandidateLocally + wiping clears onlineLookupCache
        await uiCorr.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: FlexWorker,
          lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
          lookupCandidateLocally: () => ({ status: 'hunt', hunt: { id: 'h-cand', artist: 'X', title: 'Y', regCatNo: 'HC-1' }, matchedVia: 'Artist & Title' }),
          lookupReleaseOnline: async () => [{ artist: 'X', title: 'Y' }]
        });
        uiCorr.handleDetectedCode('4988002526055', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(corrEls.get('scannerHudPrimaryCard').innerHTML.includes('via Artist &amp; Title'));
        await corrEls.get('scannerWipeBtn').trigger('click');
      } finally {
        uiCorr.close();
      }

      // Shop-First UI: calm Loading, thumb fallback, light hints, Options toggle, Scan Next, Found & Add, + Collection, + Hunt
      const shopEls = new Map();
      [
        'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
        'scannerLivePill', 'scannerLightHint', 'scannerCodePill', 'scannerCamErrorRow', 'scannerCamError',
        'scannerReticle', 'scannerReticleLabel', 'scannerTorchBtn', 'scannerSwitchCamBtn', 'scannerSoundToggleBtn',
        'scannerBatchToggleBtn', 'scannerViewManagerBtn', 'closeScannerModalBtn', 'scannerManualInput',
        'scannerManualSubmitBtn', 'scannerManualResult', 'scannerHudPrimaryCard', 'scannerDetailsDrawer',
        'scannerDetailsSummary', 'scannerHudOnlineStatus', 'scannerBatchTray', 'scannerBatchSummary',
        'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerClearBatchBtn', 'scannerCommitBatchBtn',
        'scannerBatchShop', 'scannerBatchDate', 'scannerBatchCategory', 'scannerBatchList',
        'scannerVideo', 'scannerCanvas', 'scannerHudStatus', 'scannerFrameCounter', 'scannerConfirmDownloadBtn', 'scannerManagerPacksList'
      ].forEach((id) => shopEls.set(id, mkEl(id)));

      let timerCb = null;
      const shopBox = {
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        ArrayBuffer, Uint8Array, Uint8ClampedArray, Response, Promise, Date, Math, Number, Set, Map,
        navigator: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => shopEls.get(id) || null, addEventListener() {} },
        setTimeout: (fn) => { timerCb = fn; return { unref() {} }; },
        clearTimeout: () => { timerCb = null; },
        setInterval: () => 9,
        clearInterval: () => {}
      };
      shopBox.window = shopBox; shopBox.self = shopBox; shopBox.globalThis = shopBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), shopBox, { filename: UI_PATH });
      const uiShop = shopBox.DiskCrate.scannerUI;

      class HintWorker {
        constructor() { this.onmessage = null; }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready' } });
          else if (m.type === 'frame') this.onmessage({ data: { type: 'frame-result', framesProcessed: 1, luma: 15, hint: m.width === 64 ? 'ready' : 'low-light', matches: [] } });
        }
        emitHint(hint) {
          this.onmessage({ data: { type: 'frame-result', framesProcessed: 2, luma: 20, hint, matches: [] } });
        }
        terminate() {}
      }

      const huntSet = new Map();
      const ownedSet = new Map();
      let resolvePendingLookup;
      const workerRef = { current: null };
      class TrackedHintWorker extends HintWorker {
        constructor(url) { super(url); workerRef.current = this; }
      }

      try {
        await uiShop.open({
          appMode: 'collection',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          getLocalCoverUrl: (mode, id) => (mode === 'hunt' && id === 'h-1' ? 'https://covers.local/h1.jpg' : ''),
          lookupCodeLocally: (code) => {
            if (ownedSet.has(code)) return { status: 'owned', owned: ownedSet.get(code) };
            if (huntSet.has(code)) return { status: 'hunt', hunt: huntSet.get(code), acquired: false };
            if (code === 'HNT-1') return { status: 'hunt', hunt: { id: 'h-1', artist: 'A1', title: 'T1', regCatNo: 'HNT-1' }, acquired: false };
            return { status: 'unknown', code };
          },
          lookupReleaseOnline: (code) => {
            if (code === '4988002555555') {
              return new Promise((r) => { resolvePendingLookup = r; });
            }
            if (code === '4988002666666') {
              return Promise.resolve([{ artist: 'MB Art', title: 'MB Disc', catNo: 'MBC-1', barcode: '4988002666666', mbid: '11111111-1111-1111-1111-111111111111', tracks: [{ number: 1, title: 'Track 1' }] }]);
            }
            if (code === '4988002666667') {
              return Promise.resolve([{ artist: 'Hunt Cand Art', title: 'Hunt Cand Title', catNo: 'HC-2', barcode: '4988002666667', tracks: [] }]);
            }
            return Promise.resolve([]);
          },
          foundAndAddHuntItem: async (huntId) => {
            const rec = { id: 'owned-' + huntId, artist: 'A1', title: 'T1', catNo: 'HNT-1' };
            ownedSet.set('HNT-1', rec);
            return { ok: true, owned: rec };
          },
          quickAddReleaseFromScanner: async (cand, code) => {
            const rec = { id: 'owned-quick', artist: cand.artist, title: cand.title, catNo: cand.catNo };
            ownedSet.set(code, rec);
            return { ok: true, owned: rec };
          },
          addScannedItemToHunt: async (cand, code) => {
            const h = { id: 'hunt-new-' + code, artist: (cand && cand.artist) || 'Code', title: (cand && cand.title) || code, regCatNo: (cand && cand.catNo) || code };
            huntSet.set(code, h);
            return { ok: true, hunt: h };
          }
        });

        await shopEls.get('scannerConfirmDownloadBtn').trigger('click');

        // 1) Light hints + Options collapse toggle
        workerRef.current.emitHint('low-light');
        assert.equal(shopEls.get('scannerLightHint').textContent, 'Low light — try ⚡');
        workerRef.current.emitHint('glare');
        assert.equal(shopEls.get('scannerLightHint').textContent, 'Glare — tilt disc');
        workerRef.current.emitHint('ready');
        assert.equal(shopEls.get('scannerLightHint').classList.contains('hidden'), true);

        await shopEls.get('scannerBatchDefaultsToggleBtn').trigger('click');
        assert.equal(shopEls.get('scannerBatchDefaultsToggleBtn').textContent, 'Options ▴');
        assert.equal(shopEls.get('scannerBatchDefaultsRow').classList.contains('hidden'), false);

        // 2) Calm Looking up state + animated loading icon + reticle loading -> mbid cover fallback -> quick-add + Collection
        const scannerCssSrc = fs.readFileSync(path.join(__dirname, '..', 'css', 'scanner.css'), 'utf8');
        assert.match(scannerCssSrc, /#scannerVideo\s*\{[^}]*position:\s*absolute/s);
        assert.match(scannerCssSrc, /\.scanner-reticle\s*\{[^}]*position:\s*absolute/s);
        assert.match(scannerCssSrc, /@keyframes scannerSpin/);
        assert.match(scannerCssSrc, /@media \(prefers-reduced-motion:\s*reduce\)/);

        uiShop.handleDetectedCode('4988002555555', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('Looking up'));
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('scanner-thumb--loading'));
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('scanner-spin-disc'));
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('scanner-spinner-sm'));
        assert.equal(shopEls.get('scannerReticle').classList.contains('scanner-reticle--loading'), true);
        resolvePendingLookup([]);
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('Not Found'));
        if (timerCb) timerCb();
        assert.equal(shopEls.get('scannerReticle').classList.contains('scanner-reticle--new'), false);

        // Trigger image error fallback on #scannerManualResult
        const fakeImg = { tagName: 'IMG', parentNode: { innerHTML: '' } };
        await shopEls.get('scannerManualResult').trigger('error', { target: fakeImg });
        assert.equal(fakeImg.parentNode.innerHTML, '<span>💿</span>');

        // Resolve new release with mbid -> quick-add to Collection -> flips to Already Owned
        await uiShop.handleDetectedCode('4988002666666', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('https://coverartarchive.org/release/11111111-1111-1111-1111-111111111111/front-500'));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-quick-add' ? '0' : null) }) }
        });
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('Already Owned'));

        // Scan Next clears HUD & code pill
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-clear' ? '1' : null) }) }
        });
        assert.equal(shopEls.get('scannerManualResult').classList.contains('hidden'), true);
        assert.equal(shopEls.get('scannerCodePill').classList.contains('hidden'), true);

        // Unknown code -> + Hunt (data-scanner-add-hunt-code) -> updates HUD to On Hunt List
        await uiShop.handleDetectedCode('7777777777770', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt-code' ? '7777777777770' : null) }) }
        });
        assert.ok(huntSet.has('7777777777770'));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));

        // Candidate + Hunt (data-scanner-add-hunt)
        await uiShop.handleDetectedCode('4988002666667', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt' ? '0' : null) }) }
        });
        assert.ok(huntSet.has('4988002666667'));

        // Hunt Hit -> Found & Add (data-scanner-found-add) -> moves to Already Owned
        await uiShop.handleDetectedCode('HNT-1', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('https://covers.local/h1.jpg'));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'h-1' : null) }) }
        });
        assert.ok(ownedSet.has('HNT-1'));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('Already Owned'));

        // Non-IMG error target, non-matching click target, Options close toggle, candidate Found & Add (acquired Hunt + candIdx), and minimal candidate
        await shopEls.get('scannerManualResult').trigger('error', { target: { tagName: 'DIV' } });
        await shopEls.get('scannerManualResult').trigger('click', { target: { closest: () => null } });
        await shopEls.get('scannerBatchDefaultsToggleBtn').trigger('click');
        assert.equal(shopEls.get('scannerBatchDefaultsToggleBtn').textContent, 'Options ▾');

        // Acquired Hunt match via online candidate + data-cand-idx on Found & Add
        await uiShop.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: false, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: false }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (code) => {
            if (code === 'HNT-ACQ') return { status: 'hunt', hunt: { id: 'h-acq', artist: 'AcqArt', title: 'AcqTitle', regCatNo: 'HNT-ACQ' }, acquired: true };
            if (code === 'HNT-ACQ-BC' && huntSet.has('h-acq-added')) return { status: 'owned', owned: { id: 'o-acq', artist: 'AcqArt', title: 'AcqTitle', catNo: 'HNT-ACQ' } };
            return { status: 'unknown', code };
          },
          lookupReleaseOnline: async () => [{ artist: '', title: '', catNo: 'HNT-ACQ', tracks: [] }],
          foundAndAddHuntItem: async (huntId, cand) => {
            if (huntId === 'h-acq') huntSet.set('h-acq-added', { id: 'o-acq', catNo: cand ? cand.catNo : 'HNT-ACQ' });
            return { ok: true };
          }
        });
        assert.equal(shopEls.get('scannerLivePill').textContent, 'Offline');
        await uiShop.handleDetectedCode('HNT-ACQ', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerManualResult').innerHTML.includes('On Hunt List · Acquired ✓'));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'h-acq' : k === 'data-cand-idx' ? '0' : null) }) }
        });

        // Camera failure while offline (with cached packs so live worker + no-mediaDevices offline startCamera + offline frame run)
        await uiShop.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: false, mediaDevices: null },
          globalObj: { navigator: { onLine: false }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await shopEls.get('scannerConfirmDownloadBtn').trigger('click');
        workerRef.current.emitHint('ready');
        assert.equal(shopEls.get('scannerLivePill').textContent, 'Offline');
        await uiShop.handleDetectedCode('9999999999999', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('Offline'));

        await uiShop.open({
          appMode: 'collection',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (code) => ({ status: 'unknown', code }),
          lookupReleaseOnline: async () => [{
            artist: 'Cover Art',
            title: 'Cover Title',
            catNo: 'CV-1',
            coverUrl: 'https://itunes.example/cover600.jpg',
            editionLabel: 'Special',
            tracks: [{ number: 1, title: 'T1' }, { number: 2, title: 'T2' }, { number: 3, title: 'T3' }, { number: 4, title: 'T4' }]
          }]
        });
        await uiShop.handleDetectedCode('4988002444444', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('https://itunes.example/cover600.jpg'));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue-cand' ? '0' : null) }) }
        });
        await shopEls.get('scannerBatchToggleBtn').trigger('click');
        assert.equal(shopEls.get('scannerBatchToggleBtn').textContent, 'Batch: Off');

        // Sparse candidate missing artist/title/tracks/cover + empty code + null online candidates + BatchQueue === null (isolated DOM map!)
        const noDecShopEls = new Map();
        Array.from(shopEls.keys()).forEach((k) => noDecShopEls.set(k, mkEl(k)));
        const noDecShopBox = Object.assign({}, shopBox, {
          DiskCrate: { scannerManager: scannerManagerMod },
          document: { visibilityState: 'visible', body: { appendChild() {} }, createElement: (t) => mkEl(t), getElementById: (id) => noDecShopEls.get(id) || null, addEventListener() {} }
        });
        noDecShopBox.window = noDecShopBox; noDecShopBox.self = noDecShopBox; noDecShopBox.globalThis = noDecShopBox;
        vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), noDecShopBox, { filename: UI_PATH });
        const uiShopNoDec = noDecShopBox.DiskCrate.scannerUI;
        try {
          let foundNoIdxCalls = 0;
          await uiShopNoDec.open({
            appMode: 'hunt',
            cachesImpl: makeMockCacheStorage(),
            cryptoImpl: crypto.webcrypto,
            storage: makeMemoryStorage(),
            fetchImpl: fetchMf,
            WorkerCtor: TrackedHintWorker,
            navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
            globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
            lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
            lookupCandidateLocally: (c) => (c && c.artist === 'X'
              ? { status: 'hunt', hunt: { id: 'h-no-cat', artist: 'X', title: 'Y' } }
              : { status: 'unknown' }),
            lookupReleaseOnline: async (c) => (
              c === '4988002888111'
                ? [{ artist: 'X', title: 'Y' }]
                : c === '4988002888113'
                  ? null
                  : [{ catNo: 'ONLY-CAT' }]
            ),
            foundAndAddHuntItem: async () => { foundNoIdxCalls++; return { ok: true }; },
            addScannedItemToHunt: async () => ({ ok: true }),
            onMarkHuntAcquired: () => true
          });
          assert.equal(uiShopNoDec.handleDetectedCode('', 'manual', { fromLiveCamera: false }), false);
          await uiShopNoDec.handleDetectedCode('4988002888112', 'manual', { fromLiveCamera: false });
          await new Promise((r) => setTimeout(r, 15));
          assert.ok(noDecShopEls.get('scannerHudPrimaryCard').innerHTML.includes('Unknown Artist'));
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt' ? '0' : null) }) }
          });

          await uiShopNoDec.handleDetectedCode('4988002888111', 'manual', { fromLiveCamera: false });
          await new Promise((r) => setTimeout(r, 15));
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'h-no-cat' : null) }) }
          });
          assert.equal(foundNoIdxCalls, 1);

          // null response from lookupReleaseOnline -> sync Looking up (no batchQueue) -> Not Found -> clearHudResult (no scanCooldown) + refreshCurrentHud w/o lookupCodeLocally
          const pendingSync = uiShopNoDec.handleDetectedCode('4988002888113', 'manual', { fromLiveCamera: false });
          assert.ok(noDecShopEls.get('scannerHudPrimaryCard').innerHTML.includes('Looking up'));
          await pendingSync;
          await new Promise((r) => setTimeout(r, 15));
          assert.ok(noDecShopEls.get('scannerHudPrimaryCard').innerHTML.includes('Not Found'));
          assert.equal(noDecShopEls.get('scannerDetailsDrawer').classList.contains('hidden'), true);
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-acquire' ? 'h-no-cat' : null) }) }
          });
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-clear' ? '1' : null) }) }
          });
          assert.equal(noDecShopEls.get('scannerManualResult').classList.contains('hidden'), true);

          // Online lookup reject when batchQueue === null & refreshCurrentHud when lookupCodeLocally is omitted + commitScannedBatch returning ok:false
          await uiShopNoDec.open({
            appMode: 'collection',
            cachesImpl: makeMockCacheStorage(),
            cryptoImpl: crypto.webcrypto,
            storage: makeMemoryStorage(),
            fetchImpl: fetchMf,
            WorkerCtor: TrackedHintWorker,
            navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
            globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
            lookupReleaseOnline: async () => { throw new Error('lookup err'); },
            foundAndAddHuntItem: async () => ({ ok: true })
          });
          await uiShopNoDec.handleDetectedCode('4988002888114', 'manual', { fromLiveCamera: false });
          await new Promise((r) => setTimeout(r, 15));
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'h-x' : null) }) }
          });

          // Live camera with scanCooldown === null & batchQueue === null & missing #scannerManualInput
          noDecShopEls.delete('scannerManualInput');
          noDecShopEls.get('scannerManualResult').classList.add('hidden');
          assert.equal(uiShopNoDec.handleDetectedCode('4988002888115', '', { fromLiveCamera: true }), true);
          assert.equal(uiShopNoDec.handleDetectedCode('4988002888115', '', { fromLiveCamera: true }), false);
          await noDecShopEls.get('scannerManualSubmitBtn').trigger('click');
          noDecShopEls.set('scannerManualInput', mkEl('scannerManualInput'));
          const savedNoDecRes = noDecShopEls.get('scannerManualResult');
          noDecShopEls.delete('scannerManualResult');
          await noDecShopEls.get('scannerManualSubmitBtn').trigger('click');
          noDecShopEls.set('scannerManualResult', savedNoDecRes);

          // [null] candidate hits matchCandidateLocally(!cand) guard
          await uiShopNoDec.open({
            appMode: 'hunt',
            cachesImpl: makeMockCacheStorage(),
            cryptoImpl: crypto.webcrypto,
            storage: makeMemoryStorage(),
            fetchImpl: fetchMf,
            WorkerCtor: TrackedHintWorker,
            navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
            globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
            lookupReleaseOnline: async () => [null]
          });
          await uiShopNoDec.handleDetectedCode('4988002888117', 'manual', { fromLiveCamera: false });
          await new Promise((r) => setTimeout(r, 15));
          // Worker error without .error/.message + missing optional callbacks on click
          workerRef.current.onmessage({ data: { type: 'error' } });
          workerRef.current.onerror({});
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add' ? '4988002888117' : null) }) }
          });
          await noDecShopEls.get('scannerManualResult').trigger('click', {
            target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-jump' ? 'hunt' : k === 'data-target-id' ? 'x' : null) }) }
          });
        } finally {
          uiShopNoDec.close();
        }

        // Batch commit returning ok:false + worker error without message
        await uiShop.open({
          appMode: 'collection',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          commitScannedBatch: async () => ({ ok: false })
        });
        uiShop.handleDetectedCode('4988002888116', 'camera', { fromLiveCamera: true });
        await new Promise((r) => setTimeout(r, 15));
        await shopEls.get('scannerBatchList').trigger('click', { target: null });
        await shopEls.get('scannerManagerPacksList').trigger('click', { target: { closest: () => null } });
        const bShop = shopEls.get('scannerBatchShop');
        const bDate = shopEls.get('scannerBatchDate');
        const bCat = shopEls.get('scannerBatchCategory');
        shopEls.delete('scannerBatchShop');
        shopEls.delete('scannerBatchDate');
        shopEls.delete('scannerBatchCategory');
        await shopEls.get('scannerCommitBatchBtn').trigger('click');
        await shopEls.get('scannerBatchList').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-batch-remove' ? '4988002888116' : null) }) }
        });
        await shopEls.get('scannerCommitBatchBtn').trigger('click');
        shopEls.set('scannerBatchShop', bShop);
        shopEls.set('scannerBatchDate', bDate);
        shopEls.set('scannerBatchCategory', bCat);
        workerRef.current.onmessage({ data: { type: 'error' } });
        workerRef.current.onerror({});

        // Owned cover hydration: owned.mbid -> CAA 404 fallback -> resolveLocalCover w/ querySelector & w/o querySelector -> stale/error paths
        const thumbStub = { className: '', innerHTML: '' };
        shopEls.get('scannerHudPrimaryCard').querySelector = (sel) => (sel === '[data-scanner-thumb]' ? thumbStub : null);
        let hydrateResolve = null;
        await uiShop.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (code) => {
            if (code === '4988002111001') {
              return { status: 'owned', owned: { id: 'own-mbid', artist: 'MbArt', title: 'MbTit', catNo: 'MB-1', mbid: '99999999-9999-4999-8999-999999999999' } };
            }
            if (code === '4988002111002') {
              return { status: 'owned', owned: { id: 'own-nom', artist: 'NoMArt', title: 'NoMTit', catNo: 'NM-1' } };
            }
            if (code === '4988002111003') {
              return { status: 'owned', owned: { id: 'own-rej', artist: 'RejArt', title: 'RejTit', catNo: 'RJ-1' } };
            }
            return { status: 'unknown', code };
          },
          resolveLocalCover: async (mode, id) => {
            if (id === 'own-rej') throw new Error('cover net err');
            if (id === 'own-nom') return new Promise((r) => { hydrateResolve = r; });
            return 'https://covers.example/resolved-owned.jpg';
          }
        });
        await uiShop.handleDetectedCode('4988002111001', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('99999999-9999-4999-8999-999999999999'));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('data-cover-fallback-id="own-mbid"'));
        const caaParent = { className: '', innerHTML: '' };
        await shopEls.get('scannerManualResult').trigger('error', {
          target: {
            tagName: 'IMG',
            getAttribute: (k) => (k === 'data-cover-fallback-mode' ? 'owned' : k === 'data-cover-fallback-id' ? 'own-mbid' : null),
            parentNode: caaParent
          }
        });
        assert.ok(caaParent.innerHTML.includes('scanner-spin-disc'));
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(thumbStub.innerHTML.includes('https://covers.example/resolved-owned.jpg'));

        // Missing mbid shows pending spinner, hydrates via fallback (without querySelector), and ignores stale lookups
        delete shopEls.get('scannerHudPrimaryCard').querySelector;
        shopEls.get('scannerManualResult').querySelector = () => null;
        uiShop.handleDetectedCode('4988002111002', 'manual', { fromLiveCamera: false });
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('scanner-thumb--loading'));
        await new Promise((r) => setTimeout(r, 10));
        hydrateResolve('https://covers.example/no-qs.jpg');
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('https://covers.example/no-qs.jpg'));

        // Rejected resolveLocalCover falls back to static CD icon; stale token doesn't overwrite newer scan
        await uiShop.handleDetectedCode('4988002111003', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        assert.ok(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('💿'));

        shopEls.get('scannerManualResult').querySelector = () => thumbStub;
        let staleCb = null;
        await uiShop.open({
          appMode: 'hunt',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: fetchMf,
          WorkerCtor: TrackedHintWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: TrackedHintWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: () => ({ status: 'unknown', code: '' }),
          lookupCandidateLocally: () => ({ status: 'owned', owned: { id: 'own-onl', artist: 'OnlArt', title: 'OnlTit', catNo: 'OL-1' } }),
          lookupReleaseOnline: async () => [{ artist: 'OnlArt', title: 'OnlTit', catNo: 'OL-1' }],
          resolveLocalCover: () => new Promise((r) => { staleCb = r; })
        });
        uiShop.handleDetectedCode('4988002111004', 'manual', { fromLiveCamera: false });
        await new Promise((r) => setTimeout(r, 15));
        await shopEls.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-clear' ? '1' : null) }) }
        });
        staleCb('https://covers.example/stale.jpg');
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(shopEls.get('scannerHudPrimaryCard').innerHTML.includes('stale.jpg'), false);
      } finally {
        uiShop.close();
      }
    } finally {
      uiDec.close();
    }
  });
});

describe('Stage 3b Tier 2 Spine Catalog OCR (Decoders, DependsOn, Asset Builder, ONNX Worker & Viewfinder UI)', () => {
  it('extracts all 4 spine catalog formats, stitches 2-line & spaced tokens, repairs confusables, filters boilerplate, and reaches consensus', () => {
    // 1) normalizeScannedCode disambiguates Western numeric catalog codes vs barcodes and supports forceCodeType
    assert.deepEqual(scannerDecodersMod.normalizeScannedCode('07599-24200-2').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('479 456-2').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4547366611397', { forceCodeType: 'catno' }).codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4547366611397').codeType, 'barcode');

    // 2) extractSpineCatalogCandidates across Japanese, 2-line stacked, spaced Western, hyphenated Western, indie, & confusable OCR
    assert.deepEqual(scannerDecodersMod.extractSpineCatalogCandidates(null), []);
    assert.deepEqual(scannerDecodersMod.extractSpineCatalogCandidates([null, { text: 'COMPACT DISC ¥3,300' }, { text: '2026.11.29' }, { text: '2024' }]), []);

    const jpSingle = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'JASRAC', score: 0.99, box: { x: 4, y: 4, w: 60, h: 16 } },
      { text: 'LACM-24156', score: 0.94, box: { x: 100, y: 10, w: 120, h: 24 } },
      { text: 'AKCY-58074/B', score: 0.89, box: { x: 240, y: 10, w: 140, h: 24 } }
    ]);
    assert.equal(jpSingle[0].code, 'LACM-24156');
    assert.equal(jpSingle[0].tier, 'jp');
    assert.ok(jpSingle.some((c) => c.code === 'AKCY-58074/B'));

    const twoLine = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: '5RCL', score: 0.91, box: { x: 40, y: 10, w: 80, h: 24 } },
      { text: '13050', score: 0.93, box: { x: 42, y: 40, w: 82, h: 24 } }
    ]);
    assert.equal(twoLine[0].code, 'SRCL-13050');
    assert.equal(twoLine[0].stitched, 'vertical');

    const twoLineTilde = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'CPCA', score: 0.88, box: { x: 10, y: 10, w: 60, h: 20 } },
      { text: '1O43～4', score: 0.9, box: { x: 12, y: 34, w: 72, h: 20 } }
    ]);
    assert.equal(twoLineTilde[0].code, 'CPCA-1043~4');

    const confusableJp = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'LACM-24I56', score: 0.86 }
    ]);
    assert.equal(confusableJp[0].code, 'LACM-24156');

    const spacedWest = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'CDP', score: 0.9, box: { x: 10, y: 20, w: 40, h: 20 } },
      { text: '7', score: 0.92, box: { x: 60, y: 20, w: 15, h: 20 } },
      { text: '46447', score: 0.94, box: { x: 85, y: 20, w: 55, h: 20 } },
      { text: '2', score: 0.91, box: { x: 150, y: 20, w: 14, h: 20 } }
    ]);
    assert.equal(spacedWest[0].code, 'CDP 7 46447 2');
    assert.equal(spacedWest[0].tier, 'western');

    const numWest = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: '07599-24200-2', score: 0.89 },
      { text: '4547-366611397', score: 0.95 } // valid GS1 barcode with non-catalog hyphenation skipped
    ]);
    assert.equal(numWest.length, 1);
    assert.equal(numWest[0].code, '07599-24200-2');

    const doujin = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'M3-2024', score: 0.85 },
      { text: 'STCD0012', score: 0.84 },
      { text: 'MADE-99', score: 0.99 } // boilerplate MADE skipped
    ]);
    assert.ok(doujin.some((c) => c.code === 'M3-2024' && c.tier === 'indie'));
    assert.ok(doujin.some((c) => c.code === 'STCD0012' && c.tier === 'indie'));
    assert.equal(doujin.some((c) => c.code === 'MADE-99'), false);

    // 3) createSpineConsensusBuffer: empty frames, 1-frame instant local hit, 2-frame consensus, window expiry, maxHistory & clear
    const cons = scannerDecodersMod.createSpineConsensusBuffer({ windowMs: 1500, minFrames: 2, minScore: 0.72, maxHistory: 3 });
    assert.deepEqual(cons.pushFrame([], 100), { confirmed: null, tentative: null });

    const f1 = cons.pushFrame([{ code: 'LACM-24156', tier: 'jp', score: 0.85 }], 1000, () => ({ status: 'unknown' }));
    assert.equal(f1.confirmed, null);
    assert.deepEqual(f1.tentative, { code: 'LACM-24156', score: 0.85, hits: 1 });

    // Local fast-path hits immediately in 1 frame
    const localHit = cons.pushFrame(
      [{ code: 'CPCA-1043~4', tier: 'jp', score: 0.65 }],
      1100,
      (code) => (code === 'CPCA-1043~4' ? { status: 'hunt', hunt: { id: 'cd-02' } } : { status: 'unknown' })
    );
    assert.equal(localHit.confirmed.code, 'CPCA-1043~4');
    assert.equal(localHit.confirmed.reason, 'local-match');

    // Fill maxHistory and verify window expiry + 2-frame unknown consensus
    cons.pushFrame([{ code: 'AAA-111', tier: 'jp', score: 0.8 }], 100);
    cons.pushFrame([{ code: 'BBB-222', tier: 'jp', score: 0.8 }], 200);
    cons.pushFrame([{ code: 'CCC-333', tier: 'jp', score: 0.8 }], 300);
    cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.8 }], 400);
    assert.equal(cons.getHistorySize(), 3);
    const expired = cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.9 }], 3000);
    assert.equal(expired.confirmed, null);
    assert.equal(expired.tentative.hits, 1);
    const secondHit = cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.9 }], 3300);
    assert.equal(secondHit.confirmed.code, 'DDD-444');
    assert.equal(secondHit.confirmed.reason, 'consensus');
    cons.clear();
    assert.equal(cons.getHistorySize(), 0);
  });

  it('validates & resolves manifest dependsOn packs, extracts onnx-runtime + catno-ocr packs, and runs CLI flags', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractOnnxRuntimePack,
      extractCatnoOcrPack,
      sha256HexSync,
      runCli
    } = await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');
    const shellWasm = buildEngineShellWasmBytes();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-ocr-pack-'));
    try {
      // Fake ORT tarball + fake PP-OCR dir
      const ortPkg = path.join(tmpDir, 'ortpkg', 'package', 'dist');
      fs.mkdirSync(ortPkg, { recursive: true });
      const ortJsBuf = Buffer.from('self.ort={env:{wasm:{}},Tensor:function(){},InferenceSession:{create:async()=>({})}};', 'utf8');
      fs.writeFileSync(path.join(ortPkg, 'ort.wasm.min.js'), ortJsBuf);
      fs.writeFileSync(path.join(ortPkg, 'ort-wasm-simd.wasm'), shellWasm);
      const ortTgzPath = path.join(tmpDir, 'ort.tgz');
      cp.execFileSync('tar', ['-czf', ortTgzPath, '-C', path.join(tmpDir, 'ortpkg'), 'package']);
      const ortTgzSha = sha256HexSync(fs.readFileSync(ortTgzPath));

      const ocrDir = path.join(tmpDir, 'ocrfiles');
      fs.mkdirSync(ocrDir, { recursive: true });
      const detBuf = Buffer.from('det-onnx');
      const recBuf = Buffer.from('rec-onnx');
      const dictBuf = Buffer.from('0\nA\n-\n \n', 'utf8');
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), detBuf);
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), recBuf);
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), dictBuf);

      const ortPack = await extractOnnxRuntimePack({ tarballPath: ortTgzPath, expectedTarballSha256: ortTgzSha, verifyFileDigests: false });
      const ocrPack = await extractCatnoOcrPack({ ocrDir, verifyFileDigests: false });
      assert.equal(ortPack.files.length, 2);
      assert.equal(ocrPack.files.length, 3);

      // Digest mismatch & network/missing-fetch rejection in extractCatnoOcrPack + partial manifest
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: null }),
        /No fetch implementation/i
      );
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: async () => ({ ok: false, status: 502 }) }),
        /HTTP?.*502|Failed to fetch/i
      );
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: async () => new Response(Buffer.from('tampered'), { status: 200 }) }),
        /SHA-256 mismatch/i
      );
      const mfOrtOnly = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack });
      assert.equal(mfOrtOnly.packs.some((p) => p.id === 'onnx-runtime'), true);
      assert.equal(mfOrtOnly.packs.find((p) => p.id === 'catno-ocr').available, false);

      const mfV3 = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack, catnoOcrPack: ocrPack });
      assert.equal(mfV3.releaseTag, 'scanner-assets-v3');
      assert.deepEqual(scannerManagerMod.validateManifest(mfV3), { valid: true, errors: [] });

      // CLI with --include-catno-ocr --ort-tgz --ocr-dir
      const cliOut = path.join(tmpDir, 'cliout');
      await runCli(
        ['--out', cliOut, '--include-catno-ocr', '--ort-tgz', ortTgzPath, '--ocr-dir', ocrDir],
        { expectedOrtTarballSha256: ortTgzSha, verifyFileDigests: false }
      );
      assert.equal(fs.existsSync(path.join(cliOut, 'onnx-runtime', 'ort.wasm.min.js')), true);
      assert.equal(fs.existsSync(path.join(cliOut, 'catno-ocr', 'en_dict.txt')), true);

      // validateManifest dependsOn error paths
      const badDeps = [
        Object.assign({}, mfV3, { packs: [mfV3.packs[0], Object.assign({}, mfV3.packs[2], { dependsOn: 'bad' })] }),
        Object.assign({}, mfV3, { packs: [mfV3.packs[0], Object.assign({}, mfV3.packs[2], { dependsOn: ['BAD ID', mfV3.packs[2].id, 'missing-dep'] })] })
      ];
      badDeps.forEach((bm) => assert.equal(scannerManagerMod.validateManifest(bm).valid, false));

      // Manager dependency-aware getPackStatus & downloadPack
      const fileUrlMap = new Map([
        ['https://cdn.example/scanner-assets/v1/manifest.json', Buffer.from(JSON.stringify(mfV3))],
        ['https://cdn.example/scanner-assets/v1/engine-shell.wasm', Buffer.from(shellWasm)]
      ]);
      ortPack.files.concat(ocrPack.files).forEach((f) => fileUrlMap.set('https://cdn.example/scanner-assets/v1/' + f.path, f.data));

      const cacheStore = makeMockCacheStorage();
      let ortFetches = 0;
      const mgr = scannerManagerMod.createScannerManager({
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: cacheStore,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          if (String(u).includes('onnx-runtime/')) ortFetches++;
          const b = fileUrlMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('no', { status: 404 });
        }
      });

      const stBefore = await mgr.getPackStatus(mfV3, { nativeEan13: true });
      const ocrBefore = stBefore.packs.find((p) => p.id === 'catno-ocr');
      assert.equal(ocrBefore.dependenciesInstalled, false);
      assert.equal(ocrBefore.effectiveBytes, ocrBefore.totalBytes + stBefore.packs.find((p) => p.id === 'onnx-runtime').totalBytes);

      const dlBoth = await mgr.downloadPack('catno-ocr', mfV3);
      assert.equal(dlBoth.ok, true);
      assert.equal(ortFetches, 2);

      // Re-downloading catno-ocr after deleting only catno-ocr skips already-cached onnx-runtime!
      await mgr.deletePack('catno-ocr', mfV3);
      const stMid = await mgr.getPackStatus(mfV3, { nativeEan13: true });
      const ocrMid = stMid.packs.find((p) => p.id === 'catno-ocr');
      assert.equal(ocrMid.dependenciesInstalled, true);
      assert.equal(ocrMid.effectiveBytes, ocrMid.totalBytes);
      const dlOnlyOcr = await mgr.downloadPack('catno-ocr', mfV3);
      assert.equal(dlOnlyOcr.ok, true);
      assert.equal(ortFetches, 2);

      // Unavailable dependency error guard
      const mfUnavailDep = Object.assign({}, mfV3, {
        packs: [
          mfV3.packs.find((p) => p.id === 'onnx-runtime'),
          Object.assign({}, mfV3.packs.find((p) => p.id === 'catno-ocr'), { dependsOn: ['cover-embed'] }),
          mfV3.packs.find((p) => p.id === 'cover-embed')
        ]
      });
      mfUnavailDep.packs[0] = Object.assign({}, mfUnavailDep.packs[0], { available: false });
      const failDepDl = await mgr.downloadPack('catno-ocr', mfUnavailDep);
      assert.equal(failDepDl.ok, false);
      assert.ok(failDepDl.error.includes('dependency'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises scanner-worker.js OCR preprocessing, DBNet BFS, CTC decoding, init-ocr, tensor disposal, and shutdown cleanup', async () => {
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();

    // 1) Pure helpers
    const charset = scannerWorkerMod.parseOcrDictText('0\n1\nL\nA\nC\nM\n-\n \n');
    assert.equal(charset[0], '');
    assert.equal(charset[charset.length - 2], ' ');

    const blankImg = new Uint8ClampedArray(120 * 40 * 4).fill(255);
    const prepDet = scannerWorkerMod.preprocessDetStrip(blankImg, 120, 40, 480);
    assert.deepEqual(prepDet.dims, [1, 3, 32, 128]);

    // DBNet BFS: one strong valid box (12x8 in 64x32 map) + one weak low-score box + empty check
    assert.deepEqual(scannerWorkerMod.extractDetBoxes(null, 32, 32, 1, 1, 32, 32), []);
    const probMap = new Float32Array(64 * 32);
    for (let y = 8; y < 16; y++) {
      for (let x = 10; x < 34; x++) probMap[y * 64 + x] = 0.85;
    }
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) probMap[y * 64 + x] = 0.35; // mean < boxThresh 0.5 -> rejected
    }
    const boxes = scannerWorkerMod.extractDetBoxes(probMap, 64, 32, 2, 2, 128, 64, { maxBoxes: 4 });
    assert.equal(boxes.length, 1);
    assert.ok(boxes[0].w > 20 && boxes[0].h > 10);

    const recCrop = scannerWorkerMod.preprocessRecCrop(blankImg, 120, 40, { x: 4, y: 4, w: 40, h: 16 }, 48, 320);
    assert.equal(recCrop.dims[2], 48);

    // CTC decode collapsing repeated indices & skipping blank 0
    assert.deepEqual(scannerWorkerMod.decodeCtcLogits(null, 0, 5, charset), { text: '', score: 0 });
    const numCls = 9;
    const logits = new Float32Array(4 * numCls);
    logits[0 * numCls + 3] = 0.95; // L
    logits[1 * numCls + 3] = 0.92; // L repeated -> collapsed
    logits[2 * numCls + 0] = 0.99; // blank
    logits[3 * numCls + 4] = 0.85; // A
    const decoded = scannerWorkerMod.decodeCtcLogits(logits, 4, numCls, ['', '0', '1', 'L', 'A', 'C', 'M', '-', ' ']);
    assert.equal(decoded.text, 'LA');

    // 2) Worker lifecycle: uninit init-ocr, missing bytes, bad ORT exports, frame spine inference with dispose verification, thrown run() still disposes, shutdown releases sessions
    let disposedCount = 0;
    let releasedCount = 0;
    let revokedCount = 0;
    let throwOnRec = false;

    const core = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => ({
        ort: {
          Tensor: class FakeTensor {
            constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
            dispose() { disposedCount++; }
          },
          InferenceSession: {
            create: async (bytes) => {
              const isDet = bytes[0] === 1;
              return {
                inputNames: ['x'],
                outputNames: [isDet ? 'sigmoid_0.tmp_0' : 'softmax_2.tmp_0'],
                async run() {
                  if (isDet) {
                    const map = new Float32Array(64 * 32);
                    for (let y = 8; y < 18; y++) for (let x = 8; x < 48; x++) map[y * 64 + x] = 0.9;
                    return { 'sigmoid_0.tmp_0': { data: map, dims: [1, 1, 32, 64], dispose() { disposedCount++; } } };
                  }
                  if (throwOnRec) throw new Error('rec boom');
                  const recData = new Float32Array(3 * numCls);
                  recData[0 * numCls + 3] = 0.95; // L
                  recData[1 * numCls + 4] = 0.93; // A
                  recData[2 * numCls + 7] = 0.91; // -
                  return { 'softmax_2.tmp_0': { data: recData, dims: [1, 3, numCls], dispose() { disposedCount++; } } };
                },
                async release() { releasedCount++; }
              };
            }
          }
        },
        revoke() { revokedCount++; }
      })
    });

    assert.equal((await core.handleMessage({ type: 'init-ocr' })).type, 'error');
    assert.equal((await core.handleMessage({ type: 'init', wasmBytes: shellWasm })).type, 'ready');
    assert.equal((await core.handleMessage({ type: 'init-ocr' })).type, 'error');

    const ocrInitRes = await core.handleMessage({
      type: 'init-ocr',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: shellWasm,
      detModelBytes: new Uint8Array([1]),
      recModelBytes: new Uint8Array([2]),
      dictText: '0\n1\nL\nA\nC\nM\n-\n'
    });
    assert.equal(ocrInitRes.type, 'ocr-ready');
    assert.equal(core.isOcrReady(), true);
    assert.equal(core.getOcrEngine(), 'ppocr-v4-onnx');

    const spineFrame = await core.handleMessage({
      type: 'frame',
      mode: 'spine',
      width: 64,
      height: 32,
      pixels: new Uint8ClampedArray(64 * 32 * 4).fill(240),
      sampleLuma: 140
    });
    assert.equal(spineFrame.mode, 'spine');
    assert.equal(spineFrame.ocrBoxes[0].text, 'LA-');
    assert.ok(spineFrame.ocrDebug && spineFrame.ocrDebug.rawBoxCount === 1 && spineFrame.ocrDebug.recBoxCount === 1);
    assert.ok(spineFrame.ocrDebug.detMaxProb >= 0);
    assert.equal(disposedCount, 4); // det in+out, rec in+out

    // Error during recSession.run still disposes input tensor
    throwOnRec = true;
    await assert.rejects(
      () => core.handleMessage({ type: 'frame', mode: 'spine', width: 64, height: 32, pixels: new Uint8ClampedArray(64 * 32 * 4).fill(240) }),
      /rec boom/
    );
    assert.equal(disposedCount, 7);

    // Bad ORT export + default loadOrtFromBytes guard
    const badOrtCore = scannerWorkerMod.createScannerWorkerCore({ loadOrtFromBytes: async () => ({}) });
    await badOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    assert.equal((await badOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    })).type, 'error');
    const defOrtCore = scannerWorkerMod.createScannerWorkerCore();
    await defOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    assert.equal((await defOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    })).type, 'error');

    await core.handleMessage({ type: 'shutdown' });
    assert.equal(releasedCount, 2);
    assert.equal(revokedCount, 1);
    assert.equal(core.isOcrReady(), false);
  });

  it('drives scanner-ui.js Barcode/Spine mode toggle, 1-tap opt-in, vertical flip, 2-frame consensus -> Spotlight without Batch enqueue', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest, extractOnnxRuntimePack, extractCatnoOcrPack, sha256HexSync } =
      await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');
    const shellWasm = buildEngineShellWasmBytes();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-spine-ui-'));
    try {
      const ortPkg = path.join(tmpDir, 'ortpkg', 'package', 'dist');
      fs.mkdirSync(ortPkg, { recursive: true });
      const ortJs = Buffer.from('self.ort={};', 'utf8');
      fs.writeFileSync(path.join(ortPkg, 'ort.wasm.min.js'), ortJs);
      fs.writeFileSync(path.join(ortPkg, 'ort-wasm-simd.wasm'), shellWasm);
      const ortTgz = path.join(tmpDir, 'ort.tgz');
      cp.execFileSync('tar', ['-czf', ortTgz, '-C', path.join(tmpDir, 'ortpkg'), 'package']);

      const ocrDir = path.join(tmpDir, 'ocr');
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), Buffer.from('det'));
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), Buffer.from('rec'));
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), Buffer.from('A\nB\n', 'utf8'));

      const ortPack = await extractOnnxRuntimePack({ tarballPath: ortTgz, expectedTarballSha256: sha256HexSync(fs.readFileSync(ortTgz)), verifyFileDigests: false });
      const ocrPack = await extractCatnoOcrPack({ ocrDir, verifyFileDigests: false });
      const mfV3 = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack, catnoOcrPack: ocrPack });

      const assetMap = new Map([
        ['https://cdn.example/scanner-assets/v1/manifest.json', Buffer.from(JSON.stringify(mfV3))],
        ['https://cdn.example/scanner-assets/v1/engine-shell.wasm', Buffer.from(shellWasm)]
      ]);
      ortPack.files.concat(ocrPack.files).forEach((f) => assetMap.set('https://cdn.example/scanner-assets/v1/' + f.path, f.data));

      function makeEl(id) {
        const classes = new Set();
        const attrs = {};
        const listeners = new Map();
        const el = {
          id, tagName: 'DIV', value: '', textContent: '', innerHTML: '', disabled: false,
          width: 0, height: 0, readyState: 2, videoWidth: 1280, videoHeight: 720,
          style: {},
          classList: {
            add: (...c) => c.forEach((k) => classes.add(k)),
            remove: (...c) => c.forEach((k) => classes.delete(k)),
            toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
            contains: (c) => classes.has(c)
          },
          setAttribute: (k, v) => { attrs[k] = String(v); },
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          addEventListener: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
          },
          async trigger(ev, evObj) {
            for (const fn of (listeners.get(ev) || [])) await fn(evObj || { target: el });
          },
          querySelector: () => null,
          getContext: () => ({
            save() {}, translate() {}, rotate() {}, restore() {}, drawImage() {},
            getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) })
          })
        };
        return el;
      }

      const domMap = new Map();
      [
        'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
        'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerCancelGateBtn',
        'closeScannerModalBtn', 'scannerOpenManagerBtn', 'scannerViewManagerBtn', 'scannerBackToScanBtn',
        'scannerVideo', 'scannerCanvas', 'scannerReticle', 'scannerReticleLabel', 'scannerLightHint',
        'scannerCodePill', 'scannerLivePill', 'scannerHudStatus', 'scannerFrameCounter', 'scannerManualResult',
        'scannerManualInput', 'scannerManualSubmitBtn', 'scannerManagerPacksList', 'scannerPreDownloadAllBtn',
        'scannerWipeBtn', 'scannerCacheFootprint', 'scannerCapsText', 'scannerBatchToggleBtn',
        'scannerSoundToggleBtn', 'scannerGuideToggleBtn', 'scannerBatchTray', 'scannerBatchList',
        'scannerBatchSummary', 'scannerBatchCommitBtn', 'scannerCommitBatchBtn', 'scannerClearBatchBtn',
        'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerTorchBtn', 'scannerSwitchCamBtn',
        'scannerStartCamBtn', 'scannerCamError', 'scannerCamErrorRow',
        'scannerModeBarcodeBtn', 'scannerModeSpineBtn', 'scannerSpineOrientBtn',
        'scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', 'scannerCancelSpineOcrBtn',
        'scannerSpineLiveBar', 'scannerSpineLiveText', 'scannerDebugToggleBtn', 'scannerDebugPanel',
        'scannerDebugCanvas', 'scannerDebugText',
        'scannerViewfinderWrap', 'scannerZoomBtn', 'scannerZoomBar', 'scannerZoomOutBtn',
        'scannerZoomSlider', 'scannerZoomInBtn', 'scannerZoomValue'
      ].forEach((id) => domMap.set(id, makeEl(id)));

      const dbgDrawCalls = [];
      domMap.get('scannerDebugCanvas').getContext = () => ({
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (_id, x, y) => { dbgDrawCalls.push({ op: 'putImageData', x, y }); },
        strokeRect: (x, y, w, h) => { dbgDrawCalls.push({ op: 'strokeRect', x, y, w, h }); },
        fillRect: (x, y, w, h) => { dbgDrawCalls.push({ op: 'fillRect', x, y, w, h }); },
        fillText: (t, x, y) => { dbgDrawCalls.push({ op: 'fillText', t, x, y }); }
      });

      const rotations = [];
      domMap.get('scannerCanvas').getContext = () => ({
        save() {}, translate() {},
        rotate(rad) { rotations.push(rad); },
        restore() {}, drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) })
      });

      const uiBox = {
        console, URL, URLSearchParams, TextDecoder, Uint8Array, Uint8ClampedArray, ArrayBuffer, Response, Promise, Map, Set, Math, Date,
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        document: {
          visibilityState: 'visible',
          body: { appendChild() {} },
          createElement: (t) => makeEl(t),
          getElementById: (id) => domMap.get(id) || null,
          addEventListener() {}
        }
      };
      uiBox.window = uiBox; uiBox.self = uiBox; uiBox.globalThis = uiBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), uiBox, { filename: UI_PATH });
      const ui = uiBox.DiskCrate.scannerUI;

      let nextOcrBoxes = [];
      let nextOcrDebug = { detW: 320, detH: 96, detMaxProb: 0.77, rawBoxCount: 2, recBoxCount: 2, ms: 42 };
      const seenWorkers = [];
      class SpineMockWorker {
        constructor() { this.onmessage = null; seenWorkers.push(this); }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') this.onmessage({ data: { type: 'ocr-ready', provider: 'wasm', ocrEngine: 'ppocr-v4-onnx' } });
          else if (m.type === 'frame') {
            this.onmessage({
              data: {
                type: 'frame-result',
                mode: m.mode || 'barcode',
                framesProcessed: 1,
                luma: nextOcrDebug ? 150 : 0,
                hint: 'ready',
                matches: [],
                ocrBoxes: nextOcrBoxes,
                ocrDebug: nextOcrDebug
              }
            });
          }
        }
        terminate() {}
      }

      let onlineCalls = [];
      try {
        await ui.open({
          appMode: 'collection', // Batch Mode starts ON!
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: {
            onLine: true,
            mediaDevices: {
              async getUserMedia() {
                const track = {
                  getCapabilities: () => ({ torch: true, focusMode: ['continuous'] }),
                  applyConstraints: async () => { throw new Error('focus unsupported'); }
                };
                return { getTracks: () => [track], getVideoTracks: () => [track] };
              }
            }
          },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (code) => ({ status: 'unknown', code }),
          lookupReleaseOnline: async (code, opts) => {
            onlineCalls.push({ code, opts });
            return [{ artist: 'Act', title: 'West Disc', catNo: code, editionLabel: 'Album', tracks: [] }];
          }
        });

        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        // Switching to Spine prompts 1-tap opt-in when catno-ocr isn't cached yet
        await domMap.get('scannerModeSpineBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerSpineOrientBtn').classList.contains('hidden'), false);
        // Cancel back to Barcode hides overlay & orient button
        await domMap.get('scannerCancelSpineOcrBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), true);
        assert.equal(domMap.get('scannerSpineOrientBtn').classList.contains('hidden'), true);

        // Switch to Spine -> defaults to Auto (⟳) -> Download Spine OCR -> cycles 0° -> 90° -> -90° & reads SRCL-13050 directly in Auto mode!
        await domMap.get('scannerModeSpineBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineLiveBar').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '⟳');
        assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--spine-auto'), true);
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Align Catalog #');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), true);

        await domMap.get('scannerDebugToggleBtn').trigger('click');
        assert.equal(domMap.get('scannerDebugPanel').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerDebugToggleBtn').textContent, 'Debug ▴');

        const vidEl = domMap.get('scannerVideo');
        vidEl.videoWidth = 720;
        vidEl.videoHeight = 1280;
        vidEl.clientWidth = 360;
        vidEl.clientHeight = 200;
        // Auto mode steps 0° -> +90° -> -90° on single empty frames
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:0°'));
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:90°'));
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:-90°'));

        // Cycle orient: Auto (⟳) -> Horizontal (↔) -> Vertical (↕)
        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '↔');
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Horizontal Text (0°)');
        await ui.processFrameTick(); // Horizontal 0° 0-box frame stays 0°
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('0°'));

        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '↕');
        assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--spine-v'), true);
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Vertical Text (±90°)');
        rotations.length = 0;
        nextOcrBoxes = [{ text: 'STEREO', score: 0.9, box: { x: 10, y: 10, w: 60, h: 20 } }];
        await ui.processFrameTick();
        nextOcrDebug = null;
        await ui.processFrameTick();
        nextOcrDebug = { detW: 320, detH: 96, detMaxProb: 0.77, rawBoxCount: 2, recBoxCount: 2, ms: 42 };
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(rotations.some((r) => r < 0) && rotations.some((r) => r > 0));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('vid:720x1280 vis:720x400'));
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('0 boxes'));

        // Low-confidence upside-down vertical parse (0.45 < 0.55) over 2 frames also triggers flip & clears stale consensus
        await ui.processFrameTick(); // consume prior empty count so next count starts cleanly at 0 (-90°)
        nextOcrBoxes = [{ text: 'PP33-PAAA', score: 0.45, box: { x: 10, y: 10, w: 80, h: 20 } }];
        await ui.processFrameTick();
        await ui.processFrameTick();
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:90°'));

        // Cycle back Vertical (↕) -> Auto (⟳), verify 2-line SRCL-13050 locks & confirms, AND test stale Reading: pill recovery + label hiding!
        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '⟳');
        await ui.processFrameTick(); // empty at 0° -> rotates Auto to +90°
        nextOcrBoxes = [
          { text: 'SRCL', score: 0.92, box: { x: 40, y: 10, w: 70, h: 22 } },
          { text: '13050', score: 0.94, box: { x: 42, y: 38, w: 72, h: 22 } }
        ];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: SRCL-13050…');
        assert.equal(domMap.get('scannerReticleLabel').classList.contains('hidden'), true);
        assert.equal(onlineCalls.length, 0);
        assert.ok(dbgDrawCalls.some((c) => c.op === 'putImageData'));
        assert.ok(dbgDrawCalls.some((c) => c.op === 'strokeRect'));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('Tentative SRCL-13050'));
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('SRCL-13050'));

        await ui.processFrameTick();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(onlineCalls[0].code, 'SRCL-13050');
        assert.equal(onlineCalls[0].opts.codeType, 'catno');
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');
        assert.equal(domMap.get('scannerManualInput').value, 'SRCL-13050');
        assert.equal(ui.getBatchQueue().getEntries().length, 0); // NEVER auto-enqueues to Batch Queue!
        assert.ok(domMap.get('scannerDebugText').textContent.includes('Confirmed SRCL-13050'));

        // Stale Reading: pill recovery: noisy 1-frame tentative MJSA-01432 then empty frame OR re-confirmed SRCL-13050 restores confirmed pill without leaving Reading: stuck
        nextOcrBoxes = [{ text: 'MJSA-01432', score: 0.85, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: MJSA-01432…');
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');

        nextOcrBoxes = [{ text: 'MJSA-01432', score: 0.85, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: MJSA-01432…');
        nextOcrBoxes = [
          { text: 'SRCL', score: 0.92, box: { x: 40, y: 10, w: 70, h: 22 } },
          { text: '13050', score: 0.94, box: { x: 42, y: 38, w: 72, h: 22 } }
        ];
        await ui.processFrameTick();
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');

        // Clear result pill reveals #scannerReticleLabel cleanly again
        domMap.get('scannerManualInput').value = '';
        await domMap.get('scannerManualSubmitBtn').trigger('click');
        assert.equal(domMap.get('scannerReticleLabel').classList.contains('hidden'), false);

        // Digital sensor-crop zoom fallback + preset pill + slider + -/+ + pinch-to-zoom + separate Barcode vs Spine persistence
        await domMap.get('scannerZoomBtn').trigger('click'); // 1× -> 2×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '2×');
        assert.equal(domMap.get('scannerZoomValue').textContent, '2×');
        assert.equal(domMap.get('scannerVideo').style.transform, 'scale(2)');
        assert.equal(domMap.get('scannerZoomBtn').classList.contains('btn-active-filter'), true);
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('vis:360x200'));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('zoom:2x(dig)'));

        await domMap.get('scannerZoomBtn').trigger('click'); // 2× -> 3×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '3×');
        await domMap.get('scannerZoomBtn').trigger('click'); // 3× -> 1×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '1×');
        await domMap.get('scannerZoomInBtn').trigger('click'); // 1× -> 1.5×
        assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
        await domMap.get('scannerZoomOutBtn').trigger('click'); // 1.5× -> 1×
        assert.equal(domMap.get('scannerZoomValue').textContent, '1×');
        domMap.get('scannerZoomSlider').value = '2.5';
        await domMap.get('scannerZoomSlider').trigger('input');
        assert.equal(domMap.get('scannerZoomValue').textContent, '2.5×');

        let pinchPrevented = false;
        await domMap.get('scannerViewfinderWrap').trigger('touchstart', { touches: [{ clientX: 0, clientY: 0 }] }); // 1-finger ignored
        await domMap.get('scannerViewfinderWrap').trigger('touchend'); // no-op when pinch not started
        await domMap.get('scannerViewfinderWrap').trigger('touchstart', {
          touches: [{ clientX: 0, clientY: 0 }, { clientX: 100, clientY: 0 }]
        });
        await domMap.get('scannerViewfinderWrap').trigger('touchmove', {
          touches: [{ clientX: 0, clientY: 0 }, { clientX: 120, clientY: 0 }],
          preventDefault: () => { pinchPrevented = true; }
        });
        assert.equal(pinchPrevented, true);
        assert.equal(domMap.get('scannerZoomValue').textContent, '3×');
        await domMap.get('scannerViewfinderWrap').trigger('touchend');

        // Independent Barcode vs Spine persistence
        await ui.switchScanMode('barcode');
        assert.equal(domMap.get('scannerZoomValue').textContent, '1×');
        await ui.processFrameTick(); // exercise Barcode crop under default zoom
        await domMap.get('scannerZoomInBtn').trigger('click'); // Barcode 1.5×
        await ui.processFrameTick(); // exercise Barcode digital zoom crop!
        assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
        await ui.switchScanMode('spine');
        assert.equal(domMap.get('scannerZoomValue').textContent, '3×'); // Spine kept 3×!
        await domMap.get('scannerZoomOutBtn').trigger('click');

        // Toggle Debug off
        await domMap.get('scannerDebugToggleBtn').trigger('click');
        assert.equal(domMap.get('scannerDebugPanel').classList.contains('hidden'), true);
        vidEl.videoWidth = 1280;
        vidEl.videoHeight = 720;
        vidEl.clientWidth = 0;
        vidEl.clientHeight = 0;

        // Re-switching to Spine when already cached loads directly without showing opt-in overlay
        await ui.switchScanMode('barcode');
        const reSpine = await ui.switchScanMode('spine');
        assert.equal(reSpine.ok, true);

        // Resuming from Engine Manager while Spine mode is active triggers enterViewfinderSafely spine branch
        await ui.open({
          appMode: 'collection',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await ui.switchScanMode('spine');
        await domMap.get('scannerViewManagerBtn').trigger('click');
        await domMap.get('scannerBackToScanBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), false);

        // Failed Spine OCR pack download displays error text in opt-in overlay; cancelling with offline/null manifest hits unavailable guard
        const badFetchUi = uiBox.DiskCrate.scannerUI;
        await badFetchUi.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            if (String(u).includes('onnx-runtime/')) return new Response('err', { status: 500 });
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await badFetchUi.switchScanMode('spine');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        assert.ok(domMap.get('scannerSpineOptInText').textContent.includes('HTTP 500'));

        // Worker error & onerror while pendingOcrResolve is awaited
        class ErrorOcrWorker {
          constructor() { this.onmessage = null; this.onerror = null; }
          postMessage(m) {
            if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
            else if (m.type === 'init-ocr') {
              setTimeout(() => { this.onmessage({ data: { type: 'error', error: 'ocr boom' } }); }, 0);
            }
          }
          terminate() {}
        }
        ui.close();
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: ErrorOcrWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: ErrorOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await domMap.get('scannerModeSpineBtn').trigger('click');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        await new Promise((r) => setTimeout(r, 10));
        assert.ok(domMap.get('scannerHudStatus').textContent.includes('ocr boom'));

        ui.close();
        // Unavailable manifest (null) & planned catno-ocr (available: false) in switchScanMode('spine')
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async () => new Response('offline', { status: 503 }),
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: null },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        assert.equal((await ui.switchScanMode('spine')).unavailable, true);

        ui.close();
        const mfPlanned = buildScannerManifest(shellWasm);
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => (String(u).includes('manifest.json') ? new Response(JSON.stringify(mfPlanned), { status: 200 }) : new Response(shellWasm, { status: 200 })),
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: null },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        assert.equal((await ui.switchScanMode('spine')).unavailable, true);
      } finally {
        ui.close();
      }

      // Also test Deleting catno-ocr in Engine Manager tears down activeWorker cleanly
      await ui.open({
        appMode: 'collection',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await domMap.get('scannerModeSpineBtn').trigger('click');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      await domMap.get('scannerViewManagerBtn').trigger('click');
      await domMap.get('scannerManagerPacksList').trigger('click', {
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'catno-ocr' : null) }) }
      });
      assert.equal(ui.getActiveWorker(), null);
      ui.close();

      // Sweep remaining decoder repair/filter branches & defaultLoadOrtFromBytes success path in scanner-worker.js
      const sweepCands = scannerDecodersMod.extractSpineCatalogCandidates([
        { text: '0158-2S8Z', score: 0.9 }, // 0->O,1->I,5->S,8->B + S->5,B->8,Z->2 -> OISB-2582
        { text: 'AKCY', score: 0.9, box: { x: 10, y: 10, w: 60, h: 20 } },
        { text: '58074/B', score: 0.9, box: { x: 12, y: 34, w: 64, h: 20 } }, // 2-line slash suffix
        { text: 'CPCA-1043~AB', score: 0.8 }, // invalid tilde suffix stripped
        { text: 'CPCA-1043/!', score: 0.8 }, // invalid slash suffix stripped
        { text: '4547-366611-397', score: 0.95 }, // valid GS1 check digit skipped by Tier B2
        { text: '2026-11-29', score: 0.9 }, // date filtered
        { text: '123-45', score: 0.9 }, // <6 digits filtered
        { text: 'X1-23', score: 0.9 }, // Tier C length >= 5
        { text: 'DISC 123-456', score: 0.9 }, // STOP token skipped
        { text: '9-1', score: 0.9 }, // too short (<4)
        { text: 'NO-DIGITS', score: 0.9 },
        { text: 'SRCL 13050', score: 0.82 }, // single-block JP code skipped by Tier B1
        { text: 'LACM', score: 0.9, box: { x: 20, y: 10, w: 60, h: 20 } },
        { text: 'BAD', score: 0.9, box: { x: 22, y: 35, w: 50, h: 20 } }, // non-digit bot
        { text: '99999', score: 0.9, box: { x: 20, y: 95, w: 60, h: 20 } }, // vertical gap > 1.3*maxH
        { text: '88888', score: 0.9, box: { x: 75, y: 34, w: 60, h: 20 } } // xOverlap < 0.45*minW
      ]);
      assert.ok(sweepCands.some((c) => c.code === 'OISB-2582'));
      assert.ok(sweepCands.some((c) => c.code === 'AKCY-58074/B' && c.stitched === 'vertical'));
      assert.ok(sweepCands.some((c) => c.code === 'SRCL-13050'));
      assert.equal(sweepCands.some((c) => c.code === '4547-366611-397'), false);

      // Default consensus options + non-array + owned local-match fast-path
      const defCons = scannerDecodersMod.createSpineConsensusBuffer();
      assert.deepEqual(defCons.pushFrame(null), { confirmed: null, tentative: null });
      const ownedHit = defCons.pushFrame([{ code: 'OWN-9', tier: 'jp', score: 0.7 }], undefined, () => ({ status: 'owned', owned: { id: 'o9' } }));
      assert.equal(ownedHit.confirmed.reason, 'local-match');

      // Low-confidence local candidate + consensus below minScore
      const lowCons = scannerDecodersMod.createSpineConsensusBuffer({ windowMs: 1000, minFrames: 2, minScore: 0.8 });
      const low1 = lowCons.pushFrame([null, { code: 'HNT-LOW', tier: 'jp', score: 0.4 }], 100, () => ({ status: 'hunt' }));
      assert.equal(low1.confirmed, null);
      const low2 = lowCons.pushFrame([{ code: 'HNT-LOW', tier: 'jp', score: 0.6 }], 200);
      assert.equal(low2.confirmed, null);

      // Diagonal U-shape BFS component in extractDetBoxes exercises left (cur-1) & up (cur-dstW) neighbor expansions
      const diagMap = new Float32Array(32 * 32);
      for (let x = 14; x < 24; x++) diagMap[4 * 32 + x] = 0.9;
      for (let y = 4; y < 12; y++) diagMap[y * 32 + 22] = 0.9;
      for (let x = 6; x <= 22; x++) diagMap[11 * 32 + x] = 0.9;
      for (let y = 7; y <= 11; y++) diagMap[y * 32 + 6] = 0.9;
      const diagBoxes = scannerWorkerMod.extractDetBoxes(diagMap, 32, 32, 2, 2, 64, 64);
      assert.equal(diagBoxes.length, 1);

      const smallMap = new Float32Array(32 * 32);
      for (let y = 1; y < 5; y++) for (let x = 1; x < 5; x++) smallMap[y * 32 + x] = 0.9;
      assert.deepEqual(scannerWorkerMod.extractDetBoxes(smallMap, 32, 32, 0.25, 0.25, 8, 8, { thresh: 0.3, boxThresh: 0.5, unclipRatio: 0.1, maxBoxes: 2 }), []);

      const createdUrls = [];
      const revokedUrls = [];
      let failOrtRegister = true;
      const mockOrtWorkerBox = {
        WebAssembly, Uint8Array, Uint8ClampedArray, Float32Array, Int32Array, Promise, Array, Object, Math, Date, Set, Error, String, Number,
        Blob: function MockBlob(parts) { this.parts = parts; },
        URL: {
          createObjectURL: (b) => { const u = 'blob:ort-' + createdUrls.length; createdUrls.push({ u, b }); return u; },
          revokeObjectURL: (u) => { revokedUrls.push(u); }
        },
        importScripts() {
          if (failOrtRegister) return;
          mockOrtWorkerBox.ort = {
            env: { wasm: {} },
            Tensor: class T { constructor(t, d, dims) { this.t = t; this.d = d; this.dims = dims; } },
            InferenceSession: {
              create: async () => ({
                inputNames: ['x'],
                outputNames: ['onlyDet'],
                run: async () => {
                  const detMap = new Float32Array(32 * 32);
                  for (let y = 6; y < 16; y++) for (let x = 4; x < 24; x++) detMap[y * 32 + x] = 0.9;
                  return { onlyDet: { data: detMap, dims: [1, 1, 32, 32] } };
                },
                release: async () => { throw new Error('release err ignored'); }
              })
            }
          };
        },
        module: { exports: {} }
      };
      mockOrtWorkerBox.self = mockOrtWorkerBox;
      const workerFile = path.join(__dirname, '..', 'js', 'scanner-worker.js');
      vm.runInNewContext(fs.readFileSync(workerFile, 'utf8'), mockOrtWorkerBox, { filename: workerFile });
      const ortCore = mockOrtWorkerBox.module.exports.createScannerWorkerCore();
      assert.equal((await ortCore.handleMessage({ type: 'init', wasmBytes: shellWasm })).type, 'ready');
      assert.equal((await ortCore.handleMessage({
        type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
      })).type, 'error');
      failOrtRegister = false;
      assert.equal((await ortCore.handleMessage({
        type: 'init-ocr',
        ortJsBytes: new Uint8Array([1]),
        ortWasmBytes: shellWasm,
        detModelBytes: new Uint8Array([1]),
        recModelBytes: new Uint8Array([2]),
        dictText: 'A\n'
      })).type, 'ocr-ready');
      assert.equal(createdUrls.length, 3);
      assert.equal((await ortCore.handleMessage({ type: 'frame', mode: 'spine', width: 32, height: 32, pixels: new Uint8ClampedArray(32 * 32 * 4).fill(255) })).mode, 'spine');
      assert.equal((await ortCore.handleMessage({ type: 'frame', mode: 'spine', width: 32, height: 32 })).ocrBoxes.length, 0);
      await ortCore.handleMessage({ type: 'shutdown' });
      assert.equal(revokedUrls.length, 3);

      // Worker onerror during pendingOcrResolve + concurrent switchScanMode + guide toggle in scanner-ui.js
      ui.close();
      let onErrWorker = null;
      class OnErrorOcrWorker {
        constructor() { this.onmessage = null; this.onerror = null; onErrWorker = this; }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') setTimeout(() => { this.onerror({ message: 'worker crashed' }); }, 0);
        }
        terminate() {}
      }
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: OnErrorOcrWorker,
        navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: OnErrorOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await domMap.get('scannerModeBarcodeBtn').trigger('click');
      await domMap.get('scannerModeSpineBtn').trigger('click');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      // Also trigger second concurrent click & guide toggle
      await domMap.get('scannerGuideToggleBtn').trigger('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(onErrWorker);
      assert.ok(domMap.get('scannerHudStatus').textContent.includes('worker crashed'));
      ui.close();

      // Concurrent switchScanMode('spine') hitting workerOcrPromise deduplication when worker delays ocr-ready
      let delayOcrResolve;
      class SlowOcrWorker {
        constructor() { this.onmessage = null; }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') {
            delayOcrResolve = () => this.onmessage({ data: { type: 'ocr-ready', provider: 'wasm' } });
          }
        }
        terminate() {}
      }
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: SlowOcrWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SlowOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.switchScanMode('spine');
      const enableP = domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      for (let k = 0; k < 40 && !delayOcrResolve; k++) await new Promise((r) => setTimeout(r, 5));
      const secondSwitchP = ui.switchScanMode('spine');
      delayOcrResolve();
      await Promise.all([enableP, secondSwitchP]);
      ui.close();

      // Missing files in catno-ocr pack & failed download without .error fallback in handleEnableSpineOcr
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async () => new Response('offline', { status: 503 }),
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click'); // no activeManifest -> early return
      await domMap.get('scannerModeBarcodeBtn').trigger('click'); // barcode mode with inactive camera
      ui.close();

      const brokenOcrMf = {
        schemaVersion: 1,
        packs: [
          { id: 'engine-shell', required: true, available: true, totalBytes: shellWasm.length, files: [{ path: 'engine-shell.wasm', bytes: shellWasm.length, sha256: sha256HexSync(shellWasm) }] },
          { id: 'catno-ocr', available: true, totalBytes: 3, files: [{ path: 'catno-ocr/only-dict.txt', bytes: 3, sha256: sha256HexSync(Buffer.from('A\n')) }] }
        ]
      };
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          if (String(u).includes('manifest.json')) return new Response(JSON.stringify(brokenOcrMf), { status: 200 });
          if (String(u).includes('engine-shell')) return new Response(shellWasm, { status: 200 });
          return new Response(Buffer.from('A\n'), { status: 200 });
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.switchScanMode('spine');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      ui.close();

      // Custom manager returning { ok: false } without error message on downloadPack + readCachedFileBytes null guard
      const hwZoomCalls = [];
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: {
          getItem: () => { throw new Error('storage disabled'); },
          setItem: () => { throw new Error('storage full'); }
        },
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({
            ready: true, requiredBytes: 0, installedBytes: 0,
            packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: p.id === 'engine-shell', dependenciesInstalled: false, effectiveBytes: p.totalBytes || 1 }))
          }),
          readCachedFileBytes: async () => shellWasm,
          downloadPack: async () => ({ ok: false })
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: {
          onLine: true,
          mediaDevices: {
            async getUserMedia() {
              const hwTrack = {
                getCapabilities: () => ({ zoom: { min: 1, max: 4, step: 0.2 } }),
                applyConstraints: async (c) => { hwZoomCalls.push(c); },
                stop() {}
              };
              return { getTracks: () => [hwTrack], getVideoTracks: () => [hwTrack] };
            }
          }
        },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerZoomBtn').trigger('click'); // 1× -> 2× hardware zoom
      assert.equal(domMap.get('scannerVideo').style.transform, '');
      assert.ok(hwZoomCalls.some((c) => c.advanced && c.advanced[0].zoom === 2));
      await ui.switchScanMode('spine');
      assert.equal(domMap.get('scannerSpineLiveText').classList.contains('scanner-spine-live-err'), false);
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      assert.equal(domMap.get('scannerSpineOptInText').textContent, 'Spine OCR download failed');
      ui.close();

      // Narrow hardware zoom range [1, 1.5] with DiskCrate.storage (safeGetItem/safeSetItem) + applyConstraints rejection
      const safeMem = new Map();
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: {
          safeGetItem: (k) => (safeMem.has(k) ? safeMem.get(k) : null),
          safeSetItem: (k, v) => { safeMem.set(k, v); }
        },
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({ ready: true, requiredBytes: 0, installedBytes: 0, packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: true, dependenciesInstalled: true, effectiveBytes: 0 })) }),
          readCachedFileBytes: async () => shellWasm
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: {
          onLine: true,
          mediaDevices: {
            async getUserMedia() {
              const narrowTrack = {
                getCapabilities: () => ({ zoom: { min: 1, max: 1.5 } }),
                applyConstraints: async () => { throw new Error('zoom apply boom'); },
                stop() {}
              };
              return { getTracks: () => [narrowTrack], getVideoTracks: () => [narrowTrack] };
            }
          }
        },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerZoomBtn').trigger('click');
      assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
      ui.close();

      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({
            ready: true, requiredBytes: 0, installedBytes: 0,
            packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: true, dependenciesInstalled: true, effectiveBytes: 0 }))
          }),
          readCachedFileBytes: async (p) => (String(p).includes('engine-shell') ? shellWasm : null)
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      assert.equal((await ui.switchScanMode('spine')).ok, false);
      assert.equal(domMap.get('scannerSpineLiveText').classList.contains('scanner-spine-live-err'), true);
      ui.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers remaining scanner-worker and scanner-decoders edge branches for cross-Node branch coverage', async () => {
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const workerPath = path.join(__dirname, '..', 'js', 'scanner-worker.js');

    // 1) scanner-worker.js helper defaults & sorting comparator (same-row + multi-row boxes)
    assert.deepEqual(scannerWorkerMod.parseOcrDictText(null), ['', ' ']);
    assert.deepEqual(scannerWorkerMod.parseOcrDictText(''), ['', ' ']);
    const blankStrip = new Uint8ClampedArray(120 * 40 * 4).fill(200);
    assert.deepEqual(scannerWorkerMod.preprocessRecCrop(blankStrip, 120, 40, { x: 4, y: 4, w: 40, h: 16 }).dims[2], 48);

    const multiProb = new Float32Array(64 * 32);
    for (let y = 2; y < 10; y++) {
      for (let x = 4; x < 16; x++) multiProb[y * 64 + x] = 0.9;
      for (let x = 30; x < 44; x++) multiProb[y * 64 + x] = 0.9;
    }
    for (let y = 20; y < 28; y++) {
      for (let x = 6; x < 20; x++) multiProb[y * 64 + x] = 0.9;
    }
    const sortedBoxes = scannerWorkerMod.extractDetBoxes(multiProb, 64, 32, 1, 1, 64, 32);
    assert.equal(sortedBoxes.length, 3);
    assert.ok(sortedBoxes[0].x < sortedBoxes[1].x && sortedBoxes[2].y > sortedBoxes[0].y);

    // 2) scanner-worker.js DedicatedWorkerGlobalScope bindings, defaultLoadZxingFromBytes & defaultLoadOrtFromBytes
    let pendingReply = null;
    const workerSource = fs.readFileSync(workerPath, 'utf8');
    let registerOrt = true;
    let registerZxing = true;
    let failOnDet = false;

    class WorkerFakeTensor {
      constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
      dispose() {}
    }

    const workerGlobalBox = {
      Uint8Array, Uint8ClampedArray, Float32Array, Int32Array, ArrayBuffer, DataView,
      Math, Number, String, Array, Object, Boolean, Error, RegExp, Set, Promise, Date,
      WebAssembly,
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      URL: {
        createObjectURL: () => 'blob:mock-url',
        revokeObjectURL: () => { throw new Error('revoke ignored'); }
      },
      importScripts: () => {
        if (registerZxing) {
          workerGlobalBox.ZXingWASM = {
            prepareZXingModule: async () => {},
            readBarcodes: async () => [],
            purgeZXingModule: () => { throw new Error('purge err'); }
          };
        }
        if (registerOrt) {
          workerGlobalBox.ort = {
            env: { wasm: {} },
            Tensor: WorkerFakeTensor,
            InferenceSession: {
              create: async (bytes) => ({
                inputNames: ['x'],
                outputNames: [bytes[0] === 1 ? 'det' : 'rec'],
                async run() {
                  if (failOnDet) throw 'det-string-fail';
                  return { det: { dims: [1, 1, 8, 16], data: new Float32Array(8 * 16), dispose() {} } };
                },
                async release() {}
              })
            }
          };
        }
      },
      postMessage: (msg) => {
        if (pendingReply) {
          const resolve = pendingReply;
          pendingReply = null;
          resolve(msg);
        }
      }
    };
    workerGlobalBox.self = workerGlobalBox;
    vm.runInNewContext(workerSource, workerGlobalBox, { filename: workerPath });
    const sendWorkerMsg = (msg) => new Promise((resolve) => {
      pendingReply = resolve;
      workerGlobalBox.onmessage({ data: msg });
    });

    const readyDefault = await sendWorkerMsg({
      type: 'init',
      wasmBytes: shellWasm,
      barcodeJsBytes: new Uint8Array([1]),
      barcodeWasmBytes: shellWasm
    });
    assert.equal(readyDefault.barcodeEngine, 'zxing-wasm');

    const ocrDefault = await sendWorkerMsg({
      type: 'init-ocr',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: shellWasm,
      detModelBytes: new Uint8Array([1]),
      recModelBytes: new Uint8Array([2]),
      dictText: 'L\nA\n'
    });
    assert.equal(ocrDefault.type, 'ocr-ready');

    // Trigger catch() in DedicatedWorkerGlobalScope wrapper
    failOnDet = true;
    const errReply = await sendWorkerMsg({
      type: 'frame',
      mode: 'spine',
      width: 32,
      height: 16,
      pixels: new Uint8Array(32 * 16 * 4).fill(240)
    });
    assert.equal(errReply.type, 'error');
    assert.equal(errReply.error, 'det-string-fail');
    failOnDet = false;

    const stoppedDefault = await sendWorkerMsg({ type: 'shutdown' });
    assert.equal(stoppedDefault.type, 'stopped');

    // importScripts failing to register ZXingWASM & missing importScripts error paths
    registerZxing = false;
    delete workerGlobalBox.ZXingWASM;
    const noZxingReply = await sendWorkerMsg({
      type: 'init',
      wasmBytes: shellWasm,
      barcodeJsBytes: new Uint8Array([1]),
      barcodeWasmBytes: shellWasm
    });
    assert.equal(noZxingReply.type, 'error');
    assert.ok(noZxingReply.error.includes('ZXingWASM failed to register'));

    const missingApiCore = scannerWorkerMod.createScannerWorkerCore();
    const badInitReply = await missingApiCore.handleMessage({ type: 'init', wasmBytes: {} });
    assert.equal(badInitReply.type, 'error');
    await missingApiCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    const shortFrameReply = await missingApiCore.handleMessage({
      type: 'frame',
      width: 1,
      height: 1,
      pixels: new Uint8ClampedArray(2)
    });
    assert.equal(shortFrameReply.luma, 128);

    // init-ocr without revoke helper + non-Error rejection + Uint8Array pixels + throwing dispose()
    let throwDisposeCore = false;
    const customOrtCore = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => {
        if (throwDisposeCore) throw 'raw-ort-fail';
        return {
          Tensor: class ThrowDisposeTensor {
            constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; }
            dispose() { throw new Error('dispose boom'); }
          },
          InferenceSession: {
            create: async () => ({
              inputNames: ['x'],
              outputNames: ['out'],
              async run() {
                return { out: { dims: [1, 1, 8, 16], data: new Float32Array(8 * 16), dispose() { throw new Error('out boom'); } } };
              },
              async release() {}
            })
          }
        };
      }
    });
    await customOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    const ocrNoRevoke = await customOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    });
    assert.equal(ocrNoRevoke.type, 'ocr-ready');
    const uint8Frame = await customOrtCore.handleMessage({
      type: 'frame', mode: 'spine', width: 32, height: 16, pixels: new Uint8Array(32 * 16 * 4).fill(200)
    });
    assert.equal(uint8Frame.type, 'frame-result');
    throwDisposeCore = true;
    const rawOrtErr = await customOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    });
    assert.equal(rawOrtErr.type, 'error');
    assert.ok(rawOrtErr.error.includes('raw-ort-fail'));

    // 3) scanner-decoders.js edge branches (checksum-fail separated numeric -> catno, valid EAN with sep -> barcode, all confusable repairs & suffix branches)
    assert.equal(scannerDecodersMod.normalizeScannedCode('1234-56789019').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4988-002901234').codeType, 'barcode');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4988-002901234', { forceCodeType: 'catno' }).codeType, 'catno');

    const edgeSpineCands = scannerDecodersMod.extractSpineCatalogCandidates([
      '',
      { text: '2,800', score: 0.9 },
      { text: 'LACM-24156/', score: 0.9 },
      { text: 'LACM-24156~ABC', score: 0.9 },
      { text: '5801-12345', score: 0.95 },
      { text: 'LACM-0D1LSB', score: 0.95 },
      { text: 'LACM-1234Z', score: 0.95 },
      { text: 'LACM·24156', score: 0.95 },
      { text: 'SRCL-', score: 0.9, box: { x: 20, y: 10, w: 60, h: 20 } },
      { text: '-13050', score: 0.9, box: { x: 22, y: 34, w: 60, h: 20 } },
      { text: 'STCD01LS', score: 0.9 }
    ]);
    assert.ok(edgeSpineCands.some((c) => c.code === 'SBOI-12345'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-001158'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-12342'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-24156'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'SRCL-13050' && c.stitched === 'vertical'));

    const q = scannerDecodersMod.createScanBatchQueue();
    const enq = q.enqueue({ code: 'LACM-24156' });
    q.setLookupState(enq.entry.key, 'resolved', [null]);
    q.setLookupState(enq.entry.key, 'resolved', [{ title: 'Test' }], null, () => ({ status: 'hunt' }));
    assert.equal(enq.entry.localStatus, 'hunt');
    assert.equal(enq.entry.huntItem, null);
  });
});

describe('Phase 3c Front-Cover Visual Matcher, Adaptive 3-Crop, Google Lens Fallback & Cover Pack Build', () => {
  it('builds and verifies cover-embed pack and v4 manifest via build-scanner-assets.mjs', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractCatnoOcrPack,
      extractCoverEmbedPack,
      runCli
    } = await import('../scripts/build-scanner-assets.mjs');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-p3c-build-'));
    try {
      const fakeModel = Buffer.from('FAKE-MOBILECLIP-S0-FP16-ONNX');
      const expectedSha = crypto.createHash('sha256').update(fakeModel).digest('hex');

      // Primary filename in coverDir + fetchImpl + digest mismatch rejection
      fs.writeFileSync(path.join(tmpDir, 'mobileclip_s0_vision_fp16.onnx'), fakeModel);
      const packFromDir = await extractCoverEmbedPack({ coverDir: tmpDir, expectedSha256: expectedSha });
      assert.equal(packFromDir.version, 'mobileclip-s0-fp16');
      assert.equal(packFromDir.files[0].path, 'cover-embed/mobileclip_s0_vision_fp16.onnx');
      assert.equal(packFromDir.files[0].bytes, fakeModel.length);

      await assert.rejects(
        () => extractCoverEmbedPack({ coverDir: tmpDir, expectedSha256: '0'.repeat(64) }),
        /SHA-256 mismatch/
      );

      // Fallback filename vision_model_fp16.onnx + fetchImpl path
      fs.unlinkSync(path.join(tmpDir, 'mobileclip_s0_vision_fp16.onnx'));
      fs.writeFileSync(path.join(tmpDir, 'vision_model_fp16.onnx'), fakeModel);
      const packFallback = await extractCoverEmbedPack({ coverDir: tmpDir, verifyFileDigests: false });
      assert.equal(packFallback.files[0].sha256, expectedSha);

      const packFetched = await extractCoverEmbedPack({
        fetchImpl: async () => new Response(fakeModel, { status: 200 }),
        expectedSha256: expectedSha
      });
      assert.equal(packFetched.files[0].sha256, expectedSha);

      const wasmBytes = buildEngineShellWasmBytes();
      const v4Manifest = buildScannerManifest(wasmBytes, {
        onnxRuntimePack: {
          version: '1.18.0',
          files: [
            { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: 10, sha256: 'a'.repeat(64) },
            { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: 10, sha256: 'b'.repeat(64) }
          ]
        },
        coverEmbedPack: packFromDir
      });
      assert.equal(v4Manifest.releaseTag, 'scanner-assets-v4');
      assert.deepEqual(scannerManagerMod.validateManifest(v4Manifest), { valid: true, errors: [] });
      const coverMeta = v4Manifest.packs.find((p) => p.id === 'cover-embed');
      assert.equal(coverMeta.available, true);
      assert.deepEqual(coverMeta.dependsOn, ['onnx-runtime']);
      assert.equal(coverMeta.version, 'mobileclip-s0-fp16');

      // runCli with --include-cover-embed --cover-dir --skip-wasm-validate
      const cliOutDir = path.join(tmpDir, 'cli-out');
      const tarOut = path.join(tmpDir, 'v4-test.tar.gz');
      const fakeOrtTgz = path.join(tmpDir, 'ort.tgz');
      const ortSrcDir = path.join(tmpDir, 'ort-src', 'package', 'dist');
      fs.mkdirSync(ortSrcDir, { recursive: true });
      fs.writeFileSync(path.join(ortSrcDir, 'ort.wasm.min.js'), 'self.ort={};');
      fs.writeFileSync(path.join(ortSrcDir, 'ort-wasm-simd.wasm'), wasmBytes);
      const { execFileSync } = require('node:child_process');
      execFileSync('tar', ['-czf', fakeOrtTgz, '-C', path.join(tmpDir, 'ort-src'), 'package']);

      await runCli([
        '--out', cliOutDir,
        '--tar', tarOut,
        '--include-cover-embed',
        '--cover-dir', tmpDir,
        '--ort-tgz', fakeOrtTgz
      ], {
        expectedOrtTarballSha256: crypto.createHash('sha256').update(fs.readFileSync(fakeOrtTgz)).digest('hex'),
        verifyFileDigests: false,
        skipWasmValidate: true,
        releaseTag: 'scanner-assets-v4'
      });
      const writtenManifest = JSON.parse(fs.readFileSync(path.join(cliOutDir, 'manifest.json'), 'utf8'));
      assert.equal(writtenManifest.packs.find((p) => p.id === 'cover-embed').available, true);
      assert.equal(fs.existsSync(path.join(cliOutDir, 'cover-embed', 'mobileclip_s0_vision_fp16.onnx')), true);
      assert.equal(fs.existsSync(tarOut), true);

      const v4NoVerManifest = buildScannerManifest(wasmBytes, {
        onnxRuntimePack: {
          files: [
            { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: 10, sha256: 'a'.repeat(64) },
            { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: 10, sha256: 'b'.repeat(64) }
          ]
        },
        catnoOcrPack: { files: [] },
        coverEmbedPack: { files: packFromDir.files }
      });
      assert.equal(v4NoVerManifest.packs.find((p) => p.id === 'cover-embed').version, 'mobileclip-s0-fp16');
      await assert.rejects(() => extractCoverEmbedPack({ fetchImpl: null }), /fetch/);
      await assert.rejects(() => extractCoverEmbedPack({ fetchImpl: async () => new Response('no', { status: 404 }) }), /404/);
      await assert.rejects(() => extractCatnoOcrPack({ fetchImpl: async () => new Response('no', { status: 404 }) }), /404/);

      // Cover runCli --include-catno-ocr --ocr-dir branches & --help
      const ocrDir = path.join(tmpDir, 'ocr-src');
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), fakeModel);
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), fakeModel);
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), 'A\nB\n');
      await runCli([
        '--out', path.join(tmpDir, 'cli-out-2'),
        '--include-catno-ocr',
        '--ocr-dir', ocrDir,
        '--include-cover-embed',
        '--cover-dir', tmpDir,
        '--ort-tgz', fakeOrtTgz
      ], {
        expectedOrtTarballSha256: crypto.createHash('sha256').update(fs.readFileSync(fakeOrtTgz)).digest('hex'),
        verifyFileDigests: false,
        skipWasmValidate: true
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preprocesses cover crops, quantizes int8 embeddings, and runs init-cover/embed-cover in scanner-worker.js', async () => {
    // 1) preprocessCoverCrop ('full', 'right80', 'top75')
    const w = 10;
    const h = 10;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        rgba[idx] = x < 2 ? 0 : 255;       // left 20% R=0, right 80% R=255
        rgba[idx + 1] = y < 9 ? 255 : 0;   // bottom row G=0 (sticker), toprows G=255
        rgba[idx + 2] = 128;
        rgba[idx + 3] = 255;
      }
    }
    const fullCrop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'full');
    assert.deepEqual(fullCrop.dims, [1, 3, 256, 256]);
    const right80Crop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'right80');
    assert.equal(right80Crop.data[0], 1); // Leftmost R=0 (obi) skipped in right80
    const top75Crop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'top75');
    const bottomRowGOffset = 256 * 256 + 255 * 256;
    assert.equal(fullCrop.data[bottomRowGOffset], 0);
    assert.ok(top75Crop.data[bottomRowGOffset] >= 0.99);

    // 2) l2NormalizeAndQuantizeInt8
    const zeros = scannerWorkerMod.l2NormalizeAndQuantizeInt8(new Float32Array([0, 0, 0, 0]));
    assert.deepEqual(Array.from(zeros), [0, 0, 0, 0]);
    const unit = scannerWorkerMod.l2NormalizeAndQuantizeInt8(new Float32Array([3, 4, 0, 0]));
    assert.equal(unit[0], 95);  // Math.round((0.6 / 0.8) * 127)
    assert.equal(unit[1], 127); // max-abs scaled to 127

    // 3) Worker init-cover, shared ortRuntime reuse, embed-cover & error paths
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    let failSession = false;
    const runCalls = [];
    let ortLoadCount = 0;
    const core = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => {
        ortLoadCount++;
        return {
          Tensor: class MockTensor {
            constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
            dispose() {}
          },
          InferenceSession: {
            create: async () => {
              if (failSession) throw new Error('ort session fail');
              return {
                inputNames: ['pixel_values'],
                outputNames: ['image_embeds'],
                async run(feeds) {
                  runCalls.push(feeds.pixel_values.dims);
                  const vec = new Float32Array(512);
                  vec[0] = feeds.pixel_values.data[0] > 0.5 ? 1 : 0.2;
                  vec[1] = 0.8;
                  return { image_embeds: { data: vec, dispose() {} } };
                },
                async release() {}
              };
            }
          }
        };
      }
    });

    assert.equal((await core.handleMessage({ type: 'init-cover' })).type, 'error');
    assert.equal((await core.handleMessage({ type: 'embed-cover' })).type, 'error');
    await core.handleMessage({ type: 'init', wasmBytes });
    assert.equal((await core.handleMessage({ type: 'init-cover' })).type, 'error');

    const readyCov = await core.handleMessage({
      type: 'init-cover',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: wasmBytes,
      coverModelBytes: new Uint8Array([2, 3])
    });
    assert.equal(readyCov.type, 'cover-ready');
    assert.equal(readyCov.coverEngine, 'mobileclip-s0-fp16');
    assert.equal(core.isCoverReady(), true);
    assert.equal(core.getCoverEngine(), 'mobileclip-s0-fp16');
    assert.equal(ortLoadCount, 1);

    // Reusing existing ortRuntime without re-sending ortJsBytes
    const reuseCov = await core.handleMessage({
      type: 'init-cover',
      coverModelBytes: new Uint8Array([4, 5])
    });
    assert.equal(reuseCov.type, 'cover-ready');
    assert.equal(ortLoadCount, 1);

    // Invalid buffer vs single/multi-crop embed
    assert.equal((await core.handleMessage({ type: 'embed-cover', width: 4, height: 4, pixels: new Uint8ClampedArray(4) })).type, 'error');
    const px = new Uint8Array(16 * 16 * 4).fill(240);
    const singleEmb = await core.handleMessage({ type: 'embed-cover', requestId: 7, width: 16, height: 16, pixels: px, crops: ['full'] });
    assert.equal(singleEmb.type, 'cover-embedded');
    assert.equal(singleEmb.requestId, 7);
    assert.equal(singleEmb.dims, 512);
    assert.ok(singleEmb.vectors.full instanceof Int8Array);

    const multiEmb = await core.handleMessage({ type: 'embed-cover', requestId: 8, width: 16, height: 16, pixels: new Uint8ClampedArray(px), crops: ['right80', 'top75'] });
    assert.ok(multiEmb.vectors.right80 instanceof Int8Array);
    assert.ok(multiEmb.vectors.top75 instanceof Int8Array);

    failSession = true;
    const errCov = await core.handleMessage({ type: 'init-cover', coverModelBytes: new Uint8Array([9]) });
    assert.equal(errCov.type, 'error');
    assert.equal(core.isCoverReady(), false);
    assert.equal((await core.handleMessage({ type: 'shutdown' })).type, 'stopped');
  });

  it('encodes/decodes int8 vectors, ranks adaptive cover crops, and parses external Lens links', () => {
    const rawVec = new Int8Array([-127, -64, 0, 64, 127]);
    const b64 = scannerDecodersMod.encodeInt8Base64(rawVec);
    assert.equal(b64.endsWith('='), true);
    const decoded = scannerDecodersMod.decodeInt8Base64(b64);
    assert.deepEqual(Array.from(decoded), Array.from(rawVec));
    assert.equal(scannerDecodersMod.encodeInt8Base64(new Int8Array(0)), '');
    assert.equal(scannerDecodersMod.decodeInt8Base64('').length, 0);
    // Double-equals padding (e.g. 4 bytes)
    const vec4 = new Int8Array([10, -20, 30, -40]);
    const b64_4 = scannerDecodersMod.encodeInt8Base64(vec4);
    assert.equal(b64_4.endsWith('=='), true);
    assert.deepEqual(Array.from(scannerDecodersMod.decodeInt8Base64(b64_4)), Array.from(vec4));

    // cosineInt8 edge cases
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array(0), new Int8Array(0)), 0);
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array([1, 2]), new Int8Array([1])), 0);
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array([0, 0]), new Int8Array([1, 0])), 0);
    assert.ok(Math.abs(scannerDecodersMod.cosineInt8(new Int8Array([100, 0]), new Int8Array([100, 0])) - 1) < 1e-6);

    // rankCoverMatches: adaptive needsMultiCrop + variant deduplication
    function mkB64Vec(v0, v1, v2) {
      return scannerDecodersMod.encodeInt8Base64(new Int8Array([v0, v1, v2]));
    }
    const indexEntries = [
      {
        entryKey: 'hunt:r1|Regular',
        scope: 'hunt',
        itemId: 'r1',
        title: 'SCOPE',
        artist: 'Aimer',
        catNo: 'VVCL-2656',
        variantLabel: 'Regular',
        coverUrl: 'https://img/r1-reg.jpg',
        vectors: {
          full: mkB64Vec(100, 10, 0),
          right80: mkB64Vec(90, 40, 0),
          top75: mkB64Vec(50, 80, 0)
        }
      },
      {
        entryKey: 'hunt:r1|Limited',
        scope: 'hunt',
        itemId: 'r1',
        title: 'SCOPE',
        artist: 'Aimer',
        catNo: 'VVCL-2656',
        variantLabel: 'Limited',
        coverUrl: 'https://img/r1-le.jpg',
        vectors: {
          full: mkB64Vec(70, 70, 0),
          right80: mkB64Vec(120, 0, 0),
          top75: mkB64Vec(60, 80, 0)
        }
      },
      {
        entryKey: 'owned:o1|Regular',
        scope: 'owned',
        itemId: 'o1',
        title: 'NieR',
        artist: 'MONACA',
        catNo: 'SQEX-10631',
        variantLabel: 'Regular',
        coverUrl: 'https://img/o1.jpg',
        vectors: {
          full: mkB64Vec(95, 30, 0),
          right80: mkB64Vec(40, 100, 0),
          top75: mkB64Vec(30, 100, 0)
        }
      },
      { entryKey: 'broken', scope: 'hunt', itemId: 'b', vectors: null }
    ];

    // High confidence 1-crop -> needsMultiCrop=false & release-level dedup leaves 2 releases
    const hiRank = scannerDecodersMod.rankCoverMatches(
      { full: new Int8Array([100, 10, 0]) },
      indexEntries.filter((e) => e.itemId !== 'o1')
    );
    assert.equal(hiRank.confidence, 'high');
    assert.equal(hiRank.needsMultiCrop, false);
    assert.equal(hiRank.topMatches.length, 1);

    // Ambiguous/obscured 1-crop with obi -> needsMultiCrop=true; 3-crop pass elevates Limited right80 with high margin
    const pass1 = scannerDecodersMod.rankCoverMatches({ full: new Int8Array([70, 50, 70]) }, indexEntries);
    assert.equal(pass1.needsMultiCrop, true);
    const pass2 = scannerDecodersMod.rankCoverMatches(
      {
        full: new Int8Array([70, 50, 70]),
        right80: new Int8Array([120, 0, 0]),
        top75: new Int8Array([105, 5, 0])
      },
      indexEntries
    );
    assert.equal(pass2.needsMultiCrop, false);
    assert.equal(pass2.topMatches[0].itemId, 'r1');
    assert.equal(pass2.topMatches[0].variantLabel, 'Limited');
    assert.equal(pass2.topMatches[0].matchedCrop, 'right80');
    assert.equal(pass2.confidence, 'high');

    // Low confidence & edge option branches
    const lowRank = scannerDecodersMod.rankCoverMatches({ full: new Int8Array([0, 0, 120]) }, indexEntries, { maxResults: 2 });
    assert.equal(lowRank.confidence, 'low');
    assert.equal(lowRank.topMatches.length, 2);
    assert.equal(scannerDecodersMod.rankCoverMatches(null, null).topMatches.length, 0);
    const sparseRank = scannerDecodersMod.rankCoverMatches(
      { right80: new Int8Array([10, 0, 0]) },
      [{ entryKey: 'sparse', itemId: 's1', vectors: { full: mkB64Vec(1, 0, 0), right80: mkB64Vec(10, 0, 0) } }]
    );
    assert.equal(sparseRank.topMatches[0].scope, 'hunt');
    assert.equal(sparseRank.topMatches[0].title, '');

    // parseExternalReleaseInput across all 9 kinds (+ iTunes without country + malformed Discogs percent-encoding)
    assert.equal(scannerDecodersMod.parseExternalReleaseInput('   ').kind, 'empty');
    assert.deepEqual(
      scannerDecodersMod.parseExternalReleaseInput('https://musicbrainz.org/release/11111111-1111-4111-8111-111111111111').mbid,
      '11111111-1111-4111-8111-111111111111'
    );
    const itJp = scannerDecodersMod.parseExternalReleaseInput('https://music.apple.com/jp/album/scope/1791234567');
    assert.deepEqual({ kind: itJp.kind, id: itJp.itunesId, c: itJp.country }, { kind: 'itunes', id: '1791234567', c: 'jp' });
    const itDefault = scannerDecodersMod.parseExternalReleaseInput('https://music.apple.com/album/1791234568');
    assert.equal(itDefault.country, 'jp');
    const badDsc = scannerDecodersMod.parseExternalReleaseInput('https://www.discogs.com/release/1-%ZZ');
    assert.equal(badDsc.kind, 'text');
    const sp = scannerDecodersMod.parseExternalReleaseInput('https://open.spotify.com/intl-ja/album/4aBcDeFg123');
    assert.equal(sp.kind, 'spotify');
    assert.equal(sp.url, 'https://open.spotify.com/album/4aBcDeFg123');
    const bc = scannerDecodersMod.parseExternalReleaseInput('https://shop.example/p/4988002526055');
    assert.equal(bc.kind, 'barcode');
    assert.equal(bc.code, '4988002526055');
    const cat = scannerDecodersMod.parseExternalReleaseInput('https://www.cdjapan.co.jp/product/VVCL-2656');
    assert.equal(cat.kind, 'catno');
    assert.equal(cat.code, 'VVCL-2656');
    const dsc = scannerDecodersMod.parseExternalReleaseInput('https://www.discogs.com/release/99999-Aimer-SCOPE');
    assert.equal(dsc.kind, 'text');
    assert.equal(dsc.query, 'Aimer SCOPE');
    const cleaned = scannerDecodersMod.parseExternalReleaseInput('SCOPE - Aimer | Tower Records Online https://tower.jp/item/123');
    assert.equal(cleaned.kind, 'text');
    assert.equal(cleaned.query, 'SCOPE - Aimer');
    const opaque = scannerDecodersMod.parseExternalReleaseInput('https://www.amazon.co.jp/dp/B000000001');
    assert.equal(opaque.kind, 'opaque-url');
    assert.ok(opaque.message.includes('Amazon') || opaque.message.includes('hides'));
    const singleChar = scannerDecodersMod.parseExternalReleaseInput('A');
    assert.equal(singleChar.kind, 'text');
  });

  it('operates Cover tab opt-in, zoom, manual adaptive snap, index sync, Google Lens round-trip, and wipe in scanner-ui.js', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const fakeOrtJs = new TextEncoder().encode('self.ort={};');
    const fakeOrtWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const fakeCoverOnnx = new Uint8Array([10, 20, 30, 40]);
    const manifest = buildScannerManifest(shellWasm, {
      onnxRuntimePack: {
        version: '1.18.0',
        files: [
          { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: fakeOrtJs.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtJs) },
          { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: fakeOrtWasm.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtWasm) }
        ]
      },
      coverEmbedPack: {
        version: 'mobileclip-s0-fp16',
        files: [
          { path: 'cover-embed/mobileclip_s0_vision_fp16.onnx', contentType: 'application/octet-stream', bytes: fakeCoverOnnx.length, sha256: await scannerManagerMod.sha256Hex(fakeCoverOnnx) }
        ]
      }
    });

    const assetBytes = {
      'engine-shell.wasm': shellWasm,
      'onnx-runtime/ort.wasm.min.js': fakeOrtJs,
      'onnx-runtime/ort-wasm-simd.wasm': fakeOrtWasm,
      'cover-embed/mobileclip_s0_vision_fp16.onnx': fakeCoverOnnx
    };
    const caches = makeMockCacheStorage();
    const storage = makeMemoryStorage();
    let failCoverDownload = false;
    const fetchImpl = async (url) => {
      const s = String(url);
      if (s.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      for (const [rel, data] of Object.entries(assetBytes)) {
        if (s.endsWith('/' + rel)) {
          if (failCoverDownload && rel.includes('mobileclip')) return new Response('fail', { status: 500 });
          return new Response(data, { status: 200 });
        }
      }
      if (s === 'https://img.example/good.png' || s === 'https://img.example/bad-img.png') return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      return new Response('missing', { status: 404 });
    };

    const domMap = new Map();
    function makeEl(id, tag) {
      const classes = new Set();
      const listeners = new Map();
      const attrs = {};
      const el = {
        id, tagName: tag || 'DIV', innerHTML: '', textContent: '', value: '', src: '', download: '', disabled: false,
        width: 0, height: 0, videoWidth: 640, videoHeight: 360, clientWidth: 640, clientHeight: 360, readyState: 4,
        style: {},
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? classes.add(c) : classes.delete(c), !!f)),
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        async trigger(ev, evObj) {
          for (const fn of (listeners.get(ev) || [])) await fn(evObj || { target: el });
        },
        click() {},
        querySelector: () => null,
        querySelectorAll: () => [{ classList: { toggle() {} } }, { classList: { toggle() {} } }],
        getContext: () => ({
          fillStyle: '', fillRect() {}, drawImage() {},
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(180) })
        }),
        toDataURL: () => 'data:image/jpeg;base64,QUJD'
      };
      return el;
    }
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerCancelGateBtn',
      'closeScannerModalBtn', 'scannerOpenManagerBtn', 'scannerViewManagerBtn', 'scannerBackToScanBtn',
      'scannerVideo', 'scannerCanvas', 'scannerReticle', 'scannerReticleLabel', 'scannerLightHint',
      'scannerCodePill', 'scannerLivePill', 'scannerHudStatus', 'scannerFrameCounter', 'scannerManualResult',
      'scannerHudPrimaryCard', 'scannerHudOnlineStatus', 'scannerDetailsDrawer', 'scannerDetailsSummary',
      'scannerManualInput', 'scannerManualSubmitBtn', 'scannerManagerPacksList', 'scannerPreDownloadAllBtn',
      'scannerWipeBtn', 'scannerCacheFootprint', 'scannerCapsText', 'scannerBatchToggleBtn',
      'scannerSoundToggleBtn', 'scannerGuideToggleBtn', 'scannerBatchTray', 'scannerBatchList',
      'scannerBatchSummary', 'scannerBatchCommitBtn', 'scannerCommitBatchBtn', 'scannerClearBatchBtn',
      'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerTorchBtn', 'scannerSwitchCamBtn',
      'scannerStartCamBtn', 'scannerCamError', 'scannerCamErrorRow',
      'scannerModeBarcodeBtn', 'scannerModeSpineBtn', 'scannerModeCoverBtn', 'scannerSpineOrientBtn',
      'scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', 'scannerCancelSpineOcrBtn',
      'scannerCoverOptInOverlay', 'scannerCoverOptInText', 'scannerEnableCoverBtn', 'scannerCancelCoverBtn',
      'scannerSpineLiveBar', 'scannerSpineLiveText', 'scannerDebugToggleBtn', 'scannerDebugPanel',
      'scannerDebugCanvas', 'scannerDebugText',
      'scannerCoverActionBar', 'scannerSnapCoverBtn', 'scannerSyncCoverIndexBtn', 'scannerCoverIndexSummary',
      'scannerCoverResultsBox', 'scannerCoverSnapImg', 'scannerCoverMatchSummary', 'scannerCoverAddPhotoBtn',
      'scannerCoverCandList', 'scannerShareLensBtn', 'scannerLensInput', 'scannerLensLookupBtn', 'scannerLensHint',
      'scannerViewfinderWrap', 'scannerZoomBtn', 'scannerZoomBar', 'scannerZoomOutBtn',
      'scannerZoomSlider', 'scannerZoomInBtn', 'scannerZoomValue'
    ].forEach((id) => domMap.set(id, makeEl(id)));

    const intervalTimers = new Set();
    let nextTimerId = 1;
    const openedUrls = [];
    const revokedUrls = [];
    const createdDownloads = [];
    const uiBox = {
      console, URL: {
        createObjectURL: () => 'blob:mock-obj',
        revokeObjectURL: (u) => { revokedUrls.push(u); }
      },
      URLSearchParams, TextDecoder, Uint8Array, Uint8ClampedArray, ArrayBuffer, Response, Promise, Map, Set, Math, Date,
      Blob, atob, btoa,
      setTimeout, clearTimeout,
      setInterval: () => { const id = nextTimerId++; intervalTimers.add(id); return id; },
      clearInterval: (id) => { intervalTimers.delete(id); },
      open: (u) => { openedUrls.push(u); },
      Image: class FakeImg {
        set src(s) {
          if (String(s).includes('bad')) { if (this.onerror) this.onerror(); return; }
          if (this.onload) this.onload();
        }
      },
      DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement: (tag) => {
          const el = makeEl('dyn-' + tag, tag);
          if (tag === 'a') createdDownloads.push(el);
          return el;
        },
        getElementById: (id) => domMap.get(id) || null,
        addEventListener() {}
      }
    };
    uiBox.window = uiBox; uiBox.self = uiBox; uiBox.globalThis = uiBox;
    vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), uiBox, { filename: UI_PATH });
    const ui = uiBox.DiskCrate.scannerUI;

    let activeEmbedMode = 'high';
    class CoverMockWorker {
      constructor() { this.onmessage = null; this.onerror = null; }
      terminate() {}
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
        else if (m.type === 'init-cover') {
          if (activeEmbedMode === 'init-err') this.onmessage({ data: { type: 'error', error: 'bad cover model' } });
          else this.onmessage({ data: { type: 'cover-ready', provider: 'wasm', coverEngine: 'mobileclip-s0-fp16' } });
        } else if (m.type === 'embed-cover') {
          if (activeEmbedMode === 'embed-err' || (activeEmbedMode === 'pass2-null' && m.crops.includes('right80'))) {
            this.onerror({ message: 'crash in wasm' });
            return;
          }
          if (activeEmbedMode === 'empty-vec') {
            this.onmessage({ data: { type: 'cover-embedded', requestId: m.requestId, vectors: {}, dims: 0, ms: 1 } });
            return;
          }
          const isIndex = m.crops.length === 3;
          const vecFull = isIndex
            ? new Int8Array([100, 10, 0])
            : activeEmbedMode === 'multi'
              ? new Int8Array([98, 20, 0])
              : activeEmbedMode === 'low'
                ? new Int8Array([0, 0, 120])
                : new Int8Array([100, 10, 0]);
          const vectors = {};
          if (m.crops.includes('full')) vectors.full = vecFull;
          if (m.crops.includes('right80')) vectors.right80 = activeEmbedMode === 'low' ? new Int8Array([0, 0, 120]) : new Int8Array([115, 0, 0]);
          if (m.crops.includes('top75')) vectors.top75 = activeEmbedMode === 'low' ? new Int8Array([0, 0, 120]) : new Int8Array([105, 5, 0]);
          this.onmessage({ data: { type: 'cover-embedded', requestId: m.requestId, vectors, dims: 3, ms: activeEmbedMode === 'low' ? 0 : 12 } });
        }
      }
    }

    const dbRows = new Map();
    const mockDb = {
      async getAllScannerCoverEntries() { return Array.from(dbRows.values()); },
      async putScannerCoverEntry(rec) { dbRows.set(rec.entryKey, rec); return rec; },
      async clearScannerCoverIndex() { dbRows.clear(); return true; }
    };

    let navShareImpl = null;
    let navOnLine = true;
    const addedPhotos = [];
    let resolvedMissing = false;
    let snapOverride = null;
    const manager = scannerManagerMod.createScannerManager({
      baseUrl: 'https://assets.example/scanner/',
      fetchImpl, cachesImpl: caches, storage, db: mockDb
    });
    await manager.downloadRequiredPacks(manifest);

    await ui.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: {
        get onLine() { return navOnLine; },
        mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } },
        canShare: ({ files }) => Boolean(navShareImpl && files && files.length),
        share: (payload) => navShareImpl(payload)
      },
      captureCoverFrame: snapOverride ? undefined : null,
      getIndexableCovers: () => {
        const list = [
          { entryKey: 'hunt:h1|Reg', scope: 'hunt', itemId: 'h1', title: 'Cover A', artist: 'Act A', catNo: 'CAT-A', variantLabel: 'Regular', coverUrl: 'https://img.example/good.png' },
          { entryKey: 'owned:o1|Reg', scope: 'owned', itemId: 'o1', title: 'Cover B', artist: 'Act B', catNo: 'CAT-B', variantLabel: 'Regular', coverUrl: 'https://img.example/bad-fail.png' }
        ];
        if (resolvedMissing) {
          list.push({ entryKey: 'hunt:h2|Reg', scope: 'hunt', itemId: 'h2', title: 'Cover C', artist: 'Act C', catNo: 'CAT-C', variantLabel: 'Regular', coverUrl: 'data:image/png;base64,AA==' });
        }
        return { totalReleases: 3, covers: list, missingReleases: resolvedMissing ? [] : [{ scope: 'hunt', itemId: 'h2' }] };
      },
      resolveCoverForIndex: async () => { resolvedMissing = true; return []; },
      lookupLocalItemById: (scope, itemId) => scope === 'owned'
        ? { status: 'owned', owned: { id: itemId, artist: 'Act B', title: 'Cover B', catNo: 'CAT-B' } }
        : { status: 'hunt', hunt: { id: itemId, artist: 'Act A', title: 'Cover A', regCatNo: 'CAT-A' }, acquired: false },
      lookupExternalRelease: async (parsed) => parsed.kind === 'text' ? [] : [{ artist: 'Aimer', title: 'SCOPE', catNo: 'VVCL-2656' }],
      openAddReleaseWithCover: (cand, code, photo) => addedPhotos.push({ cand, code, photo }),
      showToast() {}
    });

    // Barcode mode started interval; switching via Cover tab button clears intervals & shows opt-in overlay
    assert.equal(intervalTimers.size > 0, true);
    await domMap.get('scannerModeCoverBtn').trigger('click');
    const swRes = await ui.switchScanMode('cover');
    assert.equal(swRes.optInRequired, true);
    assert.equal(intervalTimers.size, 0, 'Cover mode must never run background setInterval');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--cover'), true);
    assert.equal(domMap.get('scannerReticleLabel').textContent, 'TOP · Align Front Cover');

    // Independent Cover zoom persistence
    await domMap.get('scannerZoomInBtn').trigger('click');
    assert.equal(storage.getItem('disk_crate_scanner_zoom_cover'), '1.5');

    // Failed cover download shows error -> then succeeds -> cover-ready
    failCoverDownload = true;
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInText').textContent.includes('500') || domMap.get('scannerCoverOptInOverlay').classList.contains('hidden') === false, true);
    failCoverDownload = false;
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), true);
    assert.ok(domMap.get('scannerHudStatus').textContent.includes('Cover Matcher Ready'));

    // Snap before sync -> empty index prompt
    await domMap.get('scannerSnapCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), false);
    assert.ok(domMap.get('scannerCoverMatchSummary').textContent.includes('Sync Index'));

    // Sync Index via button & concurrent busy guard: resolves missing release, rasterizes blob & data URLs (including failed image -> null & File/Blob check)
    uiBox.File = class MockFile extends Blob {
      constructor(parts, name, opts) { super(parts, opts); this.name = name; }
    };
    const [sync1, syncBusy] = await Promise.all([
      domMap.get('scannerSyncCoverIndexBtn').trigger('click').then(() => ({ triggered: true })),
      ui.syncCoverIndex()
    ]);
    assert.equal(sync1.triggered, true);
    assert.equal(syncBusy.busy, true);
    assert.ok(revokedUrls.includes('blob:mock-obj'));
    const sync2 = await ui.syncCoverIndex({ resolveMissing: false });
    assert.equal(sync2.cached, 2);
    assert.equal(sync2.indexed, 0);

    // Empty vector response in handleSnapCover
    domMap.get('scannerVideo').videoWidth = 640;
    activeEmbedMode = 'empty-vec';
    assert.equal((await ui.handleSnapCover()).ok, false);
    activeEmbedMode = 'high';

    // Put second mock vector in DB including sparse metadata (no artist/title/coverUrl) so 3-crop path exercises fallback markup & empty lookupLocalItemById
    dbRows.set('owned:o1|Reg', {
      entryKey: 'owned:o1|Reg', scope: 'owned', itemId: 'o1', title: '', artist: '', catNo: '',
      variantLabel: '', coverUrl: '', modelVersion: 'mobileclip-s0-fp16',
      vectors: {
        full: scannerDecodersMod.encodeInt8Base64(new Int8Array([95, 30, 0])),
        right80: scannerDecodersMod.encodeInt8Base64(new Int8Array([115, 0, 0])),
        top75: scannerDecodersMod.encodeInt8Base64(new Int8Array([40, 100, 0]))
      }
    });
    await ui.switchScanMode('cover');

    // Low-confidence 3-crop snap
    activeEmbedMode = 'low';
    const lowSnap = await ui.handleSnapCover();
    assert.equal(lowSnap.confidence, 'low');

    // Pass 1 ambiguous -> automatic 2-pass adaptive 3-crop -> click candidate 1 & invalid index 99
    activeEmbedMode = 'multi';
    const snap3Crop = await ui.handleSnapCover();
    assert.equal(snap3Crop.cropsUsed, 3);
    assert.ok(domMap.get('scannerCoverMatchSummary').textContent.includes('3-crop'));
    // Click candidate 1, invalid index 99, & click outside candidate button
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '1' : null) }) }
    });
    assert.ok(domMap.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '99' : null) }) }
    });
    await domMap.get('scannerCoverCandList').trigger('click', { target: {} });

    // Google Lens Share (Web Share w/ File + non-Abort error fallback to desktop + AbortError) & Paste Lookup
    navShareImpl = async (payload) => { assert.equal(payload.files[0].name, 'disk-crate-cover.jpg'); };
    await domMap.get('scannerShareLensBtn').trigger('click');
    delete uiBox.File;
    navShareImpl = async () => { throw new Error('share unsupported'); };
    assert.equal((await ui.handleShareToLens()).method, 'desktop-fallback');
    navShareImpl = async () => { const e = new Error('abort'); e.name = 'AbortError'; throw e; };
    assert.equal((await ui.handleShareToLens()).cancelled, true);
    navShareImpl = null;
    const deskRes = await ui.handleShareToLens();
    assert.equal(deskRes.method, 'desktop-fallback');
    assert.ok(openedUrls.includes('https://lens.google.com/'));

    // Paste: empty via button click, opaque-url, catno, barcode, mbid online, text empty online, offline guard, Enter key
    domMap.get('scannerLensInput').value = '';
    await domMap.get('scannerLensLookupBtn').trigger('click');
    assert.equal(domMap.get('scannerLensHint').classList.contains('hidden'), false);
    domMap.get('scannerLensInput').value = 'https://www.amazon.co.jp/dp/B000001';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'opaque-url');
    assert.equal(domMap.get('scannerLensHint').classList.contains('hidden'), false);
    domMap.get('scannerLensInput').value = 'https://www.cdjapan.co.jp/product/CAT-1001';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'catno');
    domMap.get('scannerLensInput').value = '4988002526055';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'barcode');
    domMap.get('scannerLensInput').value = 'https://music.apple.com/jp/album/scope/1791234567';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'itunes');
    domMap.get('scannerLensInput').value = 'https://musicbrainz.org/release/11111111-1111-4111-8111-111111111111';
    await domMap.get('scannerLensInput').trigger('keydown', { key: 'Enter', preventDefault() {} });
    assert.ok(domMap.get('scannerHudPrimaryCard').innerHTML.includes('Aimer'));
    domMap.get('scannerLensInput').value = 'Unknown Query Text';
    assert.equal((await ui.handleLensPasteLookup()).candidates, 0);
    navOnLine = false;
    assert.equal((await ui.handleLensPasteLookup()).offline, true);
    navOnLine = true;

    // Worker crash on embed-cover + clearHudResult reset
    activeEmbedMode = 'embed-err';
    const crashedSnap = await ui.handleSnapCover();
    assert.equal(crashedSnap.ok, false);
    activeEmbedMode = 'high';
    const clearEvt = { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-clear' ? '1' : null) }) } };
    await domMap.get('scannerManualResult').trigger('click', clearEvt);
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), true);

    // Delete 'cover-embed' in Engine Manager & Wipe resets cover index + cancel button returns to Barcode
    await domMap.get('scannerManagerPacksList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'cover-embed' : null) }) }
    });
    await ui.switchScanMode('cover');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), false);
    await domMap.get('scannerCancelCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), true);
    await domMap.get('scannerWipeBtn').trigger('click');
    assert.equal(dbRows.size, 0);

    // "+ Add with This Photo" closes modal & forwards captured photo data URL
    await ui.handleShareToLens(); // captures frame into lastCoverCapturedDataUrl
    await domMap.get('scannerCoverAddPhotoBtn').trigger('click');
    assert.equal(addedPhotos[0].photo, 'data:image/jpeg;base64,QUJD');
    assert.equal(ui.isOpen(), false);

    // Offline/missing DB/videoWidth=0/unavailable cover-embed pack/worker init error edge guards
    domMap.get('scannerVideo').videoWidth = 0;
    const ui2 = uiBox.DiskCrate.scannerUI.createScannerUI();
    await ui2.open({
      manager: null, fetchImpl: null, cachesImpl: caches, storage, db: null,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: false },
      showToast() {}
    });
    assert.equal((await ui2.switchScanMode('cover')).unavailable, true);
    assert.equal((await ui2.syncCoverIndex()).ok, false);
    assert.equal((await ui2.handleShareToLens()).shared, false);
    assert.equal((await ui2.handleSnapCover()).ok, false);
    domMap.get('scannerVideo').videoWidth = 640;

    // Enable button without manifest & addPhoto without openAddReleaseWithCover callback are safe no-ops
    await ui2.switchScanMode('cover');
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    await domMap.get('scannerCoverAddPhotoBtn').trigger('click');

    // Unavailable cover-embed pack (v3 manifest without cover-embed available) & fallback without lookupLocalItemById
    const v3OnlyManifest = buildScannerManifest(shellWasm);
    const mgrV3 = scannerManagerMod.createScannerManager({
      baseUrl: 'https://assets.example/scanner/',
      fetchImpl: async (u) => String(u).endsWith('/manifest.json') ? new Response(JSON.stringify(v3OnlyManifest), { status: 200 }) : new Response(shellWasm, { status: 200 }),
      cachesImpl: caches, storage, db: mockDb
    });
    const ui3 = uiBox.DiskCrate.scannerUI.createScannerUI();
    await ui3.open({
      manager: mgrV3, cachesImpl: caches, storage, db: mockDb, globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      showToast() {}
    });
    assert.equal((await ui3.switchScanMode('cover')).unavailable, true);

    // Installed cover-embed pack where worker init-cover fires error + sparse fallback paths
    await manager.downloadRequiredPacks(manifest);
    await manager.downloadPack('cover-embed', manifest);
    activeEmbedMode = 'init-err';
    await ui.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      getIndexableCovers: () => ({ totalReleases: 0, covers: [], missingReleases: [] }),
      showToast() {}
    });
    const [errSwitch, errBusy] = await Promise.all([ui.switchScanMode('cover'), ui.switchScanMode('cover')]);
    assert.equal(errSwitch.ok, false);
    assert.equal(errBusy.ok, false);
    assert.equal((await ui.syncCoverIndex()).ok, false);
    activeEmbedMode = 'high';
    await ui.close();

    // High-confidence snap with malformed dataUrl and missing lookupLocalItemById fallback
    dbRows.set('hunt:h1|Reg', {
      entryKey: 'hunt:h1|Reg', scope: 'hunt', itemId: 'h1', modelVersion: 'mobileclip-s0-fp16',
      vectors: { full: scannerDecodersMod.encodeInt8Base64(new Int8Array([100, 10, 0])) }
    });
    await ui3.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      captureCoverFrame: () => ({ width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(220), dataUrl: 'malformed' }),
      showToast() {}
    });
    await ui3.switchScanMode('cover');
    const fallbackSnap = await ui3.handleSnapCover();
    assert.equal(fallbackSnap.ok, true);
    assert.equal((await ui3.handleShareToLens()).method, 'desktop-fallback');
    await ui3.close();

    // Corrupt/empty ORT & cover-embed pack files hit readOrtRuntimeBytes & initCoverInWorkerFromCache missing-file guards
    const missingCoverManifest = buildScannerManifest(shellWasm);
    const fakeReadyMgr = {
      async fetchManifest() { return this._mf; },
      async getPackStatus() { return { ready: true, packs: [{ id: 'cover-embed', available: true, installed: true, dependenciesInstalled: true }] }; },
      async readCachedFileBytes(p) { return p.includes('missing.onnx') ? null : fakeOrtWasm; }
    };
    const uiMissingBytes = uiBox.DiskCrate.scannerUI.createScannerUI();
    fakeReadyMgr._mf = missingCoverManifest;
    await uiMissingBytes.open({
      manager: fakeReadyMgr, cachesImpl: caches, storage, db: mockDb, globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      showToast() {}
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !coverPack
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: { version: '1.18.0', files: [] },
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [{ path: 'cover-embed/missing.onnx', contentType: 'application/octet-stream', bytes: 4, sha256: 'c'.repeat(64) }] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !ort (missing .js/.wasm)
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !coverModelFile
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [{ path: 'cover-embed/missing.onnx', contentType: 'application/octet-stream', bytes: 4, sha256: 'c'.repeat(64) }] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !modelBytes
    // Also exercise Spine initOcrInWorkerFromCache missing-pack / missing-files guards + concurrent handleEnableCoverEmbed
    fakeReadyMgr.getPackStatus = async () => ({ ready: true, packs: [{ id: 'catno-ocr', available: true, installed: true, dependenciesInstalled: true }, { id: 'cover-embed', available: true, installed: true, dependenciesInstalled: true }] });
    fakeReadyMgr._mf = buildScannerManifest(shellWasm);
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // !ocrPack
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      catnoOcrPack: { version: 'ppocr-v4', files: [{ path: 'catno-ocr/ch_PP-OCRv4_det_infer.onnx', contentType: 'a', bytes: 1, sha256: 'a'.repeat(64) }, { path: 'catno-ocr/en_PP-OCRv4_rec_infer.onnx', contentType: 'a', bytes: 1, sha256: 'b'.repeat(64) }, { path: 'catno-ocr/en_dict.txt', contentType: 't', bytes: 1, sha256: 'c'.repeat(64) }] }
    });
    fakeReadyMgr.readCachedFileBytes = async (p) => p.includes('dict') ? null : fakeOrtWasm;
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // loaded.some(!b)
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      catnoOcrPack: { version: 'ppocr-v4', files: [] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // !detFile/recFile/dictFile
    await uiMissingBytes.close();

    // Worker error during syncCoverIndex (emb === null), HTTP 200 image onerror, missing url/global fetch fallback, null canvas ctx, and pass2-null resilience
    uiBox.fetch = fetchImpl;
    const uiSparse = uiBox.DiskCrate.scannerUI.createScannerUI();
    await uiSparse.open({
      manager, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      getIndexableCovers: () => ({
        totalReleases: 0,
        covers: [
          { entryKey: 'sparse:1', scope: 'hunt', itemId: 'sp1', coverUrl: 'data:image/png;base64,AA==' },
          { entryKey: 'badimg:2', scope: 'hunt', itemId: 'sp2', coverUrl: 'https://img.example/bad-fail.png' },
          { entryKey: 'bad200:4', scope: 'hunt', itemId: 'sp4', coverUrl: 'https://img.example/bad-img.png' },
          { entryKey: 'emptyurl:3', scope: 'hunt', itemId: 'sp3', coverUrl: '' }
        ],
        missingReleases: [{ scope: 'hunt', itemId: 'throwMe' }]
      }),
      resolveCoverForIndex: async () => { throw new Error('flaky'); },
      showToast() {}
    });
    await uiSparse.switchScanMode('cover');
    activeEmbedMode = 'empty-vec';
    const sparseSyncRes = await uiSparse.syncCoverIndex();
    assert.equal(sparseSyncRes.failed, 4);
    activeEmbedMode = 'embed-err';
    assert.equal((await uiSparse.syncCoverIndex({ resolveMissing: false })).failed, 4);
    activeEmbedMode = 'pass2-null';
    const pass2FailSnap = await uiSparse.handleSnapCover();
    assert.equal(pass2FailSnap.cropsUsed, 1);
    // canvas.getContext null + non-array DB result + click candidate after clear + no global.open fallback
    const origGetAll = mockDb.getAllScannerCoverEntries;
    mockDb.getAllScannerCoverEntries = async () => null;
    await uiSparse.switchScanMode('cover');
    mockDb.getAllScannerCoverEntries = origGetAll;
    const origOpenFn = uiBox.open;
    delete uiBox.open;
    await uiSparse.handleShareToLens();
    uiBox.open = origOpenFn;
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '0' : null) }) }
    });
    const origScanGetCtx = domMap.get('scannerCanvas').getContext;
    domMap.get('scannerCanvas').getContext = () => null;
    assert.equal((await uiSparse.handleSnapCover()).ok, false);
    domMap.get('scannerCanvas').getContext = origScanGetCtx;

    // Exercise viewfinder zoom buttons/slider, pinch gestures, guide toggle, spine orientation cycle, cancel, and photo-add buttons
    const triggerIfPresent = async (id, type, ev) => {
      const el = domMap.get(id);
      if (el && typeof el.trigger === 'function') await el.trigger(type, ev);
    };
    await triggerIfPresent('scannerZoomOutBtn', 'click');
    await triggerIfPresent('scannerZoomInBtn', 'click');
    if (domMap.get('scannerZoomSlider')) {
      domMap.get('scannerZoomSlider').value = '1.8';
      await triggerIfPresent('scannerZoomSlider', 'input');
    }
    await triggerIfPresent('scannerViewfinderWrap', 'touchend');
    await triggerIfPresent('scannerViewfinderWrap', 'touchstart', { touches: [{ clientX: 0, clientY: 0 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchstart', { touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 40 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchmove', { touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 80 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchmove', { preventDefault() {}, touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 90 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchend');
    await triggerIfPresent('scannerViewfinderWrap', 'touchcancel');
    await triggerIfPresent('scannerGuideToggleBtn', 'click');
    await triggerIfPresent('scannerGuideToggleBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerCancelSpineOcrBtn', 'click');
    await triggerIfPresent('scannerCancelCoverBtn', 'click');
    await triggerIfPresent('scannerCoverCandList', 'click', { target: null });
    await triggerIfPresent('scannerCoverCandList', 'click', { target: { closest: () => null } });
    await triggerIfPresent('scannerCoverAddPhotoBtn', 'click');

    const canvasEl = domMap.get('scannerCanvas');
    const origToDataUrl = canvasEl.toDataURL;
    canvasEl.toDataURL = undefined;
    try {
      await uiSparse.handleSnapCover();
    } finally {
      canvasEl.toDataURL = origToDataUrl;
    }
    await uiSparse.handleShareToLens();
    const pasteEl = domMap.get('scannerLensPasteInput');
    if (pasteEl) {
      pasteEl.value = 'https://music.apple.com/jp/album/test/id555';
      await uiSparse.handleLensPasteLookup();
    }
    await uiSparse.close();
  });

  it('covers spine OCR repair, boilerplate filtering, candidate length caps, and non-digit GS1 check', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const rootDir = typeof __dirname === 'string' ? path.resolve(__dirname, '..') : process.cwd();

    const decPath = path.join(rootDir, 'js', 'scanner-decoders.js');
    const decCode = fs.readFileSync(decPath, 'utf8');
    const decBox = { console };
    decBox.window = decBox;
    decBox.self = decBox;
    decBox.globalThis = decBox;
    vm.runInNewContext(decCode, decBox, { filename: decPath });
    const decoders = decBox.DiskCrate.scannerDecoders;

    assert.equal(decoders.extractSpineCatalogCandidates(null).length, 0);
    assert.equal(decoders.extractSpineCatalogCandidates([]).length, 0);

    const spineCands = decoders.extractSpineCatalogCandidates([
      null,
      { text: 123 },
      { text: '   ' },
      { text: '¥1,200' },
      { text: '1,980' },
      { text: '2024.05.01' },
      { text: '2024' },
      { text: 'COMPACT DISC STEREO' },
      // Prefix digit->letter repair (0->O, 1->I, 5->S, 8->B) + digit repair (O,D,I,L,S,B,Z) + suffix ~num, ~bad, /X
      { text: '0158-ODLSZB~12', score: 0.92, box: { x: 10, y: 10, w: 80, h: 20 } },
      { text: 'OISB-001528~12', score: 0.4, box: { x: 10, y: 40, w: 80, h: 20 } },
      { text: 'AB-IB99~XX', score: 0.8 },
      { text: 'SR-1234/B', score: 0.85 },
      // Western tier B1 > 18 char length cap & single-block JP skip & STOP_TOKEN skip
      { text: 'COMPACT 7 46447 2', score: 0.8 },
      { text: 'SRCL 13050', score: 0.8 },
      { text: 'WXYZ 123456 789012 345', score: 0.8 },
      // Western tier B2 date skip inside longer line, valid formatted EAN skip, kept hyphen num
      { text: 'ITEM 2024-05-01 ITEM 498800-252605-5 ITEM 07599-24200-2', score: 0.85 },
      // Indie tier C filters: no alpha, <2 digits, stop token prefix, too short, kept indie
      { text: '12-3456 AB-1XCD DISC-2024 A-1 K2-001~2', score: 0.75 },
      // Special tilde/dash/middot normalization
      { text: 'VVCL–2656～2・X', score: 0.9 }
    ]);
    assert.ok(spineCands.some((c) => c.code === 'OISB-001528~12'));
    assert.ok(spineCands.some((c) => c.code === 'AB-1899'));
    assert.ok(spineCands.some((c) => c.code === 'SR-1234/B'));
    assert.ok(spineCands.some((c) => c.code === 'K2-001~2'));
    assert.ok(!spineCands.some((c) => c.code === '12-3456'));
    assert.ok(!spineCands.some((c) => c.code === 'AB-1XCD'));
    assert.ok(!spineCands.some((c) => c.code === 'DISC-2024'));

    const q = decoders.createScanBatchQueue();
    const qBad = q.enqueue(null);
    assert.equal(qBad.added, false);
    const qAdd1 = q.enqueue({ code: 'SR-1234', localMatch: null });
    assert.equal(qAdd1.added, true);
    assert.equal(q.enqueue({ code: 'SR-1234' }).reason, 'duplicate');
    assert.equal(q.getEntries().length, 1);
    q.setLookupState('missing', 'resolved', []);
    q.setLookupState(qAdd1.entry.key, 'loading', null);
    q.setLookupState(
      qAdd1.entry.key,
      'resolved',
      [{ catNo: 'SR-1234', catNos: ['SR-1235'], barcode: '4900000000012' }],
      (code) => (code === 'SR-1234' ? { status: 'hunt', hunt: { id: 'h1' } } : { status: 'unknown' }),
      null
    );
    q.enqueue({ code: 'HUNT-DUP', localMatch: { status: 'hunt', hunt: { id: 'h1' } } });
    const ownEnq = q.enqueue({ code: 'OWN-1', localMatch: { status: 'owned', owned: { id: 'o1' } } });
    q.enqueue({ code: 'OWN-DUP', localMatch: { status: 'owned', owned: { id: 'o1' } } });
    q.setLookupState(
      q.enqueue({ code: 'CAND-UP' }).entry.key,
      'resolved',
      [{ catNo: 'X' }],
      null,
      () => ({ status: 'owned', owned: { id: 'o2' } })
    );
    q.selectCandidate('missing', 0);
    q.selectCandidate(qAdd1.entry.key, 0);
    q.selectCandidate(qAdd1.entry.key, 99);
    q.setEntryNotes('missing', 'x');
    q.setEntryNotes(qAdd1.entry.key, null);
    q.setIncludeOwnedDuplicate('missing', true);
    q.setIncludeOwnedDuplicate(ownEnq.entry.key, true);
    assert.equal(q.getSummary().ownedWarnings, 2);
    assert.equal(q.remove('missing'), false);
    assert.equal(q.remove(ownEnq.entry.key), true);
    q.removeMany(null);
    q.clear();

    const wkPath = path.join(rootDir, 'js', 'scanner-worker.js');
    const wkCode = fs.readFileSync(wkPath, 'utf8');
    const wkBox = { console, TextDecoder, TextEncoder, module: { exports: {} } };
    wkBox.exports = wkBox.module.exports;
    wkBox.self = wkBox;
    wkBox.globalThis = wkBox;
    vm.runInNewContext(wkCode, wkBox, { filename: wkPath });
    const wkExports = wkBox.module.exports;
    assert.equal(wkExports.normalizeDecodedBarcode(null).valid, false);
    assert.equal(wkExports.normalizeDecodedBarcode('491234X8').valid, false);
    const detStrip = wkExports.preprocessDetStrip(new Uint8Array(4 * 16), 4, 4);
    assert.equal(ArrayBuffer.isView(detStrip.data), true);
  });
});
