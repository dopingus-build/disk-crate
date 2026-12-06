'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  ROOT_DIR, HTML_PATH, LEGACY_HTML_PATH, CSS_PATH,
  SAMPLE_CATALOG_PATH, APP_PATH, deriveStoragePrefix,
  getPresetTestFixtures, readAppHtml, readValidatorSource,
  createElementStub, buildDomElements, createStorage, bootApp,
  makeValidRemoteCatalog, makeRichTestCatalog, makeFakeSyncJwt, makeCacheStorageMock, makeLocalIdb
} = require('./helpers/app-harness.js');

describe('Phase 3a Opt-In Scanner Engine Integration', () => {
  it('keeps scanner runtime at 0 KB until #openScannerBtn, gates WASM download until confirmed, runs worker + manual lookup, and wipes safely without touching Hunt/Owned data', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);
    const scannerWorkerMod = require('../js/scanner-worker.js');

    const requestedUrls = [];
    const cachesImpl = makeCacheStorageMock();
    const workerEvents = { inits: 0, frames: 0, terminated: 0 };
    let failWasmOnce = true;
    let camMode = 'ok';
    let failTorchApply = false;
    let torchCalls = [];
    let camStopCount = 0;

    class MockScannerWorker {
      constructor() {
        this._core = scannerWorkerMod.createScannerWorkerCore();
        this.onmessage = null;
      }
      postMessage(msg) {
        if (msg && msg.type === 'init') workerEvents.inits++;
        if (msg && msg.type === 'frame') workerEvents.frames++;
        Promise.resolve(this._core.handleMessage(msg)).then((reply) => {
          if (reply && typeof this.onmessage === 'function') {
            this.onmessage({ data: reply });
          }
        });
      }
      terminate() {
        workerEvents.terminated++;
      }
    }

    const mockTrack = {
      getCapabilities() { return { torch: true }; },
      async applyConstraints(c) {
        torchCalls.push(c);
        if (failTorchApply) throw new Error('torch locked');
      },
      stop() { camStopCount++; }
    };

    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Scanner Integ Catalog' },
      items: [
        {
          id: 'hunt-scan-01',
          category: 'Game',
          artist: 'Capcom',
          title: 'Breath of Fire III OST',
          regCatNo: 'CPCA-1004',
          catalog: 'CPCA-1004 (通常盤)',
          barcode: '4976219256789',
          kana: 'カ',
          filing: 'Shelf G1',
          price: '¥1,500'
        }
      ]
    };

    const backing = { stores: new Map() };
    const app = await bootApp({
      catalogObject: huntCatalog,
      cachesImpl,
      workerCtor: MockScannerWorker,
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            if (camMode === 'denied') {
              const e = new Error('Permission denied');
              e.name = 'NotAllowedError';
              throw e;
            }
            if (camMode === 'missing') {
              throw new Error('Requested device not found');
            }
            return {
              getTracks: () => [mockTrack],
              getVideoTracks: () => [mockTrack]
            };
          }
        }
      },
      indexedDBImpl: {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              objectStoreNames: { contains: (s) => backing.stores.has(s) },
              createObjectStore: (s, opts) => {
                if (!backing.stores.has(s)) backing.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
                return { indexNames: { contains: () => true }, createIndex: () => {} };
              },
              transaction: (storeName) => {
                const storeMeta = backing.stores.get(storeName);
                const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
                const makeReq = (exec) => {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => { exec(r); });
                  return r;
                };
                tx.objectStore = () => ({
                  get: (k) => makeReq((r) => { r.result = storeMeta.rows.get(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
                  delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
                });
                queueMicrotask(() => {
                  queueMicrotask(() => {
                    if (tx.oncomplete) tx.oncomplete({ target: tx });
                  });
                });
                return tx;
              }
            };
            req.result = dbObj;
            req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
            if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      },
      fetchImpl: async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.endsWith('scanner-assets/v1/manifest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (u.endsWith('scanner-assets/v1/engine-shell.wasm')) {
          if (failWasmOnce) {
            failWasmOnce = false;
            return new Response('err', { status: 500 });
          }
          return new Response(wasmBytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    // Startup: 0 dynamic scanner scripts/CSS and 0 scanner asset network requests
    assert.equal(app.loadedDynamicAssets.length, 0);
    assert.equal(requestedUrls.some((u) => u.includes('scanner')), false);

    // Seed Owned item + mark Hunt checklist item before opening scanner
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'hunt-scan-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 1');
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Owned Scanner Artist');
    await app.inputText('rfTitle', 'Owned Scanner Album');
    await app.inputText('rfCatNo', 'OWN-SCN-9');
    await app.inputText('rfBarcode', '4900000000099');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 0 tracks');

    // Click #openScannerBtn -> lazy-loads scanner JS/CSS + fetches manifest ONLY (0 WASM requests until confirmed!)
    await app.clickElement('openScannerBtn');
    assert.ok(app.loadedDynamicAssets.includes('./css/scanner.css'));
    assert.ok(app.loadedDynamicAssets.includes('./js/scanner-manager.js'));
    assert.ok(app.loadedDynamicAssets.includes('./js/scanner-ui.js'));
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), true);
    assert.equal(app.elements.get('scannerGatePanel').classList.contains('hidden'), false);
    assert.ok(app.elements.get('scannerGateSizeText').textContent.includes('54 B'));
    assert.equal(requestedUrls.some((u) => u.endsWith('engine-shell.wasm')), false);
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), false);

    // Attach mock video & canvas properties for frame sampler + torch testing
    const videoEl = app.elements.get('scannerVideo');
    videoEl.readyState = 4;
    videoEl.videoWidth = 320;
    videoEl.videoHeight = 240;
    videoEl.play = async () => {};
    const canvasEl = app.elements.get('scannerCanvas');
    canvasEl.getContext = () => ({
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(64 * 48 * 4).fill(180) })
    });

    // Gate cancel & open Manager before confirming
    await app.clickElement('scannerCancelGateBtn');
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), false);
    await app.clickElement('openScannerBtn');

    // First confirm hits HTTP 500 -> shows #scannerGateError without opening viewfinder
    await app.clickElement('scannerConfirmDownloadBtn');
    assert.equal(app.elements.get('scannerGateError').classList.contains('hidden'), false);
    assert.match(app.elements.get('scannerGateError').textContent, /HTTP 500/);

    // Second confirm succeeds -> downloads & verifies WASM, opens viewfinder, boots WASM worker & starts camera
    await app.clickElement('scannerConfirmDownloadBtn');
    await app.flush();
    assert.equal(requestedUrls.some((u) => u.endsWith('engine-shell.wasm')), true);
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), true);
    assert.equal(workerEvents.inits, 1);
    assert.equal(app.elements.get('scannerViewfinderPanel').classList.contains('hidden'), false);
    assert.ok(app.elements.get('scannerHudStatus').textContent.includes('ping 301'));

    // Wait briefly so 333ms frame sampler executes at least 1 frame -> updates #scannerFrameCounter & HUD
    await new Promise((r) => setTimeout(r, 380));
    assert.ok(workerEvents.frames >= 1);
    assert.ok(app.elements.get('scannerFrameCounter').textContent.includes('frame'));

    // Exercise Torch toggle (on + failure toast), Guide toggle, & Switch Camera
    await app.clickElement('scannerTorchBtn');
    assert.equal(app.elements.get('scannerTorchBtn').textContent, '⚡ On');
    failTorchApply = true;
    await app.clickElement('scannerTorchBtn');
    assert.equal(app.elements.get('toast').textContent, 'Torch unavailable on this camera');
    failTorchApply = false;
    await app.clickElement('scannerGuideToggleBtn');
    assert.equal(app.elements.get('scannerReticle').classList.contains('scanner-reticle--square'), true);
    await app.clickElement('scannerSwitchCamBtn');

    // Test camera permission denied & missing errors cleanly
    camMode = 'denied';
    await app.clickElement('scannerStartCamBtn');
    assert.match(app.elements.get('scannerCamError').textContent, /permission denied/i);
    camMode = 'missing';
    await app.clickElement('scannerStartCamBtn');
    assert.match(app.elements.get('scannerCamError').textContent, /No live camera detected/i);
    camMode = 'ok';

    // Manual lookup: empty clear, Enter key on Hunt catno, jump to Hunt, Owned jump, and Add unknown code -> Release Form
    await app.inputText('scannerManualInput', '');
    await app.clickElement('scannerManualSubmitBtn');
    assert.equal(app.elements.get('scannerManualResult').classList.contains('hidden'), true);

    await app.inputText('scannerManualInput', 'CPCA-1004');
    await app.pressKey('scannerManualInput', 'Enter');
    assert.ok(app.elements.get('scannerManualResult').innerHTML.includes('On Hunt List'));
    app.elements.get('scannerManualResult').dispatchEvent({
      type: 'click',
      target: {
        closest: () => ({
          getAttribute: (k) => (k === 'data-scanner-jump' ? 'hunt' : k === 'data-target-id' ? 'hunt-scan-01' : null)
        })
      }
    });
    await app.flush();
    assert.equal(app.elements.get('lightboxModal').classList.contains('open'), true);
    await app.clickElement('closeLightboxBtn');

    // Reopen straight into viewfinder, lookup Owned barcode, jump to Owned Crate Flip
    await app.clickElement('openScannerBtn');
    await app.inputText('scannerManualInput', '4900000000099');
    await app.clickElement('scannerManualSubmitBtn');
    assert.ok(app.elements.get('scannerManualResult').innerHTML.includes('Already Owned'));
    app.elements.get('scannerManualResult').dispatchEvent({
      type: 'click',
      target: {
        closest: () => ({
          getAttribute: (k) => (k === 'data-scanner-jump' ? 'owned' : k === 'data-target-id' ? 'own-own-scn-9' : null)
        })
      }
    });
    await app.flush();
    assert.equal(app.elements.get('lightboxModal').classList.contains('open'), true);
    await app.clickElement('closeLightboxBtn');

    // Unknown barcode -> "+ Add to Collection" opens #releaseFormModal prefilled with barcode
    await app.clickElement('openScannerBtn');
    await app.inputText('scannerManualInput', '4988001122334');
    await app.clickElement('scannerManualSubmitBtn');
    app.elements.get('scannerManualResult').dispatchEvent({
      type: 'click',
      target: {
        closest: () => ({
          getAttribute: (k) => (k === 'data-scanner-add' ? '4988001122334' : null)
        })
      }
    });
    await app.flush();
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
    assert.equal(app.elements.get('rfBarcode').value, '4988001122334');
    await app.clickElement('cancelReleaseFormBtn');

    // Engine Manager: per-pack Remove/Download, Back -> gate & viewfinder, Pre-Download, Backdrop/Escape/visibility/pagehide, & Wipe
    await app.clickElement('openScannerBtn');
    await app.clickElement('scannerViewManagerBtn');
    assert.equal(app.elements.get('scannerManagerPanel').classList.contains('hidden'), false);
    const packsListEl = app.elements.get('scannerManagerPacksList');
    packsListEl.dispatchEvent({
      type: 'click',
      target: { getAttribute: (k) => (k === 'data-scanner-del' ? 'engine-shell' : null) }
    });
    await app.flush();
    await app.clickElement('scannerBackToScanBtn');
    assert.equal(app.elements.get('scannerGatePanel').classList.contains('hidden'), false);

    await app.clickElement('scannerOpenManagerBtn');
    packsListEl.dispatchEvent({
      type: 'click',
      target: { getAttribute: (k) => (k === 'data-scanner-dl' ? 'engine-shell' : null) }
    });
    await app.flush();
    await app.clickElement('scannerPreDownloadAllBtn');
    await app.clickElement('scannerBackToScanBtn');
    assert.equal(app.elements.get('scannerViewfinderPanel').classList.contains('hidden'), false);

    // Escape closes; visibilitychange('hidden') pauses camera in place without closing modal; pagehide closes & tears down
    await app.triggerKeydown('Escape');
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), false);
    await app.clickElement('openScannerBtn');
    const stopsBeforeBg = camStopCount;
    await app.triggerVisibilityChange('hidden');
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), true);
    assert.equal(camStopCount > stopsBeforeBg, true);
    assert.equal(app.elements.get('scannerPauseOverlay').classList.contains('hidden'), false);
    app.document.visibilityState = 'visible';
    await app.clickElement('scannerResumeCamBtn');
    assert.equal(app.elements.get('scannerPauseOverlay').classList.contains('hidden'), true);
    await app.triggerPageHide();
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), false);

    // Reopen, Wipe cleanly (2-step confirmation), verify Hunt & Owned data preserved
    await app.clickElement('openScannerBtn');
    await app.clickElement('scannerViewManagerBtn');
    await app.clickElement('scannerWipeBtn');
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), true);
    await app.clickElement('scannerWipeBtn');
    assert.ok(workerEvents.terminated >= 1);
    assert.ok(camStopCount >= 1);
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), false);

    await app.clickElement('closeScannerModalBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 0 tracks');
    await app.clickElement('modeHuntBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 1');
  });
});

