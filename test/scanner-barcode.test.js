'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  dbMod, scannerManagerMod, scannerDecodersMod, scannerWorkerMod,
  DECODERS_PATH, MANAGER_PATH, UI_PATH,
  makeMockCacheStorage, makeMemoryStorage
} = require('./helpers/scanner-harness.js');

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