describe('Phase 3b Barcode, Spine OCR, Shop-First & Owned Sheet Scanner Integration', () => {
  it('wires Phase 3b lazy scanner-decoders.js, barcode-wasm, live MB/iTunes enrichment, Hunt Mark Acquired, openAddReleaseWithCandidate, and Batch Queue commit', async () => {
    const crypto = require('node:crypto');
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

    const scannerWorkerMod = require('../js/scanner-worker.js');
    const frameQueue = ['4547366611397', '4988002901234'];
    class Phase3bMockWorker {
      constructor() {
        this._core = scannerWorkerMod.createScannerWorkerCore({
          loadZxingFromBytes: async () => ({
            prepareZXingModule: async () => {},
            readBarcodes: async () => {
              const next = frameQueue.shift();
              return next ? [{ text: next }] : [];
            },
            purgeZXingModule: () => {}
          })
        });
        this.onmessage = null;
      }
      postMessage(msg) {
        Promise.resolve(this._core.handleMessage(msg)).then((reply) => {
          if (reply && typeof this.onmessage === 'function') this.onmessage({ data: reply });
        });
      }
      terminate() {}
    }

    const cachesImpl = makeCacheStorageMock();
    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Phase 3b Integ Catalog' },
      items: [
        {
          id: 'h3b-1',
          category: 'Anime',
          artist: 'Hunt Artist',
          title: 'Hunt Disc',
          regCatNo: 'HNT-301',
          catalog: 'HNT-301 (通常盤)',
          barcode: '4988001122333',
          kana: 'ハ',
          filing: 'A1',
          price: '¥1,200'
        }
      ]
    };

    const jwt = makeFakeSyncJwt({ sub: '301', login: 'scanner3b' });
    let batchPutCalls = 0;
    const syncedPayloads = [];
    const backing = { stores: new Map() };
    const idb = {
      open() {
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          const dbObj = {
            objectStoreNames: { contains: (s) => backing.stores.has(s) },
            createObjectStore: (s, opts) => {
              if (!backing.stores.has(s)) backing.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
              return { indexNames: { contains: () => true }, createIndex: () => {} };
            },
            transaction: (storeName) => {
              const storeMeta = backing.stores.get(storeName);
              const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
              const makeReq = (exec) => {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => { exec(r); });
                return r;
              };
              tx.objectStore = () => ({
                get: (k) => makeReq((r) => { r.result = storeMeta.rows.get(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
                delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
                clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
              });
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
              return tx;
            }
          };
          req.result = dbObj;
          req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      }
    };

    const app = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: idb,
      cachesImpl,
      mbTrackMinIntervalMs: 0,
      workerCtor: Phase3bMockWorker,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 15,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities: () => ({}), stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('scanner-assets/v1/manifest.json')) return new Response(JSON.stringify(mf3b), { status: 200 });
        if (u.endsWith('scanner-assets/v1/engine-shell.wasm')) return new Response(shellWasm, { status: 200 });
        if (u.endsWith('zxing-reader.iife.js')) return new Response(fakeJs, { status: 200 });
        if (u.endsWith('zxing_reader.wasm')) return new Response(fakeWasm, { status: 200 });
        if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988002901234')) {
          return new Response(JSON.stringify({ releases: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Live Batch Release', 'artist-credit': [{ name: 'Batch Artist' }] }] }), { status: 200 });
        }
        if (u.includes('musicbrainz.org/ws/2/release/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')) {
          return new Response(JSON.stringify({
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            title: 'Live Batch Release',
            barcode: '4988002901234',
            'artist-credit': [{ name: 'Batch Artist' }],
            'label-info': [{ 'catalog-number': 'BCH-900' }],
            media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Track One', length: 200000 }] }]
          }), { status: 200 });
        }
        if (u.endsWith('/api/status')) return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        if (u.includes('/api/state')) return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        if (u.includes('/api/collection/batch')) {
          batchPutCalls++;
          syncedPayloads.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ ok: true, results: [], syncSeq: batchPutCalls }), { status: 200 });
        }
        if (u.includes('/api/collection')) return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    // Startup loads 0 scanner files
    assert.equal(app.loadedDynamicAssets.length, 0);

    // Seed Owned item in Collection mode, then open Scanner -> Batch Mode defaults ON
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Seed Owner');
    await app.inputText('rfTitle', 'Seed Album');
    await app.inputText('rfCatNo', 'SED-1');
    await app.inputText('rfBarcode', '4547366611397');
    await app.clickElement('saveReleaseFormBtn');
    await app.flush();

    batchPutCalls = 0;
    syncedPayloads.length = 0;

    try {
      await app.clickElement('openScannerBtn');
      assert.ok(app.loadedDynamicAssets.includes('./js/scanner-decoders.js'));
      assert.ok(app.elements.get('scannerGateSizeText').textContent.includes('2 packs'));

      // Confirm download -> downloads engine-shell + barcode-wasm
      await app.clickElement('scannerConfirmDownloadBtn');
      await app.flush();
      assert.ok(app.elements.get('scannerHudStatus').textContent.includes('ZXing Barcode Ready'));

      // Attach video & canvas dims so 333ms sampler fires real pixel frames to Phase3bMockWorker
      const vid = app.elements.get('scannerVideo');
      const cnv = app.elements.get('scannerCanvas');
      vid.readyState = 4;
      vid.videoWidth = 640;
      vid.videoHeight = 480;
      cnv.getContext = () => ({
        drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(210) })
      });

      // Wait for both live frames + MusicBrainz enrichment
      await new Promise((r) => setTimeout(r, 800));
      assert.ok(app.elements.get('scannerBatchSummary').textContent.includes('2 queued'));
      assert.ok(app.elements.get('scannerBatchSummary').textContent.includes('1 already owned'));
      assert.ok(app.elements.get('scannerBatchList').innerHTML.includes('Live Batch Release'));
      assert.ok(app.elements.get('scannerBatchList').innerHTML.includes('1 tracks'));

      // Test HUD 1-click Hunt Mark Acquired via manual Hunt lookup (plus re-lookup when already acquired)
      await app.inputText('scannerManualInput', 'HNT-301');
      await app.clickElement('scannerManualSubmitBtn');
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-acquire' ? 'h3b-1' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();
      assert.ok(app.elements.get('toast').textContent.includes('Marked acquired'));
      assert.equal(app.elements.get('scannerManualResult').innerHTML.includes('data-scanner-acquire'), false);

      // Edit & Add with out-of-range cand index while lastHudCode is Hunt CatNo -> hits null candidate + catNo fallback
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-edit-cand' ? '99' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();
      assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
      assert.equal(app.elements.get('rfCatNo').value, 'HNT-301');
      await app.clickElement('cancelReleaseFormBtn');

      // Test Edit & Add from online candidate ([data-scanner-edit-cand]) on resolved barcode
      await app.clickElement('openScannerBtn');
      await app.inputText('scannerManualInput', '4988002901234');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 40));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-edit-cand' ? '0' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();
      assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
      assert.equal(app.elements.get('rfCatNo').value, 'BCH-900');
      await app.clickElement('cancelReleaseFormBtn');

      // Reopen scanner -> Batch Commit -> Single putOwnedReleasesBatch + ONE scheduled sync!
      await app.clickElement('openScannerBtn');
      await app.clickElement('scannerCommitBatchBtn');
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(app.elements.get('progressBadge').textContent, '2 releases · 1 track');
      assert.equal(batchPutCalls, 1);
      assert.equal(syncedPayloads[0].items.some((u) => u.catNo === 'BCH-900'), true);

      // Queue 2 manual fallback releases and commit multi-item batch ('2 releases' toast + fallback fields)
      await app.inputText('scannerManualInput', '0012345678905');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 25));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue' ? '0012345678905' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.inputText('scannerManualInput', 'MAN-CAT-2');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 25));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue' ? 'MAN-CAT-2' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.clickElement('scannerCommitBatchBtn');
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(app.elements.get('progressBadge').textContent, '4 releases · 1 track');
      assert.ok(app.elements.get('toast').textContent.includes('2 releases'));
    } finally {
      if (app.elements.get('scannerModal')?.classList?.contains('open')) {
        await app.clickElement('closeScannerModalBtn');
      }
    }

    // Exercise remaining js/app.js Phase 3b callbacks via clean Hunt-mode boot
    let capturedOpts = null;
    const huntOptsApp = await bootApp({ catalogObject: huntCatalog, indexedDBImpl: idb });
    huntOptsApp.window.DiskCrate.scannerManager = {};
    huntOptsApp.window.DiskCrate.scannerDecoders = {};
    huntOptsApp.window.DiskCrate.scannerUI = { async open(o) { capturedOpts = o; } };
    await huntOptsApp.clickElement('openScannerBtn');
    const resNull = await capturedOpts.commitScannedBatch(null);
    assert.equal(resNull.ok, false);
    assert.equal(resNull.count, 0);
    const resEmpty = await capturedOpts.commitScannedBatch([]);
    assert.equal(resEmpty.ok, false);
    assert.equal(resEmpty.count, 0);
    const sparseBatchRes = await capturedOpts.commitScannedBatch([
      null,
      { draft: { catNo: ' ', artist: ' ', title: ' ', category: ' ' } }
    ]);
    assert.equal(sparseBatchRes.ok, true);
    assert.equal(sparseBatchRes.records[0].artist, 'Unknown Artist');
    assert.equal(sparseBatchRes.records[1].category, 'Uncategorized');
    assert.equal(capturedOpts.onMarkHuntAcquired(''), false);
    capturedOpts.openAddReleaseWithCandidate(null, '');
    assert.equal(huntOptsApp.elements.get('releaseFormModal').classList.contains('open'), true);
    capturedOpts.openAddReleaseWithCandidate({ artist: 'A', title: 'B' }, '4988002901234');
    assert.equal(huntOptsApp.elements.get('rfBarcode').value, '4988002901234');

    // Edge cases for Shop-First app.js callbacks (covers, Found & Add w/ cand tracks, Quick Add JA/catNo, Hunt slug collision)
    assert.equal(capturedOpts.getLocalCoverUrl('hunt', ''), '');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', 'nonexistent'), '');
    assert.equal((await capturedOpts.foundAndAddHuntItem('missing-hunt-id')).ok, false);
    const candFoundRes = await capturedOpts.foundAndAddHuntItem(
      'h3b-1',
      {
        barcode: '4988002526055',
        editionLabel: 'First Press',
        mbid: '11111111-1111-1111-1111-111111111111',
        tracks: [{ number: 1, title: 'Cand Track' }],
        trackSource: 'itunes'
      },
      '4988002526055'
    );
    assert.equal(candFoundRes.ok, true);
    const quickCatRes = await capturedOpts.quickAddReleaseFromScanner(
      {
        artist: 'Q',
        title: 'QT',
        artistJa: 'キ',
        titleJa: 'タ',
        editionLabel: 'LE',
        category: 'Game',
        tracks: [{ number: 1, title: 'QS1' }],
        trackSource: 'itunes'
      },
      'CAT-QUICK'
    );
    assert.equal(quickCatRes.ok, true);
    assert.equal(quickCatRes.owned.catNo, 'CAT-QUICK');

    const slugRes1 = await capturedOpts.addScannedItemToHunt(
      { artistJa: 'あ', titleJa: 'い', editionLabel: 'SP', category: ' ', tracks: [{ number: 1, title: 'HT1' }] },
      '!@#'
    );
    assert.equal(slugRes1.hunt.id, 'hunt-scan-item');
    const slugRes2 = await capturedOpts.addScannedItemToHunt(
      { artist: 'Collision2', title: 'T2', catNo: '' },
      '###'
    );
    assert.equal(slugRes2.hunt.id, 'hunt-scan-item-2');
    const candFoundNonBc = await capturedOpts.foundAndAddHuntItem('h3b-1', { catNo: 'H3B-1' }, 'NON-BARCODE');
    assert.equal(candFoundNonBc.ok, true);
    const emptyHuntAdd = await capturedOpts.addScannedItemToHunt(null, '');
    assert.equal(emptyHuntAdd.ok, true);

    // CATALOG_META.googleSheetUrl + Hunt item w/ barcode + duplicate Hunt candidate detection
    const metaSheetCatalogObj = {
      schemaVersion: 1,
      meta: { title: 'MetaSheet', googleSheetUrl: 'https://docs.google.com/spreadsheets/d/meta999/edit' },
      items: [{
        id: 'm-1',
        category: 'Game',
        artist: 'MA',
        title: 'MT',
        regCatNo: 'MS-1',
        catalog: 'MS-1',
        barcode: '4900000111222',
        mbid: '11111111-1111-1111-1111-111111111111',
        kana: 'あ',
        filing: 'F',
        price: '¥1'
      }]
    };
    const metaSheetPrefixKeys = require('../js/storage.js').getStorageKeys(metaSheetCatalogObj);
    let metaOpts = null;
    const metaSheetApp = await bootApp({
      catalogObject: metaSheetCatalogObj,
      fetchImpl: async () => new Response('Got it?,Category,Artist,Title,Catalog Number\nFALSE,Game,MA,MT,MS-1', { status: 200 }),
      initialStorage: {
        [metaSheetPrefixKeys.huntAdditionsKey]: JSON.stringify([
          null,
          { id: 'dup-bc', artist: 'MA', title: 'MT', barcode: '4900000111222' },
          { id: 'dup-cat', artist: 'MA', title: 'MT', regCatNo: 'ms-1' },
          { id: 'meta-ok', artist: 'OK', title: 'OKT', regCatNo: 'OK-1', category: '' },
          { id: 'sparse-hunt', artist: '', title: '', category: '', regCatNo: '' }
        ])
      },
      indexedDBImpl: idb
    });
    metaSheetApp.window.DiskCrate.scannerManager = {};
    metaSheetApp.window.DiskCrate.scannerDecoders = {};
    metaSheetApp.window.DiskCrate.scannerUI = { async open(o) { metaOpts = o; } };
    await metaSheetApp.clickElement('openScannerBtn');
    const dupHuntRes = await metaOpts.addScannedItemToHunt({ artist: 'MA', title: 'MT', catNo: 'MS-1' }, '4900000111222');
    assert.equal(dupHuntRes.alreadyExists, true);
    const dupAddedHuntRes = await metaOpts.addScannedItemToHunt({ artist: 'OK', title: 'OKT', catNo: 'OK-1' }, 'OK-1');
    assert.equal(dupAddedHuntRes.alreadyExists, true);
    const foundWithHuntBc = await metaOpts.foundAndAddHuntItem('m-1', null, '4900000111222');
    assert.equal(foundWithHuntBc.ok, true);
    // Re-run foundAndAddHuntItem when ALREADY acquired on Hunt (hits !state.acquiredMap[hunt.id] false branch) + lookupReleaseOnline omitted
    const foundAlreadyAcq = await metaOpts.foundAndAddHuntItem('m-1', null, 'NON-BC');
    assert.equal(foundAlreadyAcq.ok, true);
    // Additional edge cases: existing category, empty fallbackCode + missing cand title/catNo
    const existingCatHunt = await metaOpts.addScannedItemToHunt({ artist: 'GameArt', title: 'GameTit', category: 'Game', catNo: 'GM-2' }, '');
    assert.equal(existingCatHunt.ok, true);
    const barcodeOnlyHunt = await metaOpts.addScannedItemToHunt({ artist: 'BcOnly', barcode: '4900000456456' }, '');
    assert.equal(barcodeOnlyHunt.hunt.title, 'Barcode 4900000456456');
    const quickSparse = await metaOpts.quickAddReleaseFromScanner({ catNo: 'SPARSE-Q' }, '4900000123123');
    assert.equal(quickSparse.ok, true);
    const foundDigitsBc = await metaOpts.foundAndAddHuntItem('meta-ok', { artist: 'CA', title: 'CT' }, '4900000777888');
    assert.equal(foundDigitsBc.ok, true);
    assert.equal(foundDigitsBc.owned.barcode, '4900000777888');
    const quickCatString = await metaOpts.quickAddReleaseFromScanner({ artist: 'Q2', title: 'QT2', catNo: '' }, 'CAT-STRING');
    assert.equal(quickCatString.owned.catNo, 'CAT-STRING');
    const emptyArtHunt = await metaOpts.addScannedItemToHunt({ artist: '', title: '' }, '4900000777999');
    assert.equal(emptyArtHunt.hunt.artist, 'Scanned Artist');
    assert.equal(emptyArtHunt.hunt.title, 'Barcode 4900000777999');
    const wsCatHunt = await metaOpts.addScannedItemToHunt({ artist: 'WArt', title: 'WTit', category: '   ' }, 'W-1');
    assert.equal(wsCatHunt.hunt.category, 'Scanned Hunt');
    const sparseFound = await metaOpts.foundAndAddHuntItem('sparse-hunt', { artist: 'CA', title: 'CT', catNo: 'C-CAT' }, '');
    assert.equal(sparseFound.ok, true);
    const sparseFoundEmpty = await metaOpts.foundAndAddHuntItem('sparse-hunt', {}, '');
    assert.equal(sparseFoundEmpty.ok, true);
    metaOpts.openAddReleaseWithCode('DIRECT-CODE-9');
    metaOpts.onJumpToItem('hunt', 'nonexistent-hunt-id');
    metaOpts.onJumpToItem('owned', 'nonexistent-owned-id');
    assert.equal(metaOpts.lookupCandidateLocally(null, 'X').status, 'unknown');
    assert.equal(metaOpts.lookupCandidateLocally({ catNos: ['', 'MS-1'] }, '4900000111999').status, 'owned');
    assert.equal(metaOpts.lookupCandidateLocally({ mbid: '11111111-1111-1111-1111-111111111111' }, '4900000111998').status, 'owned');
    assert.equal(metaOpts.lookupCandidateLocally({ artist: 'MA', title: 'MT' }, '4900000111997').status, 'owned');

    // Non-Sheet remote JSON URL (getActiveWritableGoogleSheetUrl activeCatalogUrl !== /spreadsheets/d/) + non-array huntAdditions ('{}') + no-IDB quickAdd/foundAndAdd failure paths
    const remoteJsonUrl = 'https://example.com/plain-hunt.json';
    const remoteKeys = require('../js/storage.js').getStorageKeys({ sourceUrl: remoteJsonUrl, meta: huntCatalog.meta, items: huntCatalog.items });
    let remoteOpts = null;
    const remoteJsonApp = await bootApp({
      savedCatalogUrl: remoteJsonUrl,
      fetchImpl: async () => new Response(JSON.stringify(huntCatalog), { status: 200 }),
      initialStorage: { [remoteKeys.huntAdditionsKey]: '{}' }
    });
    remoteJsonApp.window.DiskCrate.scannerManager = {};
    remoteJsonApp.window.DiskCrate.scannerDecoders = {};
    remoteJsonApp.window.DiskCrate.scannerUI = { async open(o) { remoteOpts = o; } };
    await remoteJsonApp.clickElement('openScannerBtn');
    const fallbackQuick = await remoteOpts.quickAddReleaseFromScanner(null, '');
    assert.equal(fallbackQuick.ok, true);
    const fallbackFound = await remoteOpts.foundAndAddHuntItem('h3b-1', null, '');
    assert.equal(fallbackFound.ok, true);
    const nonSheetAddHunt = await remoteOpts.addScannedItemToHunt({ artist: 'PlainArt', title: 'PlainTitle', catNo: 'PLN-1' }, 'PLN-1');
    assert.equal(nonSheetAddHunt.sheetAppended, false);
  });

  it('covers Phase 3b online CatNo->Owned upgrade with duplicate override, iTunes JP HUD fallback, and non-native vs native Engine Manager flows', async () => {
    const crypto = require('node:crypto');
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

    const scannerWorkerMod = require('../js/scanner-worker.js');
    function makeMemIdb() {
      const backing = { stores: new Map() };
      return {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              objectStoreNames: { contains: (s) => backing.stores.has(s) },
              createObjectStore: (s, opts) => {
                if (!backing.stores.has(s)) backing.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
                return { indexNames: { contains: () => true }, createIndex: () => {} };
              },
              transaction: (storeName) => {
                const storeMeta = backing.stores.get(storeName);
                const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
                const makeReq = (exec) => {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => { exec(r); });
                  return r;
                };
                tx.objectStore = () => ({
                  get: (k) => makeReq((r) => { r.result = storeMeta.rows.get(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
                  delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
                  clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
                });
                queueMicrotask(() => {
                  queueMicrotask(() => {
                    if (tx.oncomplete) tx.oncomplete({ target: tx });
                  });
                });
                return tx;
              }
            };
            req.result = dbObj;
            req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
            if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      };
    }

    const frameQueue = ['4988004222221'];
    class Test3bWorker {
      constructor() {
        this._core = scannerWorkerMod.createScannerWorkerCore({
          loadZxingFromBytes: async () => ({
            prepareZXingModule: async () => {},
            readBarcodes: async () => {
              const next = frameQueue.shift();
              return next ? [{ text: next }] : [];
            },
            purgeZXingModule: () => {}
          })
        });
        this.onmessage = null;
      }
      postMessage(msg) {
        Promise.resolve(this._core.handleMessage(msg)).then((reply) => {
          if (reply && typeof this.onmessage === 'function') this.onmessage({ data: reply });
        });
      }
      terminate() {}
    }

    const jwt = makeFakeSyncJwt({ sub: '302', login: 'scanner3b2' });
    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Phase 3b Extra CI' },
      items: [
        { id: 'h-extra-1', category: 'Rock', artist: 'A', title: 'B', regCatNo: 'EXT-100', catalog: 'EXT-100', kana: 'ア', filing: 'A1', price: '¥500' }
      ]
    };
    const syncedBatches = [];
    const nonNativeFetched = [];

    const app = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: makeMemIdb(),
      cachesImpl: makeCacheStorageMock(),
      mbTrackMinIntervalMs: 0,
      workerCtor: Test3bWorker,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 15,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities: () => ({}), stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        nonNativeFetched.push(u);
        if (u.endsWith('scanner-assets/v1/manifest.json')) return new Response(JSON.stringify(mf3b), { status: 200 });
        if (u.endsWith('scanner-assets/v1/engine-shell.wasm')) return new Response(shellWasm, { status: 200 });
        if (u.endsWith('zxing-reader.iife.js')) return new Response(fakeJs, { status: 200 });
        if (u.endsWith('zxing_reader.wasm')) return new Response(fakeWasm, { status: 200 });
        if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988004222221')) {
          return new Response(JSON.stringify({
            releases: [{ id: '42222222-4222-4222-8222-422222222222', title: 'Owned Upgrade Title', 'artist-credit': [{ name: 'Owned Upgrade Artist' }], 'label-info': [{ 'catalog-number': 'OWN-UPG-1' }] }]
          }), { status: 200 });
        }
        if (u.includes('musicbrainz.org/ws/2/release/42222222-4222-4222-8222-422222222222')) {
          return new Response(JSON.stringify({
            id: '42222222-4222-4222-8222-422222222222',
            title: 'Owned Upgrade Title',
            barcode: '4988004222221',
            'artist-credit': [{ name: 'Owned Upgrade Artist' }],
            'label-info': [{ 'catalog-number': 'OWN-UPG-1' }],
            media: []
          }), { status: 200 });
        }
        if (u.includes('musicbrainz.org/ws/2/release/?query=catno%3AITUN-777')) {
          return new Response(JSON.stringify({ releases: [] }), { status: 200 });
        }
        if (u.includes('itunes.apple.com/search') && u.includes('ITUN-777')) {
          return new Response(JSON.stringify({
            results: [{ collectionId: 998877, artistName: 'iTunes JP Artist', collectionName: 'iTunes JP Album', artworkUrl100: 'https://img.example/it/100x100bb.jpg' }]
          }), { status: 200 });
        }
        if (u.includes('itunes.apple.com/lookup') && u.includes('998877')) {
          return new Response(JSON.stringify({
            results: [
              { wrapperType: 'collection', collectionId: 998877, collectionName: 'iTunes JP Album' },
              { wrapperType: 'track', kind: 'song', artistName: 'iTunes JP Artist', trackName: 'iTunes Track A', discNumber: 1, trackNumber: 1, trackTimeMillis: 190000 },
              { wrapperType: 'track', kind: 'song', artistName: 'iTunes JP Artist', trackName: 'iTunes Track B', discNumber: 1, trackNumber: 2, trackTimeMillis: 210000 }
            ]
          }), { status: 200 });
        }
        if (u.endsWith('/api/status')) return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        if (u.includes('/api/state')) return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        if (u.includes('/api/collection/batch')) {
          syncedBatches.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ ok: true, results: [], syncSeq: syncedBatches.length }), { status: 200 });
        }
        if (u.includes('/api/collection')) return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    // Seed Owned release with CatNo ONLY (no barcode)
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Owned Upgrade Artist');
    await app.inputText('rfTitle', 'Owned Upgrade Title');
    await app.inputText('rfCatNo', 'OWN-UPG-1');
    await app.clickElement('saveReleaseFormBtn');
    await app.flush();
    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 0 tracks');
    syncedBatches.length = 0;

    try {
      await app.clickElement('openScannerBtn');
      await app.clickElement('scannerConfirmDownloadBtn');
      await app.flush();

      // Scenario A: Feed barcode 4988004222221 via live worker -> MusicBrainz resolves OWN-UPG-1 -> upgrades batch entry to owned
      const vid = app.elements.get('scannerVideo');
      const cnv = app.elements.get('scannerCanvas');
      vid.readyState = 4;
      vid.videoWidth = 640;
      vid.videoHeight = 480;
      cnv.getContext = () => ({
        drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(210) })
      });

      await new Promise((r) => setTimeout(r, 450));
      assert.ok(app.elements.get('scannerHudOnlineStatus').innerHTML.includes('Already Owned (OWN-UPG-1)'));
      assert.ok(app.elements.get('scannerBatchSummary').textContent.includes('1 already owned'));
      assert.equal(app.elements.get('scannerCommitBatchBtn').disabled, true);
      assert.ok(app.elements.get('scannerCommitBatchBtn').textContent.includes('Add All (0)'));

      // Check Include duplicate -> enables commit button -> commits duplicate cleanly
      app.elements.get('scannerBatchList').dispatchEvent({
        type: 'change',
        target: { checked: true, getAttribute: (k) => (k === 'data-batch-dup' ? 'barcode:4988004222221' : null) },
        preventDefault() {}
      });
      assert.equal(app.elements.get('scannerCommitBatchBtn').disabled, false);
      assert.ok(app.elements.get('scannerCommitBatchBtn').textContent.includes('Add All (1)'));
      await app.clickElement('scannerCommitBatchBtn');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(app.elements.get('progressBadge').textContent, '2 releases · 0 tracks');
      assert.equal(syncedBatches.some((b) => Array.isArray(b.items) && b.items.some((it) => it.catNo === 'OWN-UPG-1' && it.barcode === '4988004222221')), true);

      // Scenario B: iTunes JP fallback for unknown CatNo ITUN-777 + queue candidate + batch commit
      syncedBatches.length = 0;
      await app.inputText('scannerManualInput', 'ITUN-777');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 40));
      const hudHtml = app.elements.get('scannerHudOnlineStatus').innerHTML;
      assert.ok(hudHtml.includes('iTunes JP Album'));
      assert.ok(hudHtml.includes('iTunes Track A'));

      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-queue-cand' ? '0' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      const batchHtml = app.elements.get('scannerBatchList').innerHTML;
      assert.ok(batchHtml.includes('iTunes JP Album'));
      assert.ok(batchHtml.includes('2 tracks'));

      await app.clickElement('scannerCommitBatchBtn');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(app.elements.get('progressBadge').textContent, '3 releases · 2 tracks');
      assert.equal(syncedBatches.some((b) => Array.isArray(b.items) && b.items.some((it) => it.catNo === 'ITUN-777' && Array.isArray(it.tracks) && it.tracks.length === 2)), true);

      // Scenario C (part 1): Non-native Engine Manager partial deletion of barcode-wasm -> Back to Scanner returns to Gate
      await app.clickElement('scannerViewManagerBtn');
      await new Promise((r) => setTimeout(r, 25));
      app.elements.get('scannerManagerPacksList').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'barcode-wasm' : null) }) },
        preventDefault() {}
      });
      await new Promise((r) => setTimeout(r, 25));
      await app.clickElement('scannerBackToScanBtn');
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(app.elements.get('scannerGatePanel').classList.contains('hidden'), false);
      assert.equal(app.elements.get('scannerViewfinderPanel').classList.contains('hidden'), true);
    } finally {
      if (app.elements.get('scannerModal')?.classList?.contains('open')) {
        await app.clickElement('closeScannerModalBtn');
      }
    }

    // Scenario C (part 2): Native BarcodeDetector skips barcode-wasm download & stays in Viewfinder on Back to Scanner
    class NativeDetector {
      static async getSupportedFormats() { return ['ean_13', 'ean_8', 'upc_a']; }
      async detect() { return []; }
    }
    const nativeFetched = [];
    const appNative = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: makeMemIdb(),
      cachesImpl: makeCacheStorageMock(),
      mbTrackMinIntervalMs: 0,
      workerCtor: Test3bWorker,
      barcodeDetectorCtor: NativeDetector,
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities: () => ({}), stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      fetchImpl: async (url) => {
        const u = String(url);
        nativeFetched.push(u);
        if (u.endsWith('scanner-assets/v1/manifest.json')) return new Response(JSON.stringify(mf3b), { status: 200 });
        if (u.endsWith('scanner-assets/v1/engine-shell.wasm')) return new Response(shellWasm, { status: 200 });
        if (u.endsWith('zxing-reader.iife.js') || u.endsWith('zxing_reader.wasm')) {
          throw new Error('Native BarcodeDetector must not fetch barcode-wasm');
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    try {
      await appNative.clickElement('openScannerBtn');
      assert.ok(appNative.elements.get('scannerGateSizeText').textContent.includes('54 B'));
      assert.ok(appNative.elements.get('scannerGateSizeText').textContent.includes('1 pack'));

      await appNative.clickElement('scannerConfirmDownloadBtn');
      await appNative.flush();
      assert.equal(nativeFetched.some((u) => u.endsWith('engine-shell.wasm')), true);
      assert.equal(nativeFetched.some((u) => u.includes('barcode-wasm') || u.includes('zxing')), false);
      assert.equal(nonNativeFetched.some((u) => u.includes('zxing_reader.wasm')), true);

      await appNative.clickElement('scannerViewManagerBtn');
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(appNative.elements.get('scannerCapsText').textContent.includes('Yes (0 MB)'));
      await appNative.clickElement('scannerBackToScanBtn');
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(appNative.elements.get('scannerViewfinderPanel').classList.contains('hidden'), false);
    } finally {
      if (appNative.elements.get('scannerModal')?.classList?.contains('open')) {
        await appNative.clickElement('closeScannerModalBtn');
      }
    }

    // Regression check: background Hunt catalog load during ?mode=collection startup preserves Collection mode, URL param, and user search input
    const reloadRaceIdb = makeMemIdb();
    const raceSeedApp = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: reloadRaceIdb
    });
    await raceSeedApp.clickElement('modeCollectionBtn');
    await raceSeedApp.clickElement('addReleaseBtn');
    await raceSeedApp.inputText('rfArtist', 'Reload Race Artist');
    await raceSeedApp.inputText('rfTitle', 'Owned Reload Target');
    await raceSeedApp.inputText('rfCatNo', 'RACE-1');
    await raceSeedApp.inputText('rfTracksInput', '1. Scanner Overture (3:00)');
    await raceSeedApp.clickElement('saveReleaseFormBtn');

    let resolveRaceCatalogFetch = null;
    const raceApp = await bootApp({
      search: '?mode=collection&catalog=' + encodeURIComponent('https://cdn.example/hunt-slow.json'),
      indexedDBImpl: reloadRaceIdb,
      fetchImpl: async (u) => {
        if (String(u) === 'https://cdn.example/hunt-slow.json') {
          return await new Promise((resolve) => { resolveRaceCatalogFetch = resolve; });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });
    await raceApp.inputText('searchInput', 'Scanner Overture');
    assert.ok(resolveRaceCatalogFetch, 'Expected deferred catalog fetch to be in flight');
    resolveRaceCatalogFetch(new Response(JSON.stringify(huntCatalog), { status: 200 }));
    await raceApp.flush();

    assert.equal(raceApp.elements.get('searchInput').value, 'Scanner Overture');
    assert.equal(raceApp.elements.get('modeCollectionBtn').classList.contains('active'), true);
    assert.ok(raceApp.window.location.search.includes('mode=collection'));
    assert.ok(raceApp.elements.get('albumGrid').innerHTML.includes('Owned Reload Target'));

    // Real-fidelity 4988002526055 ("romanesque" / VICL-36363) live Hunt correlation + (artist + title) fallback
    const romanCatalog = {
      schemaVersion: 1,
      meta: { title: 'Romanesque Correlation Test' },
      items: [
        {
          id: 'cd-10',
          category: 'Anime Themes & Chara',
          artist: 'FictionJunction YUUKA',
          artistJa: 'FictionJunction YUUKA (梶浦由記 / 南里侑香)',
          title: '"romanesque" (El Cazador de la Bruja ED)',
          titleJa: 'romanesque',
          regCatNo: 'VICL-36363',
          catalog: 'VICL-36363 (通常盤)',
          kana: 'フ',
          filing: 'FictionJunction',
          price: '¥250–¥550'
        },
        {
          id: 'cd-99',
          category: 'Rock',
          artist: 'Secondary Code Artist',
          title: 'Secondary Album',
          regCatNo: 'ALT-001',
          catalog: 'ALT-001 (通常盤) / ALT-999 (初回盤)',
          kana: 'ア',
          filing: 'A',
          price: '¥500'
        }
      ]
    };

    const romanFrames = ['4988002526055', '4988002526055'];
    class RomanWorker {
      constructor() {
        this._core = scannerWorkerMod.createScannerWorkerCore({
          loadZxingFromBytes: async () => ({
            prepareZXingModule: async () => {},
            readBarcodes: async () => {
              const next = romanFrames.shift();
              return next ? [{ text: next }] : [];
            },
            purgeZXingModule: () => {}
          })
        });
        this.onmessage = null;
      }
      postMessage(msg) {
        Promise.resolve(this._core.handleMessage(msg)).then((reply) => {
          if (reply && typeof this.onmessage === 'function') this.onmessage({ data: reply });
        });
      }
      terminate() {}
    }

    let romanMbSearchCalls = 0;
    let romanDetailSawLabels = false;
    let romanAltMode = false;
    const romanApp = await bootApp({
      catalogObject: romanCatalog,
      indexedDBImpl: makeMemIdb(),
      cachesImpl: makeCacheStorageMock(),
      mbTrackMinIntervalMs: 0,
      workerCtor: RomanWorker,
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities: () => ({}), stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('scanner-assets/v1/manifest.json')) return new Response(JSON.stringify(mf3b), { status: 200 });
        if (u.endsWith('scanner-assets/v1/engine-shell.wasm')) return new Response(shellWasm, { status: 200 });
        if (u.endsWith('zxing-reader.iife.js')) return new Response(fakeJs, { status: 200 });
        if (u.endsWith('zxing_reader.wasm')) return new Response(fakeWasm, { status: 200 });
        if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988002526055')) {
          romanMbSearchCalls++;
          if (romanMbSearchCalls === 1) {
            return new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'retry-after': '1' } });
          }
          return new Response(JSON.stringify({
            releases: [
              {
                id: '1db160ab-daa7-4a29-8031-599c4441920f',
                title: 'romanesque',
                status: 'Pseudo-Release',
                country: 'JP',
                barcode: '4988002526055',
                'artist-credit': [{ name: 'FictionJunction YUUKA' }],
                'label-info': [{ 'catalog-number': 'VICL-36363' }]
              },
              {
                id: '0ec12de8-78a6-4ea1-b5a5-b5749692cae1',
                title: 'romanesque',
                status: 'Official',
                country: 'JP',
                barcode: '4988002526055',
                'artist-credit': [{ name: 'FictionJunction YUUKA' }],
                'label-info': [{ 'catalog-number': 'VICL-36363' }]
              }
            ]
          }), { status: 200 });
        }
        if (u.includes('/ws/2/release/0ec12de8-78a6-4ea1-b5a5-b5749692cae1')) {
          romanDetailSawLabels = u.includes('+labels');
          return new Response(JSON.stringify({
            id: '0ec12de8-78a6-4ea1-b5a5-b5749692cae1',
            title: 'romanesque',
            media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'romanesque', length: 280000 }] }]
          }), { status: 200 });
        }
        if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988007654328')) {
          return new Response(JSON.stringify({
            releases: [
              {
                id: '99999999-9999-4999-8999-999999999999',
                title: romanAltMode ? 'Secondary Album' : 'romanesque',
                status: 'Official',
                'artist-credit': [{ name: romanAltMode ? 'Secondary Code Artist' : 'FictionJunction YUUKA' }]
              }
            ]
          }), { status: 200 });
        }
        if (u.includes('/ws/2/release/99999999-9999-4999-8999-999999999999')) {
          return new Response(JSON.stringify({
            id: '99999999-9999-4999-8999-999999999999',
            title: romanAltMode ? 'Secondary Album' : 'romanesque',
            'artist-credit': [{ name: romanAltMode ? 'Secondary Code Artist' : 'FictionJunction YUUKA' }],
            media: []
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    try {
      await romanApp.clickElement('openScannerBtn');
      await romanApp.clickElement('scannerConfirmDownloadBtn');
      await romanApp.flush();

      const rVid = romanApp.elements.get('scannerVideo');
      const rCnv = romanApp.elements.get('scannerCanvas');
      rVid.readyState = 4;
      rVid.videoWidth = 640;
      rVid.videoHeight = 480;
      rCnv.getContext = () => ({
        drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(210) })
      });

      await new Promise((r) => setTimeout(r, 750));
      assert.equal(romanDetailSawLabels, true);
      assert.equal(romanMbSearchCalls, 2); // 1 initial 503 + 1 retry -> zero duplicate scan calls
      assert.ok(romanApp.elements.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));
      assert.ok(romanApp.elements.get('scannerHudPrimaryCard').innerHTML.includes('VICL-36363'));

      const searchCallsBeforeAcquire = romanMbSearchCalls;
      romanApp.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-acquire' ? 'cd-10' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await romanApp.flush();
      assert.equal(romanMbSearchCalls, searchCallsBeforeAcquire);
      assert.ok(romanApp.elements.get('toast').textContent.includes('Marked acquired'));
      assert.equal(romanApp.elements.get('progressBadge').textContent, '1 / 2');

      // Secondary catalog# extraction from `catalog` string + (artist + title) fallback without label-info
      await romanApp.inputText('scannerManualInput', 'ALT-999');
      await romanApp.clickElement('scannerManualSubmitBtn');
      assert.ok(romanApp.elements.get('scannerManualResult').innerHTML.includes('Secondary Code Artist'));

      await romanApp.inputText('scannerManualInput', '4988007654328');
      await romanApp.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(romanApp.elements.get('scannerHudPrimaryCard').innerHTML.includes('Artist &amp; Title'));
      assert.ok(romanApp.elements.get('scannerHudPrimaryCard').innerHTML.includes('FictionJunction YUUKA'));
    } finally {
      if (romanApp.elements.get('scannerModal')?.classList?.contains('open')) {
        await romanApp.clickElement('closeScannerModalBtn');
      }
    }
  });

  it('supports Shop-First 1-tap Found & Add, + Collection, local cover thumb, and Option A + Hunt w/ Sheet append + reload persistence', async () => {
    const nodeCrypto = require('node:crypto');
    const wasmBytes = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]);
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      packs: [{
        id: 'engine-shell',
        stage: '3a',
        title: 'Shell',
        description: 'Core',
        required: true,
        available: true,
        totalBytes: 8,
        files: [{ path: 'engine-shell.wasm', bytes: 8, sha256: nodeCrypto.createHash('sha256').update(Buffer.from(wasmBytes)).digest('hex') }]
      }]
    });
    const cachesImpl = makeCacheStorageMock();
    const sheetCatalogUrl = 'https://docs.google.com/spreadsheets/d/huntSheet999/export?format=csv&gid=0';
    const sheetHuntCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,J-Pop,FictionJunction YUUKA,romanesque,VICL-36363,F section,¥300,High,Book Off'
    ].join('\n');

    const { parseGoogleSheetCsv } = require('../js/sheet-adapter.js');
    const parsedHunt = parseGoogleSheetCsv(sheetHuntCsv, { sourceUrl: sheetCatalogUrl });
    const keys = require('../js/storage.js').getStorageKeys({
      sourceUrl: sheetCatalogUrl,
      meta: parsedHunt.catalog.meta,
      items: parsedHunt.catalog.items
    });
    const initialStorage = {
      cd_hunt_sync_token_v1: makeFakeSyncJwt({ login: 'shopper' }),
      [keys.coverCacheKey]: JSON.stringify({
        [parsedHunt.catalog.items[0].id]: {
          variants: [{ url: 'https://covers.example/romanesque-local.jpg', label: 'Cached' }],
          selectedIndex: 0
        }
      }),
      [keys.huntAdditionsKey]: JSON.stringify([
        null,
        { id: parsedHunt.catalog.items[0].id, artist: 'Dup', title: 'Dup', regCatNo: 'VICL-36363' },
        { id: 'hunt-pre-1', category: 'CustomPre', artist: 'Pre Art', title: 'Pre Title', regCatNo: 'PRE-1', tracks: [{ number: 1, title: 'Pre Track' }] },
        { id: 'hunt-barcode-min', artist: 'Min Art', title: 'Min Title', barcode: '4988002111222' }
      ])
    };

    const sheetAppends = [];
    const cloudPushes = [];
    let allowSheetAppend = true;
    class ShopWorker {
      constructor() { this.onmessage = null; }
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready', stage: '3b', engineVersion: 1, ping: 301 } });
      }
      terminate() {}
    }

    const fetchStub = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('engine-shell.wasm')) return new Response(wasmBytes, { status: 200 });
      if (u.includes('manifest.json')) return new Response(manifestJson, { status: 200 });
      if (u === sheetCatalogUrl) return new Response(sheetHuntCsv, { status: 200, headers: { 'content-type': 'text/csv' } });
      if (u === 'https://sync.example/api/state' && String(init.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ user: { id: '9', login: 'shopper' }, updatedAt: 1, state: null }), { status: 200 });
      }
      if (u === 'https://sync.example/api/state' && String(init.method || '').toUpperCase() === 'PUT') {
        cloudPushes.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, updatedAt: Date.now() }), { status: 200 });
      }
      if (u.startsWith('https://sync.example/api/collection?')) {
        return new Response(JSON.stringify({ items: [], deletedIds: [], latestSeq: 0, hasMore: false }), { status: 200 });
      }
      if (u === 'https://sync.example/api/collection/batch') {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({ accepted: body.items.map((x, i) => ({ id: x.id, clientUpdatedAt: x.clientUpdatedAt, syncSeq: i + 1 })), conflicts: [], latestSeq: body.items.length }), { status: 200 });
      }
      if (u === 'https://sync.example/api/collection/sheet-sync' || u === 'https://sync.example/api/collection/sheet-sync-v2') {
        return new Response(JSON.stringify({ ok: true, writtenRows: 1 }), { status: 200 });
      }
      if (u === 'https://sync.example/api/hunt/sheet-append') {
        if (!allowSheetAppend) {
          return new Response(JSON.stringify({ ok: false, error: 'offline' }), { status: 502 });
        }
        const body = JSON.parse(init.body);
        sheetAppends.push(body);
        return new Response(JSON.stringify({ ok: true, appendedRows: 1, tabTitle: 'Sheet1' }), { status: 200 });
      }
      if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988002777777')) {
        return new Response(JSON.stringify({
          releases: [{
            id: '77777777-7777-4777-8777-777777777777',
            title: 'Quick Add Disc',
            status: 'Official',
            country: 'JP',
            barcode: '4988002777777',
            'artist-credit': [{ name: 'Quick Artist' }],
            'label-info': [{ 'catalog-number': 'QKCD-1' }]
          }]
        }), { status: 200 });
      }
      if (u.includes('/ws/2/release/77777777-7777-4777-8777-777777777777')) {
        return new Response(JSON.stringify({
          id: '77777777-7777-4777-8777-777777777777',
          title: 'Quick Add Disc',
          media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Quick Song', length: 200000 }] }]
        }), { status: 200 });
      }
      if (u.includes('musicbrainz.org/ws/2/release/?query=barcode%3A4988002888888')) {
        return new Response(JSON.stringify({
          releases: [{
            id: '88888888-8888-4888-8888-888888888888',
            title: 'Hunt Append Album',
            status: 'Official',
            country: 'JP',
            barcode: '4988002888888',
            'artist-credit': [{ name: 'Hunt Artist' }],
            'label-info': [{ 'catalog-number': 'HNT-888' }]
          }]
        }), { status: 200 });
      }
      if (u.includes('/ws/2/release/88888888-8888-4888-8888-888888888888')) {
        return new Response(JSON.stringify({
          id: '88888888-8888-4888-8888-888888888888',
          title: 'Hunt Append Album',
          media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Hunt Song', length: 180000 }] }]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
    };

    const opts = {
      savedCatalogUrl: sheetCatalogUrl,
      syncApiUrl: 'https://sync.example',
      initialStorage,
      cachesImpl,
      workerCtor: ShopWorker,
      barcodeDetectorCtor: class { async detect() { return []; } },
      extraNavigator: {
        onLine: true,
        mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } }
      },
      fetchImpl: fetchStub
    };

    const app = await bootApp(opts);
    try {
      await app.clickElement('openScannerBtn');
      await app.clickElement('scannerConfirmDownloadBtn');
      await app.flush();

      // 1) Local cover thumb + 1-tap Found & Add on Romanesque (VICL-36363)
      await app.inputText('scannerManualInput', 'VICL-36363');
      await app.clickElement('scannerManualSubmitBtn');
      await app.flush();
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('https://covers.example/romanesque-local.jpg'));
      const huntIdMatch = app.elements.get('scannerHudPrimaryCard').innerHTML.match(/data-scanner-found-add="([^"]+)"/);
      assert.ok(huntIdMatch);

      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? huntIdMatch[1] : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(app.elements.get('scannerModal').classList.contains('open'), true);
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('Already Owned'));

      // 2) 1-tap + Collection on resolved MB candidate (4988002777777)
      await app.inputText('scannerManualInput', '4988002777777');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('Quick Add Disc'));

      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-quick-add' ? '0' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('Already Owned'));

      // 3) 1-tap + Hunt on resolved MB candidate (4988002888888) -> appends Google Sheet + saves local overlay + schedules push
      await app.inputText('scannerManualInput', '4988002888888');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('Hunt Append Album'));

      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt' ? '0' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sheetAppends.length, 1);
      assert.equal(sheetAppends[0].item.regCatNo, 'HNT-888');
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));
      assert.ok((app.localStorage.getItem(keys.huntAdditionsKey) || '').includes('Hunt Append Album'));

      // Duplicate + Hunt guard via direct callback + offline fallback for code-only + Hunt
      allowSheetAppend = false;
      await app.inputText('scannerManualInput', '4988002999999');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 30));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt-code' ? '4988002999999' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));

      // Exercise Found & Add with embedded tracks (hunt-pre-1), duplicate + Hunt guard, and slug collision suffix (-2)
      await app.inputText('scannerManualInput', 'PRE-1');
      await app.clickElement('scannerManualSubmitBtn');
      await app.flush();
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'hunt-pre-1' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 40));

      // Duplicate + Hunt attempt on already-present 4988002999999 + jump from Collection back to Hunt
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-add-hunt-code' ? '4988002999999' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();

      // Found & Add with candidate on Hunt Append Album -> hits cand.tracks / mbid / barcode
      await app.inputText('scannerManualInput', '4988002888888');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 30));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-found-add' ? 'hunt-scan-hnt-888' : k === 'data-cand-idx' ? '0' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await new Promise((r) => setTimeout(r, 30));

      // Unknown jump-back test: lookup 4988002999999 -> Open in Hunt from Collection switches back to Hunt
      await app.clickElement('modeCollectionBtn');
      await app.inputText('scannerManualInput', '4988002999999');
      await app.clickElement('scannerManualSubmitBtn');
      await new Promise((r) => setTimeout(r, 20));
      app.elements.get('scannerManualResult').dispatchEvent({
        type: 'click',
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-jump' ? 'hunt' : k === 'data-target-id' ? 'hunt-scan-4988002999999' : null) }) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();
      if (app.elements.get('lightboxModal').classList.contains('open')) {
        await app.clickElement('closeLightboxBtn');
      }
    } finally {
      if (app.elements.get('scannerModal')?.classList?.contains('open')) {
        await app.clickElement('closeScannerModalBtn');
      }
    }

    // 4) Full reload merges HUNT_ADDITIONS_KEY back into Hunt catalog + corrupt HUNT_ADDITIONS_KEY recovers cleanly
    const persistedStorage = Object.fromEntries(app.localStorage._store);
    const reloaded = await bootApp(Object.assign({}, opts, { initialStorage: persistedStorage }));
    await reloaded.flush();
    assert.ok(reloaded.elements.get('albumGrid').innerHTML.includes('Hunt Append Album'));
    assert.ok(reloaded.elements.get('albumGrid').innerHTML.includes('4988002999999'));

    const corruptApp = await bootApp(Object.assign({}, opts, {
      initialStorage: Object.assign({}, persistedStorage, { [keys.huntAdditionsKey]: '{corrupt' })
    }));
    await corruptApp.flush();
    assert.equal(corruptApp.elements.get('albumGrid').innerHTML.includes('Hunt Append Album'), false);
  });

  it('auto-syncs Owned Collection to Google Sheet 2nd tab, persists resolvedSheetUrl, and syncs prefs across devices', async () => {
    const crypto = require('node:crypto');
    const syncMod = require('../js/sync.js');
    function makeJwt(sub, login) {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ purpose: 'session', sub: String(sub), login: String(login), exp: Math.floor(Date.now() / 1000) + 7200 })).toString('base64url');
      const sig = crypto.createHmac('sha256', 'secret').update(h + '.' + p).digest('base64url');
      return `${h}.${p}.${sig}`;
    }

    const huntSheetUrl = 'https://docs.google.com/spreadsheets/d/autoSheet1/edit';
    const sheetCsv = 'Got it?,Category,Artist,Title,Catalog Number\nFALSE,Rock,Art1,Title1,CAT-1';
    const sharedBacking = { stores: new Map() };
    const idb = makeLocalIdb(sharedBacking);
    const sheetSyncCalls = [];
    const cloudPushes = [];
    let sheetResponseMode = 'created';

    const opts = {
      syncApiUrl: 'https://sync.example',
      savedCatalogUrl: huntSheetUrl,
      initialStorage: {
        [syncMod.SYNC_TOKEN_KEY]: makeJwt('501', 'alice')
      },
      indexedDBImpl: idb,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://docs.google.com/spreadsheets/d/autoSheet1/')) {
          return new Response(sheetCsv, { status: 200 });
        }
        if (u === 'https://sync.example/api/state' && (!init.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ ok: true, state: null, shareUrl: 'https://sync.example/api/share/tok' }), { status: 200 });
        }
        if (u === 'https://sync.example/api/state' && init.method === 'PUT') {
          cloudPushes.push(JSON.parse(init.body || '{}'));
          return new Response(JSON.stringify({ ok: true, updatedAt: Date.now() }), { status: 200 });
        }
        if (u === 'https://sync.example/api/collection') {
          return new Response(JSON.stringify({ ok: true, items: [], hasMore: false, latestSeq: 0 }), { status: 200 });
        }
        if (u === 'https://sync.example/api/collection/batch') {
          const b = JSON.parse(init.body || '{}');
          return new Response(
            JSON.stringify({
              ok: true,
              accepted: b.items.map((x, idx) => ({ id: x.id, syncSeq: idx + 1, clientUpdatedAt: x.clientUpdatedAt })),
              conflicts: [],
              latestSeq: b.items.length
            }),
            { status: 200 }
          );
        }
        if (u === 'https://sync.example/api/collection/sheet-sync' || u === 'https://sync.example/api/collection/sheet-sync-v2') {
          const payload = JSON.parse(init.body || '{}');
          sheetSyncCalls.push(payload);
          if (sheetResponseMode === 'created') {
            sheetResponseMode = 'update';
            return new Response(
              JSON.stringify({
                ok: true,
                writtenRows: 1,
                tabTitle: 'Owned Collection',
                tabGid: '88',
                createdTab: true,
                resolvedSheetUrl: 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88'
              }),
              { status: 200 }
            );
          }
          if (sheetResponseMode === 'update') {
            return new Response(
              JSON.stringify({
                ok: true,
                writtenRows: 1,
                tabTitle: 'Owned Collection',
                tabGid: '88',
                resolvedSheetUrl: 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88'
              }),
              { status: 200 }
            );
          }
          if (sheetResponseMode === 'skipped') {
            return new Response(JSON.stringify({ ok: false, skipped: true, reason: 'service_account_not_configured' }), { status: 200 });
          }
          if (sheetResponseMode === 'error') {
            return new Response(JSON.stringify({ ok: false, error: 'temporary sheet error' }), { status: 502 });
          }
          if (sheetResponseMode === 'paused') {
            return new Response(JSON.stringify({ ok: false, paused: true, resetsAt: '00:00 UTC' }), { status: 503 });
          }
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    };

    const app = await bootApp(opts);
    await new Promise((r) => setTimeout(r, 40));

    // Switch to Collection & add a release -> automatically syncs 2nd tab and persists #gid=88
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Auto Sheet Artist');
    await app.inputText('rfTitle', 'Auto Sheet Album');
    await app.inputText('rfCatNo', 'AUTO-01');
    await app.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(sheetSyncCalls.length, 1);
    assert.equal(sheetSyncCalls[0].autoCreateTab, true);
    assert.equal(sheetSyncCalls[0].tabTitle, 'Owned Collection');
    assert.equal(sheetSyncCalls[0].huntSheetUrl, 'https://docs.google.com/spreadsheets/d/autoSheet1/export?format=csv');
    assert.equal(app.elements.get('ownedSheetUrlInput').value, 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88');
    assert.ok(app.elements.get('ownedSheetAutoSyncHint').textContent.includes('Owned Collection'));

    // Second edit hits update branch (resolvedSheetUrl === ownedSheetUrl) + cloud push carries ownedSheetUrl & autoSyncOwnedSheet
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-auto-01' });
    await app.inputText('rfNotes', 'Second sync');
    await app.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sheetSyncCalls.length, 2);
    assert.equal(sheetSyncCalls[1].googleSheetUrl, 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88');
    assert.ok(cloudPushes.some((p) => p.ownedSheetUrl === 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88' && p.autoSyncOwnedSheet === true));

    // Skipped, error, and paused responses in autoSyncOwnedSheetNow remain non-blocking
    sheetResponseMode = 'skipped';
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-auto-01' });
    await app.inputText('rfNotes', 'Skipped check');
    await app.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(app.elements.get('ownedSheetAutoSyncHint').textContent.includes('service account not configured'));

    sheetResponseMode = 'error';
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-auto-01' });
    await app.inputText('rfNotes', 'Err check');
    await app.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(app.elements.get('ownedSheetAutoSyncHint').textContent.includes('temporary sheet error'));

    // Open Backup modal & toggle Auto-sync off -> stops further automatic sheet-sync calls; manual Sync to Sheet w/ empty input creates/uses Hunt Sheet 2nd tab
    await app.clickElement('collectionBackupBtn');
    const chk = app.elements.get('ownedSheetAutoSyncCheckbox');
    chk.checked = false;
    chk.dispatchEvent({ type: 'change', target: chk, preventDefault() {}, stopPropagation() {} });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('paused'));
    assert.ok(app.elements.get('ownedSheetAutoSyncHint').textContent.includes('Auto-sync off'));

    const callsBeforeDisabled = sheetSyncCalls.length;
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-auto-01' });
    await app.inputText('rfNotes', 'No auto sheet');
    await app.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sheetSyncCalls.length, callsBeforeDisabled);

    // Re-enable auto-sync -> paused (503) response branch + manual Sync to Sheet w/ blank input
    chk.checked = true;
    chk.dispatchEvent({ type: 'change', target: chk, preventDefault() {}, stopPropagation() {} });
    await app.flush();
    sheetResponseMode = 'created';
    await app.inputText('ownedSheetUrlInput', '');
    await app.clickElement('pushOwnedSheetBtn');
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Created "Owned Collection" tab & synced'));

    // Multi-device startup pulls ownedSheetUrl + autoSyncOwnedSheet from cloud user_state
    const device2 = await bootApp({
      search: '?mode=collection',
      syncApiUrl: 'https://sync.example',
      initialStorage: {
        [syncMod.SYNC_TOKEN_KEY]: makeJwt('501', 'alice')
      },
      indexedDBImpl: makeLocalIdb({ stores: new Map() }),
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === 'https://sync.example/api/state' && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              ok: true,
              state: {
                schemaVersion: 1,
                updatedAt: 999999,
                catalogs: {},
                ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88',
                autoSyncOwnedSheet: false
              }
            }),
            { status: 200 }
          );
        }
        if (u === 'https://sync.example/api/collection') {
          return new Response(JSON.stringify({ ok: true, items: [], hasMore: false, latestSeq: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }
    });
    await new Promise((r) => setTimeout(r, 40));
    await device2.clickElement('collectionBackupBtn');
    assert.equal(device2.elements.get('ownedSheetUrlInput').value, 'https://docs.google.com/spreadsheets/d/autoSheet1/edit#gid=88');
    assert.equal(device2.elements.get('ownedSheetAutoSyncCheckbox').checked, false);

    // Old undeployed Worker guard: /api/collection/sheet-sync-v2 returns 404 or /api/status reports ownedSecondTab:false -> blocks same-tab Hunt overwrite safely
    const oldWorkerApp = await bootApp({
      syncApiUrl: 'https://sync.example',
      savedCatalogUrl: huntSheetUrl,
      initialStorage: {
        [syncMod.SYNC_TOKEN_KEY]: makeJwt('501', 'alice')
      },
      indexedDBImpl: makeLocalIdb({ stores: new Map() }),
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://docs.google.com/spreadsheets/d/autoSheet1/')) return new Response(sheetCsv, { status: 200 });
        if (u === 'https://sync.example/api/status') {
          return new Response(JSON.stringify({ ok: true, sheetSync: { configured: true, serviceAccountEmail: 'bot@ex', ownedSecondTab: false } }), { status: 200 });
        }
        if (u === 'https://sync.example/api/state' && (!init.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ ok: true, state: null }), { status: 200 });
        }
        if (u === 'https://sync.example/api/state' && init.method === 'PUT') {
          return new Response(JSON.stringify({ ok: true, updatedAt: Date.now() }), { status: 200 });
        }
        if (u === 'https://sync.example/api/collection') {
          return new Response(JSON.stringify({ ok: true, items: [], hasMore: false, latestSeq: 0 }), { status: 200 });
        }
        if (u === 'https://sync.example/api/collection/batch') {
          const b = JSON.parse(init.body || '{}');
          return new Response(JSON.stringify({ ok: true, accepted: b.items.map((x, idx) => ({ id: x.id, syncSeq: idx + 1, clientUpdatedAt: x.clientUpdatedAt })), conflicts: [], latestSeq: b.items.length }), { status: 200 });
        }
        if (u.includes('/api/collection/sheet-sync')) {
          throw new Error('Must NOT call sheet-sync on same Hunt tab when ownedSecondTab is false!');
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }
    });
    await oldWorkerApp.clickElement('modeCollectionBtn');
    await new Promise((r) => setTimeout(r, 30));
    await oldWorkerApp.clickElement('addReleaseBtn');
    await oldWorkerApp.inputText('rfArtist', 'SafeArt');
    await oldWorkerApp.inputText('rfTitle', 'SafeTit');
    await oldWorkerApp.inputText('rfCatNo', 'SAFE-1');
    await oldWorkerApp.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(oldWorkerApp.elements.get('ownedSheetAutoSyncHint').textContent.includes('wrangler deploy'));
    await oldWorkerApp.clickElement('collectionBackupBtn');
    await oldWorkerApp.inputText('ownedSheetUrlInput', '');
    await oldWorkerApp.clickElement('pushOwnedSheetBtn');
    assert.ok(oldWorkerApp.elements.get('toast').textContent.includes('wrangler deploy'));

    // Also test runtime 404 from /api/collection/sheet-sync-v2 when /api/status didn't report sheetSync
    const v2Missing404App = await bootApp({
      syncApiUrl: 'https://sync.example',
      savedCatalogUrl: huntSheetUrl,
      initialStorage: {
        [syncMod.SYNC_TOKEN_KEY]: makeJwt('501', 'alice')
      },
      indexedDBImpl: makeLocalIdb({ stores: new Map() }),
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://docs.google.com/spreadsheets/d/autoSheet1/')) return new Response(sheetCsv, { status: 200 });
        if (u === 'https://sync.example/api/state' && (!init.method || init.method === 'GET')) return new Response(JSON.stringify({ ok: true, state: null }), { status: 200 });
        if (u === 'https://sync.example/api/state' && init.method === 'PUT') return new Response(JSON.stringify({ ok: true, updatedAt: Date.now() }), { status: 200 });
        if (u === 'https://sync.example/api/collection') return new Response(JSON.stringify({ ok: true, items: [], hasMore: false, latestSeq: 0 }), { status: 200 });
        if (u === 'https://sync.example/api/collection/batch') {
          const b = JSON.parse(init.body || '{}');
          return new Response(JSON.stringify({ ok: true, accepted: b.items.map((x, idx) => ({ id: x.id, syncSeq: idx + 1, clientUpdatedAt: x.clientUpdatedAt })), conflicts: [], latestSeq: b.items.length }), { status: 200 });
        }
        if (u === 'https://sync.example/api/collection/sheet-sync-v2') return new Response('Not found', { status: 404 });
        return new Response(JSON.stringify({}), { status: 200 });
      }
    });
    await v2Missing404App.clickElement('modeCollectionBtn');
    await v2Missing404App.clickElement('addReleaseBtn');
    await v2Missing404App.inputText('rfArtist', 'Safe404Art');
    await v2Missing404App.inputText('rfTitle', 'Safe404Tit');
    await v2Missing404App.inputText('rfCatNo', 'SAFE-404');
    await v2Missing404App.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(v2Missing404App.elements.get('ownedSheetAutoSyncHint').textContent.includes('wrangler deploy'));
    await v2Missing404App.clickElement('collectionBackupBtn');
    await v2Missing404App.inputText('ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/other99/edit');
    await v2Missing404App.clickElement('pushOwnedSheetBtn');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(v2Missing404App.elements.get('toast').textContent.includes('wrangler deploy'));
  });

  it('resolves Already Owned and Hunt barcode covers via mbid CAA, Hunt<->Owned cross-cache, online fallback, and scanner add seeding', async () => {
    const crMod = require('../js/cover-resolver.js');
    const OrigImg = global.Image;
    const prevFetch = global.fetch;
    try {
      // 1) cover-resolver direct mbid CAA lookup + failure fallback
      let acceptDirectMbid = true;
      global.Image = function MockImg() {
        this.onload = null;
        this.onerror = null;
        Object.defineProperty(this, 'src', {
          set(v) {
            queueMicrotask(() => {
              if (String(v).includes('mbid-hit') && acceptDirectMbid && this.onload) {
                this.naturalWidth = 500;
                this.naturalHeight = 500;
                this.onload();
              } else if (this.onerror) {
                this.onerror();
              }
            });
          }
        });
      };
      const directVars = await crMod.tryMusicBrainzCovers({ mbid: 'mbid-hit', regCatNo: 'DIR-1' });
      assert.equal(directVars.length, 1);
      assert.ok(directVars[0].url.includes('mbid-hit/front-500'));
      acceptDirectMbid = false;
      const missDirectVars = await crMod.tryMusicBrainzCovers({ mbid: 'mbid-hit', regCatNo: 'DIR-1' });
      assert.equal(missDirectVars.length, 0);
    } finally {
      global.Image = OrigImg;
      global.fetch = prevFetch;
    }

    // 2) app.js getLocalCoverUrl cross-cache (selectedVariant, customCovers, Hunt->Owned, Owned->Hunt), resolveLocalCover, & seedOwnedCoverFromScanner
    const catalogObj = {
      schemaVersion: 1,
      meta: { title: 'OwnedCoverTest' },
      items: [
        { id: 'h-x', category: 'Game', artist: 'CrossArt', title: 'CrossTit', regCatNo: 'CRS-1', catalog: 'CRS-1', barcode: '4988003000001', kana: 'あ', filing: 'F', price: '¥1', mbid: '11111111-1111-4111-8111-111111111111' },
        { id: 'h-y', category: 'Game', artist: 'HunY', title: 'HunYT', regCatNo: 'HY-1', catalog: 'HY-1', barcode: '4988003000002', kana: 'い', filing: 'F', price: '¥1' },
        { id: 'h-q', category: 'Game', artist: 'QArt', title: 'QTit', regCatNo: 'Q-COV-1', catalog: 'Q-COV-1', kana: 'く', filing: 'F', price: '¥1' }
      ]
    };
    const dbBacking = {
      stores: new Map([
        ['owned_releases', {
          keyPath: 'id',
          rows: new Map([
            ['own-selvar', { id: 'own-selvar', artist: 'SA', title: 'ST', catNo: 'SV-1', selectedVariant: { url: 'https://cov.ex/sel.jpg' }, clientUpdatedAt: 10, deletedAt: null }],
            ['own-cust', { id: 'own-cust', artist: 'CA', title: 'CT', catNo: 'CU-1', customCovers: { variants: [{ url: 'https://cov.ex/cust.jpg', source: 'custom' }], selectedIndex: 0 }, clientUpdatedAt: 10, deletedAt: null }],
            ['own-cross', { id: 'own-cross', artist: 'CrossArt', title: 'CrossTit', catNo: 'CRS-1', barcode: '4988003000001', mbid: '11111111-1111-4111-8111-111111111111', clientUpdatedAt: 10, deletedAt: null }],
            ['own-online', { id: 'own-online', artist: 'OnlArt', title: 'OnlTit', catNo: 'ONL-9', barcode: '4988003000003', clientUpdatedAt: 10, deletedAt: null }]
          ])
        }]
      ])
    };
    const idb = makeLocalIdb(dbBacking);

    let capturedOpts = null;
    const prefixKeys = require('../js/storage.js').getStorageKeys(catalogObj);
    const app = await bootApp({
      catalogObject: catalogObj,
      indexedDBImpl: idb,
      initialStorage: {
        [prefixKeys.coverCacheKey]: JSON.stringify({
          'h-x': { variants: [{ url: 'https://cov.ex/hunt-cross.jpg', source: 'itunes', isRegular: true }], selectedIndex: 0 },
          'h-y': { variants: [{ url: 'https://cov.ex/hunt-seed.jpg', source: 'musicbrainz', isRegular: true }], selectedIndex: 0 }
        })
      },
      imageImpl: function MockCoverImg() {
        this.onload = null;
        this.onerror = null;
        Object.defineProperty(this, 'src', {
          set(v) {
            queueMicrotask(() => {
              if (String(v).includes('resolved-itunes') && this.onload) {
                this.naturalWidth = 300;
                this.naturalHeight = 300;
                this.onload();
              } else if (this.onerror) {
                this.onerror();
              }
            });
          }
        });
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('itunes.apple.com') && u.includes('OnlArt')) {
          return new Response(JSON.stringify({
            results: [{ collectionName: 'OnlTit', artistName: 'OnlArt', artworkUrl100: 'https://cov.ex/resolved-itunes-100x100bb.jpg' }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    app.window.DiskCrate.scannerManager = {};
    app.window.DiskCrate.scannerDecoders = {};
    app.window.DiskCrate.scannerUI = { async open(o) { capturedOpts = o; } };
    await app.clickElement('openScannerBtn');

    // selectedVariant, customCovers, and Hunt->Owned cross-cache
    assert.equal(capturedOpts.getLocalCoverUrl('owned', 'missing-own'), '');
    assert.equal(capturedOpts.getLocalCoverUrl('hunt', 'missing-hunt'), '');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', 'own-selvar'), 'https://cov.ex/sel.jpg');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', 'own-cust'), 'https://cov.ex/cust.jpg');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', 'own-cross'), 'https://cov.ex/hunt-cross.jpg');

    // Online resolveLocalCover for Already Owned resolves from iTunes and caches into collectionCoverCache
    const resolvedOwnedUrl = await capturedOpts.resolveLocalCover('owned', 'own-online');
    assert.ok(resolvedOwnedUrl.includes('resolved-itunes'));
    assert.equal(await capturedOpts.resolveLocalCover('owned', 'own-online'), resolvedOwnedUrl);
    assert.equal(await capturedOpts.resolveLocalCover('owned', 'nope'), '');

    // quickAddReleaseFromScanner & foundAndAddHuntItem seed collectionCoverCache + Owned->Hunt cross-cache lookup
    const qRes = await capturedOpts.quickAddReleaseFromScanner({ artist: 'QArt', title: 'QTit', catNo: 'Q-COV-1', coverUrl: 'https://cov.ex/quick-seeded.jpg' }, '');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', qRes.owned.id), 'https://cov.ex/quick-seeded.jpg');

    const fRes = await capturedOpts.foundAndAddHuntItem('h-y', { catNo: 'HY-1' }, '');
    assert.equal(capturedOpts.getLocalCoverUrl('owned', fRes.owned.id), 'https://cov.ex/hunt-seed.jpg');
    assert.equal(await capturedOpts.resolveLocalCover('hunt', 'h-y'), 'https://cov.ex/hunt-seed.jpg');
    assert.equal(capturedOpts.getLocalCoverUrl('hunt', 'h-q'), 'https://cov.ex/quick-seeded.jpg');
  });

  it('matches slash-suffixed and space-collapsed spine catalog numbers in app lookupCodeLocally and forwards lookupOpts', async () => {
    const dbBacking = {
      stores: new Map([
        ['owned_releases', {
          keyPath: 'id',
          rows: new Map([
            ['own-slash', { id: 'own-slash', artist: 'S', title: 'Slash Album', catNo: 'AKCY-58074/B', clientUpdatedAt: 10, deletedAt: null }],
            ['own-west', { id: 'own-west', artist: 'W', title: 'West Album', catNo: 'CDP 7 46447 2', clientUpdatedAt: 10, deletedAt: null }]
          ])
        }]
      ])
    };
    const seenUrls = [];
    const app = await bootApp({
      catalogObject: {
        schemaVersion: 1,
        meta: { title: 'SpineMatchTest' },
        items: [{ id: 'h-slash', category: 'Game', artist: 'G', title: 'GT', regCatNo: 'CPCA-1043~4', catalog: 'CPCA-1043~4', kana: 'あ', filing: 'F', price: '¥1' }]
      },
      indexedDBImpl: makeLocalIdb(dbBacking),
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    let capturedOpts = null;
    app.window.DiskCrate.scannerManager = {};
    app.window.DiskCrate.scannerDecoders = {};
    app.window.DiskCrate.scannerUI = { async open(o) { capturedOpts = o; } };
    await app.clickElement('openScannerBtn');

    assert.equal(capturedOpts.lookupCodeLocally('AKCY-58074').status, 'owned');
    assert.equal(capturedOpts.lookupCodeLocally('CDP7464472').status, 'owned');
    assert.equal(capturedOpts.lookupCodeLocally('CPCA-1043').status, 'hunt');
    await capturedOpts.lookupReleaseOnline('07599-24200-2', { codeType: 'catno' });
    assert.ok(seenUrls.some((u) => u.includes('catno%3A07599-24200-2')));
  });
});

describe('Phase 3c Local Cover Photo Capture, scanner_cover_index IDB Store & App Callbacks', () => {
  it('upgrades js/db.js to DB_VERSION 3 and performs full scanner_cover_index CRUD in IDB and fallback modes', async () => {
    const dbMod = require('../js/db.js');
    assert.equal(dbMod.DB_VERSION, 3);
    assert.equal(dbMod.STORE_SCANNER_COVER_INDEX, 'scanner_cover_index');

    const stores = new Map();
    const idb = {
      open(_name, ver) {
        assert.equal(ver, 3);
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          const dbObj = {
            objectStoreNames: { contains: (s) => stores.has(s) },
            createObjectStore: (s, opts) => {
              if (!stores.has(s)) stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
              return { indexNames: { contains: () => true }, createIndex: () => {} };
            },
            transaction: (storeName) => {
              const storeMeta = stores.get(storeName);
              const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
              const makeStoreReq = (exec) => {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => { exec(r); if (r.onsuccess) r.onsuccess({ target: r }); });
                return r;
              };
              const api = {
                get: (k) => makeStoreReq((r) => { r.result = storeMeta.rows.get(k); }),
                put: (v) => makeStoreReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], v); r.result = v[storeMeta.keyPath]; }),
                delete: (k) => makeStoreReq(() => { storeMeta.rows.delete(k); }),
                getAll: () => makeStoreReq((r) => { r.result = Array.from(storeMeta.rows.values()); }),
                clear: () => makeStoreReq(() => { storeMeta.rows.clear(); })
              };
              tx.objectStore = () => api;
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
              return tx;
            }
          };
          req.result = dbObj;
          req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      }
    };

    const client = dbMod.createDbClient({ indexedDBImpl: idb });
    assert.equal(await client.getScannerCoverEntry('nonexistent'), null);
    assert.equal(stores.has('scanner_cover_index'), true);
    assert.equal(await client.getScannerCoverEntry(''), null);
    assert.equal(await client.putScannerCoverEntry({}), null);
    assert.equal(await client.deleteScannerCoverEntry(''), false);

    const sampleEntry = { entryKey: 'hunt:s-1|Regular', scope: 'hunt', itemId: 's-1', coverUrl: 'https://img/1.jpg', modelVersion: 'mobileclip-s0-fp16', vectors: { full: 'AA==' } };
    await client.putScannerCoverEntry(sampleEntry);
    assert.equal((await client.getScannerCoverEntry('hunt:s-1|Regular')).itemId, 's-1');
    assert.equal((await client.getAllScannerCoverEntries()).length, 1);
    assert.equal(await client.deleteScannerCoverEntry('hunt:s-1|Regular'), true);
    assert.equal((await client.getAllScannerCoverEntries()).length, 0);
    await client.putScannerCoverEntry(sampleEntry);
    assert.equal(await client.clearScannerCoverIndex(), true);
    assert.equal((await client.getAllScannerCoverEntries()).length, 0);

    // Fallback in-memory mode
    const fb = dbMod.createDbClient({ indexedDBImpl: null });
    await fb.putScannerCoverEntry(sampleEntry);
    assert.equal((await fb.getAllScannerCoverEntries()).length, 1);
    await fb.deleteScannerCoverEntry('hunt:s-1|Regular');
    assert.equal((await fb.getAllScannerCoverEntries()).length, 0);
  });

  it('captures square local cover photos in #releaseFormModal and wires Phase 3c app.js scanner callbacks', async () => {
    const stores = new Map();
    const idb = {
      open() {
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          const dbObj = {
            objectStoreNames: { contains: (s) => stores.has(s) },
            createObjectStore: (s, opts) => {
              if (!stores.has(s)) stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
              return { indexNames: { contains: () => true }, createIndex: () => {} };
            },
            transaction: (storeName) => {
              const storeMeta = stores.get(storeName);
              const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
              const makeStoreReq = (exec) => {
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => { exec(r); if (r.onsuccess) r.onsuccess({ target: r }); });
                return r;
              };
              const api = {
                get: (k) => makeStoreReq((r) => { r.result = storeMeta.rows.get(k); }),
                put: (v) => makeStoreReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], v); r.result = v[storeMeta.keyPath]; }),
                delete: (k) => makeStoreReq(() => { storeMeta.rows.delete(k); }),
                getAll: () => makeStoreReq((r) => { r.result = Array.from(storeMeta.rows.values()); }),
                clear: () => makeStoreReq(() => { storeMeta.rows.clear(); })
              };
              tx.objectStore = () => api;
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
              return tx;
            }
          };
          req.result = dbObj;
          req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      }
    };

    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Phase 3c Integration Catalog' },
      items: [
        { id: 'h3c-1', category: 'Anime', artist: 'Aimer', title: 'SCOPE', catalog: 'VVCL-2656', regCatNo: 'VVCL-2656', kana: 'ア / A', filing: 'File A', price: '¥1500' },
        { id: 'h3c-2', category: 'Game', artist: 'MONACA', title: 'NieR', catalog: 'SQEX-10631', regCatNo: 'SQEX-10631', kana: 'モ / M', filing: 'File M', price: '¥2800' }
      ]
    };

    const fetchMock = async (u) => {
      const s = String(u);
      if (s.includes('musicbrainz.org/ws/2/release/55555555')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: '55555555-5555-4555-8555-555555555555',
            title: 'SCOPE',
            'artist-credit': [{ name: 'Aimer' }],
            'label-info': [{ 'catalog-number': 'VVCL-2656' }],
            media: []
          })
        };
      }
      if (s.includes('musicbrainz.org/ws/2/release/?query=')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            releases: [{ id: '55555555-5555-4555-8555-555555555555', title: 'SCOPE', status: 'Official', 'artist-credit': [{ name: 'Aimer' }], 'label-info': [{ 'catalog-number': 'VVCL-2656' }] }]
          })
        };
      }
      if (s.includes('coverartarchive.org/release/55555555')) {
        return { ok: true, status: 200, json: async () => ({ images: [{ front: true, image: 'https://coverartarchive.org/release/55555555/front.jpg', thumbnails: { large: 'https://coverartarchive.org/release/55555555/front-500' } }] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const app = await bootApp({ catalogObject: huntCatalog, indexedDBImpl: idb, fetchImpl: fetchMock });

    let capturedOpts = null;
    app.window.DiskCrate.scannerManager = {};
    app.window.DiskCrate.scannerDecoders = {};
    app.window.DiskCrate.scannerUI = { async open(o) { capturedOpts = o; } };
    await app.clickElement('openScannerBtn');
    assert.ok(capturedOpts);

    // openAddReleaseWithCover opens #releaseFormModal in Collection mode with attached camera photo & clear/re-upload
    const camDataUrl = 'data:image/jpeg;base64,CAMPHOTO';
    capturedOpts.openAddReleaseWithCover({ artist: 'Indie Circle', title: 'Doujin EP', catNo: 'IND-001' }, '', camDataUrl);
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
    assert.equal(app.elements.get('rfCoverPreviewImg').src, camDataUrl);
    assert.equal(app.elements.get('rfCoverPreviewImg').classList.contains('hidden'), false);
    assert.equal(app.elements.get('rfClearCoverBtn').classList.contains('hidden'), false);

    // Clear cover photo via #rfClearCoverBtn, then simulate file upload (square canvas resize, 0x0 image, and FileReader error)
    await app.clickElement('rfClearCoverBtn');
    assert.equal(app.elements.get('rfCoverPreviewImg').classList.contains('hidden'), true);
    assert.equal(app.elements.get('rfClearCoverBtn').classList.contains('hidden'), true);

    let inputClicked = false;
    const fileInputEl = app.elements.get('rfCoverFileInput');
    fileInputEl.click = () => { inputClicked = true; };
    await app.clickElement('rfCaptureCoverBtn');
    assert.equal(inputClicked, true);

    const origCreateEl = app.document.createElement;
    const origFileReader = app.window.FileReader;
    const origImage = app.window.Image;
    let imgDim = { w: 400, h: 300, fail: false };
    app.document.createElement = (tag) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toDataURL: () => 'data:image/jpeg;base64,RESIZED300'
        };
      }
      return origCreateEl(tag);
    };
    app.window.Image = class TestCoverImg {
      set src(_v) {
        if (imgDim.fail) {
          if (this.onerror) this.onerror(new Error('bad img'));
          return;
        }
        this.naturalWidth = imgDim.w;
        this.naturalHeight = imgDim.h;
        if (this.onload) this.onload();
      }
    };
    app.window.FileReader = class TestCoverFileReader {
      readAsDataURL(file) {
        if (file && file._fail) {
          if (this.onerror) this.onerror(new Error('fail'));
          return;
        }
        this.result = file && file._raw ? file._raw : '';
        if (this.onload) this.onload();
      }
    };

    try {
      // Missing files[0] & empty reader.result & canvas without getContext
      fileInputEl.files = [];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      fileInputEl.files = [{ _raw: '' }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      const origCreateNow = app.document.createElement;
      app.document.createElement = () => ({ getContext: () => null, toDataURL: () => '' });
      fileInputEl.files = [{ _raw: 'data:image/png;base64,NOCANVAS' }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      app.document.createElement = origCreateNow;

      // Missing FileReader API hits safe fallback + image onerror + unreadable file toast
      const frTmp = app.window.FileReader;
      app.window.FileReader = null;
      fileInputEl.files = [{}];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      app.window.FileReader = frTmp;

      // Unreadable file & image onerror show toast
      fileInputEl.files = [{ _fail: true }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      assert.ok(app.elements.get('toast').textContent.includes('Unable to read image file'));

      imgDim = { w: 400, h: 300, fail: true };
      fileInputEl.files = [{ _raw: 'data:image/png;base64,BADIMG' }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      assert.ok(app.elements.get('toast').textContent.includes('Unable to read image file'));

      // 0x0 image resolves raw data URL directly
      imgDim = { w: 0, h: 0, fail: false };
      fileInputEl.files = [{ _raw: 'data:image/png;base64,RAWIMG' }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      assert.equal(app.elements.get('rfCoverPreviewImg').src, 'data:image/png;base64,RAWIMG');

      // Normal rectangular image gets cropped & resized to 300x300 JPEG
      imgDim = { w: 400, h: 300, fail: false };
      fileInputEl.files = [{ _raw: 'data:image/png;base64,RECT' }];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
      assert.equal(app.elements.get('rfCoverPreviewImg').src, 'data:image/jpeg;base64,RESIZED300');
    } finally {
      app.document.createElement = origCreateEl;
      app.window.FileReader = origFileReader;
      app.window.Image = origImage;
    }

    // Save owned release with captured cover -> verify stored with data URL & customCovers; then edit and clear it
    await app.inputText('rfArtist', 'Indie Circle');
    await app.inputText('rfTitle', 'Doujin EP');
    await app.inputText('rfCatNo', 'IND-001');
    await app.clickElement('saveReleaseFormBtn');
    const savedOwned = Array.from(stores.get('owned_releases').rows.values()).find((r) => r.catNo === 'IND-001');
    assert.ok(savedOwned);
    assert.equal(savedOwned.selectedVariant.url, 'data:image/jpeg;base64,RESIZED300');
    assert.equal(savedOwned.customCovers.variants[0].label, 'Local Cover');

    // Replace an existing data:image/ cover while retaining non-data HTTP cover variant
    savedOwned.customCovers = {
      variants: [
        { label: 'Old Photo', url: 'data:image/jpeg;base64,OLD' },
        { label: 'Keep HTTPS', url: 'https://img/keep2.jpg' }
      ],
      selectedIndex: 0
    };
    stores.get('owned_releases').rows.set(savedOwned.id, savedOwned);
    app.triggerDocumentClick('edit-owned', { 'data-id': savedOwned.id });
    await app.flush();
    app.window.FileReader = class ReplaceReader {
      readAsDataURL() { this.result = 'data:image/png;base64,NEW2'; if (this.onload) this.onload(); }
    };
    app.window.Image = class ReplaceImg {
      set src(_v) { this.naturalWidth = 0; this.naturalHeight = 0; if (this.onload) this.onload(); }
    };
    try {
      fileInputEl.files = [{}];
      fileInputEl.dispatchEvent({ type: 'change', target: fileInputEl });
      await app.flush();
    } finally {
      app.window.FileReader = origFileReader;
      app.window.Image = origImage;
    }
    await app.clickElement('saveReleaseFormBtn');
    const replacedOwned = Array.from(stores.get('owned_releases').rows.values()).find((r) => r.catNo === 'IND-001');
    assert.ok(replacedOwned.customCovers.variants.some((v) => v.url === 'https://img/keep2.jpg'));
    assert.ok(replacedOwned.customCovers.variants.some((v) => v.url === 'data:image/png;base64,NEW2'));

    // Re-open release form with an HTTPS variant alongside the local photo -> clearing keeps HTTPS variant
    replacedOwned.customCovers.variants = replacedOwned.customCovers.variants
      .filter((v) => v.url !== 'https://img/keep2.jpg')
      .concat([{ label: 'Web Art', url: 'https://img/kept.jpg', source: 'custom', isRegular: true }]);
    stores.get('owned_releases').rows.set(replacedOwned.id, replacedOwned);
    app.triggerDocumentClick('edit-owned', { 'data-id': replacedOwned.id });
    await app.flush();
    assert.equal(app.elements.get('rfCoverPreviewImg').src, 'data:image/png;base64,NEW2');
    await app.clickElement('rfClearCoverBtn');
    await app.clickElement('saveReleaseFormBtn');
    const clearedOwned = Array.from(stores.get('owned_releases').rows.values()).find((r) => r.catNo === 'IND-001');
    assert.equal(clearedOwned.selectedVariant.url, 'https://img/kept.jpg');
    assert.equal(clearedOwned.customCovers.variants.length, 1);

    // Clear all owned variants case too
    app.triggerDocumentClick('edit-owned', { 'data-id': savedOwned.id });
    await app.flush();
    capturedOpts.openAddReleaseWithCover(null, 'IND-CLEAR', 'data:image/jpeg;base64,TEMP');
    await app.inputText('rfArtist', 'A3');
    await app.inputText('rfTitle', 'T3');
    await app.inputText('rfCatNo', 'IND-CLEAR');
    await app.clickElement('saveReleaseFormBtn');
    const clrRec = Array.from(stores.get('owned_releases').rows.values()).find((r) => r.catNo === 'IND-CLEAR');
    app.triggerDocumentClick('edit-owned', { 'data-id': clrRec.id });
    await app.flush();
    await app.clickElement('rfClearCoverBtn');
    await app.clickElement('saveReleaseFormBtn');

    // Save again with local cover + ensure openAddReleaseWithCover works from Hunt mode & sparse/dup variants get deduped
    await app.clickElement('modeHuntBtn');
    capturedOpts.openAddReleaseWithCover(null, 'IND-002', 'data:image/jpeg;base64,KEEPME');
    await app.inputText('rfArtist', 'Indie Circle 2');
    await app.inputText('rfTitle', 'Doujin 2');
    await app.inputText('rfCatNo', 'IND-002');
    await app.clickElement('saveReleaseFormBtn');
    const rec2 = Array.from(stores.get('owned_releases').rows.values()).find((r) => r.catNo === 'IND-002');
    rec2.title = ''; rec2.artist = ''; rec2.catNo = '';
    rec2.customCovers.variants.push({ url: '' }, { url: 'data:image/jpeg;base64,KEEPME' });
    stores.get('owned_releases').rows.set(rec2.id, rec2);

    // Test Phase 3c callbacks: getIndexableCovers, resolveCoverForIndex, lookupExternalRelease, lookupLocalItemById
    const snap1 = capturedOpts.getIndexableCovers();
    assert.equal(snap1.totalReleases, 5);
    assert.ok(snap1.covers.some((c) => c.itemId && c.coverUrl === 'data:image/jpeg;base64,KEEPME'));
    assert.equal(snap1.missingReleases.length >= 2, true);

    const resolvedHunt = await capturedOpts.resolveCoverForIndex('hunt', 'h3c-1');
    assert.ok(Array.isArray(resolvedHunt));
    const resolvedOwnedWeb = await capturedOpts.resolveCoverForIndex('owned', clearedOwned.id);
    assert.equal(resolvedOwnedWeb[0].coverUrl, 'https://img/kept.jpg');

    const extMb = await capturedOpts.lookupExternalRelease({ kind: 'mbid', mbid: '55555555-5555-4555-8555-555555555555' });
    assert.equal(extMb.length, 1);
    assert.equal(extMb[0].catNo, 'VVCL-2656');
    const origTr = app.window.DiskCrate.trackResolver.lookupExternalReleaseReference;
    app.window.DiskCrate.trackResolver.lookupExternalReleaseReference = null;
    assert.equal((await capturedOpts.lookupExternalRelease({ kind: 'text', query: 'x' })).length, 0);
    app.window.DiskCrate.trackResolver.lookupExternalReleaseReference = origTr;

    assert.equal(capturedOpts.lookupLocalItemById('hunt', 'h3c-1').status, 'hunt');
    assert.equal(capturedOpts.lookupLocalItemById('hunt', 'missing').status, 'unknown');
    assert.equal(capturedOpts.lookupLocalItemById('owned', savedOwned.id).status, 'owned');
    assert.equal(capturedOpts.lookupLocalItemById('owned', 'missing').status, 'unknown');

    const dbApi = app.window.DiskCrate.db;
    assert.equal(await dbApi.getOwnedRelease(''), null);
    assert.equal((await dbApi.putOwnedReleasesBatch(null)).length, 0);
    assert.equal(await dbApi.getSyncMeta(''), null);
    assert.equal(await dbApi.putSyncMeta('', { a: 1 }), null);
    assert.equal(await dbApi.deleteSyncMeta(''), false);
  });
});
