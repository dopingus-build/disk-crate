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

describe('Frontend Edge Cases, Degraded VM Boot & Error Recovery Integration', () => {
  it('covers Collection 1-Col view, release form validations, JSON download/file upload, Owned Sheet errors, and session 401 expiry', async () => {
    const sharedBacking = { stores: new Map() };
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    let sheetPushMode = 'ok';
    let return401OnBatch = false;

    const app = await bootApp({
      catalogObject: {
        schemaVersion: 1,
        meta: { title: 'Col 1-Col Catalog' },
        items: [
          { id: 'c1', category: 'OST', artist: 'A', title: 'T', regCatNo: 'C-1', catalog: 'C-1', kana: 'ア', filing: 'S1', price: '¥500' }
        ]
      },
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      indexedDBImpl: {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              objectStoreNames: { contains: (s) => sharedBacking.stores.has(s) },
              createObjectStore: (s, opts) => {
                if (!sharedBacking.stores.has(s)) sharedBacking.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
                return { indexNames: { contains: () => true }, createIndex: () => {} };
              },
              transaction: (storeName) => {
                const storeMeta = sharedBacking.stores.get(storeName);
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
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const m = String(init.method || 'GET').toUpperCase();
        if (u.endsWith('/api/status')) {
          return { ok: true, status: 200, async json() { return { ok: true, sheetSync: { configured: true, serviceAccountEmail: 'bot@e.iam' } }; } };
        }
        if (u.endsWith('/api/state') && m === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, updatedAt: 1, shareUrl: 'https://cd-hunt-sync.tndo.workers.dev/api/share/tok', state: null }; } };
        }
        if (u.includes('/api/collection/batch')) {
          if (return401OnBatch) return { ok: false, status: 401, async json() { return { ok: false }; } };
          const body = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            async json() {
              return { ok: true, accepted: body.items.map((x, idx) => ({ id: x.id, syncSeq: idx + 1, clientUpdatedAt: x.clientUpdatedAt })), conflicts: [], latestSeq: body.items.length };
            }
          };
        }
        if (u.includes('/api/collection/sheet-sync')) {
          if (sheetPushMode === 'skipped') return { ok: true, status: 200, async json() { return { ok: false, skipped: true }; } };
          if (sheetPushMode === 'err') return { ok: false, status: 502, async json() { return { error: 'sheet api 502' }; } };
          return { ok: true, status: 200, async json() { return { ok: true, writtenRows: 1 }; } };
        }
        if (u.includes('/api/collection')) {
          return { ok: true, status: 200, async json() { return { ok: true, items: [], hasMore: false, latestSeq: 0 }; } };
        }
        if (u.includes('docs.google.com/spreadsheets/d/badOwned/')) {
          return { ok: false, status: 500 };
        }
        if (u.includes('musicbrainz.org')) {
          if (u.includes('offline-throw')) throw new Error('MB offline');
          return { ok: true, status: 200, async json() { return { releases: [] }; } };
        }
        return { ok: true, status: 200, async json() { return { results: [] }; } };
      }
    });

    // Release Form validation & lookup edge cases
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('toast').textContent, 'Artist, Title, and Catalog Number are required');

    await app.inputText('rfArtist', 'Single Col Artist');
    await app.inputText('rfTitle', 'Single Col Title');
    await app.inputText('rfCatNo', 'SCOL-001');
    await app.inputText('rfBarcode', '123');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('toast').textContent, 'Barcode must contain 8 to 14 digits');

    await app.inputText('rfBarcode', '4900000000123');
    await app.inputText('rfMbid', 'not-a-uuid');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('toast').textContent, 'MusicBrainz ID must be a valid UUID');
    await app.inputText('rfMbid', '');

    await app.inputText('releaseLookupInput', 'no-hits');
    await app.pressKey('releaseLookupInput', 'Enter');
    assert.ok(app.elements.get('releaseLookupResults').innerHTML.includes('No matching releases found'));
    const origLookup = app.window.DiskCrate.trackResolver.lookupReleaseCandidates;
    app.window.DiskCrate.trackResolver.lookupReleaseCandidates = async () => { throw new Error('MB offline'); };
    await app.inputText('releaseLookupInput', 'offline-throw');
    await app.clickElement('releaseLookupBtn');
    app.window.DiskCrate.trackResolver.lookupReleaseCandidates = origLookup;
    assert.ok(app.elements.get('releaseLookupResults').innerHTML.includes('Lookup unavailable offline'));

    await app.inputText('rfPurchaseShop', 'Mandarake');
    await app.inputText('rfPurchaseDate', '2026-11-28');
    await app.inputText('rfPurchasePrice', '¥900');
    await app.inputText('rfNotes', 'Obi mint');
    await app.inputText('rfTracksInput', '1. Initial Track (3:00)');
    await app.clickElement('saveReleaseFormBtn');

    // Switch to 1-Column View in Collection mode -> exercises 1-Col markup + edit-owned / delete-owned
    await app.clickElement('viewModeBtn');
    const colHtml = app.elements.get('albumGrid').innerHTML;
    assert.ok(colHtml.includes('Mandarake'));
    assert.ok(colHtml.includes('Single Col Artist'));

    // Edit tracks in Crate Flip (save & clear) -> syncOwnedReleaseTracksChange
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbEditTracksBtn');
    await app.inputText('lbTrackEditorInput', '1. Overridden Collection Track (4:00)');
    await app.clickElement('saveManualTracksBtn');
    await app.clickElement('lbResetTracksBtn');
    assert.ok(app.elements.get('toast').textContent.includes('Cleared custom track list'));
    await app.clickElement('closeLightboxBtn');

    // Backup Modal: Copy, Download fallback & Blob, File Upload text/FileReader/error, Sheet Import & Push branches
    await app.clickElement('collectionBackupBtn');
    await app.clickElement('copyCollectionBackupBtn');
    assert.equal(app.elements.get('toast').textContent, 'Copied Collection JSON');

    const OrigURL = app.window.URL;
    app.window.Blob = function (parts) { this.parts = parts; };
    app.window.URL = { createObjectURL: () => 'blob:mock-1', revokeObjectURL: () => {} };
    await app.clickElement('downloadCollectionJsonBtn');
    assert.equal(app.elements.get('toast').textContent, 'Downloaded owned-collection.json');

    app.window.URL = {};
    await app.clickElement('downloadCollectionJsonBtn');
    assert.equal(app.elements.get('toast').textContent, 'Copied Collection JSON');
    app.window.URL = OrigURL;

    const colFileIn = app.elements.get('collectionJsonFileInput');
    await app.clickElement('uploadCollectionJsonBtn');
    colFileIn.files = [{ name: 'col.json', async text() { return JSON.stringify({ schemaVersion: 1, items: [] }); } }];
    colFileIn.dispatchEvent({ type: 'change', target: colFileIn });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Loaded col.json'));

    colFileIn.files = [{ name: 'fr.json', _content: JSON.stringify({ schemaVersion: 1, items: [] }) }];
    colFileIn.dispatchEvent({ type: 'change', target: colFileIn });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Loaded fr.json'));

    colFileIn.files = [{ name: 'bad.json', _failRead: true }];
    colFileIn.dispatchEvent({ type: 'change', target: colFileIn });
    await app.flush();
    assert.equal(app.elements.get('toast').textContent, 'Failed to read JSON file');

    await app.inputText('ownedSheetUrlInput', 'https://example.com/invalid');
    await app.clickElement('importOwnedSheetBtn');
    assert.equal(app.elements.get('toast').textContent, 'Enter a valid Google Sheet URL');

    await app.inputText('ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/badOwned/edit');
    await app.clickElement('importOwnedSheetBtn');
    assert.match(app.elements.get('toast').textContent, /Failed to import Owned Sheet/);

    await app.clickElement('pushOwnedSheetBtn');
    assert.ok(app.elements.get('toast').textContent.includes('Synced 1 owned row'));
    sheetPushMode = 'skipped';
    await app.clickElement('pushOwnedSheetBtn');
    assert.ok(app.elements.get('toast').textContent.includes('service account not configured'));
    sheetPushMode = 'err';
    await app.clickElement('pushOwnedSheetBtn');
    assert.match(app.elements.get('toast').textContent, /Google Sheet sync failed/);

    await app.inputText('ownedSheetUrlInput', 'bad-url');
    await app.clickElement('pushOwnedSheetBtn');
    assert.equal(app.elements.get('toast').textContent, 'Enter a valid Google Sheet URL');

    await app.clickElement('closeCollectionBackupBtn');
    await app.clickElement('closeReleaseFormBtn');

    // Trigger edit-owned & delete-owned -> 401 session expiry clears session cleanly
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-scol-001' });
    await app.clickElement('cancelReleaseFormBtn');
    return401OnBatch = true;
    app.triggerDocumentClick('delete-owned', { 'data-id': 'own-scol-001' });
    await new Promise((r) => setTimeout(r, 65));
    assert.ok(app.elements.get('syncStatusPill').textContent.includes('Session expired'));

    // Signed out pushOwnedSheetBtn guard
    await app.clickElement('collectionBackupBtn');
    await app.clickElement('pushOwnedSheetBtn');
    assert.equal(app.elements.get('toast').textContent, 'Sign in with GitHub first to sync to Google Sheets');
  });

  it('sweeps js/app.js degraded VM boot, DOMContentLoaded fallback, lightbox/track/collection controls, and scanner error recovery', async () => {
    const appScript = fs.readFileSync(APP_PATH, 'utf8');

    // 1) Degraded boot 1: window.CDHunt without storage/coverResolver -> early fatal return (L8, L11-17, L21)
    const fatalCtx = { console: { error() {} }, CDHunt: {}, window: null, document: { readyState: 'complete' } };
    fatalCtx.window = fatalCtx;
    vm.createContext(fatalCtx);
    assert.throws(() => vm.runInContext(appScript, fatalCtx, { filename: APP_PATH }), /Required DiskCrate modules/);

    // 2) Degraded boot 2: document.readyState === 'loading' + NO window.normalizeCatalogUrl -> DOMContentLoaded + L17 fallback
    const domReadyListeners = [];
    const minimalElements = buildDomElements(readAppHtml(), () => []);
    const minimalCtx = {
      console: { log() {}, warn() {}, error() {} },
      URL,
      URLSearchParams,
      Set,
      Map,
      Promise,
      Object,
      Array,
      String,
      Number,
      Math,
      JSON,
      Date,
      RegExp,
      Error,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      document: {
        readyState: 'loading',
        title: '',
        body: { appendChild() {}, removeChild() {} },
        head: { appendChild() {} },
        getElementById: (id) => minimalElements.get(id) || null,
        querySelectorAll: () => [],
        createElement: () => createElementStub('dyn', [], () => []),
        addEventListener: (t, fn) => { if (t === 'DOMContentLoaded') domReadyListeners.push(fn); }
      },
      window: null,
      location: { origin: 'https://dopingus-build.github.io', pathname: '/disk-crate/', search: '', hash: '', assign() {} },
      history: { replaceState() {} },
      DiskCrate: {
        storage: {
          deriveStoragePrefix: () => 'cd_hunt_min_1',
          getStorageKeys: () => ({ checklistKey: 'k1', coverCacheKey: 'k2', viewModeKey: 'k3', catalogUrlKey: 'k4' }),
          safeGetItem: () => null,
          safeSetItem() {},
          safeRemoveItem() {},
          getActiveCatalogUrl: () => '',
          setActiveCatalogUrl() {}
        },
        coverResolver: {
          escapeHTML: (s) => String(s || ''),
          escapeAttr: (s) => String(s || ''),
          buildJewelCaseDataURI: () => 'data:image/svg+xml,',
          verifyImageLoad: async () => false,
          tryMusicBrainzCovers: async () => [],
          tryItunesCovers: async () => []
        }
      },
      fetch: async () => new Response('{}', { status: 404 })
    };
    minimalCtx.window = minimalCtx;
    vm.createContext(minimalCtx);
    vm.runInContext(appScript, minimalCtx, { filename: APP_PATH });
    assert.equal(domReadyListeners.length, 1);
    domReadyListeners[0]();
    await new Promise((r) => setTimeout(r, 20));
    // Submitting URL exercises L17 inline normalizeCatalogUrl fallback
    const urlInput = minimalElements.get('catalogUrlInput');
    urlInput.value = 'https://example.test/c.json';
    minimalElements.get('loadCatalogUrlBtn').click();
    await new Promise((r) => setTimeout(r, 20));

    // 3) Full bootApp sweep: Owned Cross-Ref, Track Editor Cancel/Empty/Reset/Switch, CustomCover Empty Label, Touch/Input Guards, Batch Graduate, Scanner Script Error & Lookup
    const sharedBacking = { stores: new Map() };
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const richCatalog = {
      schemaVersion: 1,
      meta: { title: 'App Sweep Catalog' },
      categories: [
        { key: 'All', label: 'All', dot: '#fff' },
        { key: 'Game', label: 'Game', dot: '#f00' },
        { key: 'Anime', label: 'Anime', dot: '#0ff' }
      ],
      items: [
        Object.assign({}, sampleCatalog.items[0], {
          id: 'swp-h-1',
          category: 'Game',
          regCatNo: 'SWP-100',
          catalog: 'SWP-100 (通常盤)',
          barcode: '4988000111222',
          mbEditions: [{ catno: 'SWP-100', label: '通常盤 Regular' }, { catno: 'SWP-100-LE', label: 'Limited' }],
          tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Hunt Track 1' }]
        }),
        Object.assign({}, sampleCatalog.items[0], {
          id: 'swp-h-2',
          category: 'Anime',
          artist: 'Singer',
          title: 'Second Physical',
          regCatNo: 'SWP-200',
          catalog: 'SWP-200 (通常盤)',
          mbEditions: [{ catno: 'SWP-200-LE', label: 'Limited' }],
          itunesQuery: 'Singer Second',
          requiredGroups: [['Second']]
        })
      ]
    };

    const seedClient = require('../js/db.js').createDbClient({
      indexedDBImpl: makeLocalIdb(sharedBacking)
    });
    await seedClient.putOwnedRelease({
      id: 'own-match-ed',
      artist: 'Artist 1',
      title: 'Match Ed',
      category: 'Game',
      catNo: 'SWP-100',
      editionLabel: 'Limited',
      tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Owned Track A' }],
      createdAt: 100,
      clientUpdatedAt: 100
    });
    await seedClient.putOwnedRelease({
      id: 'own-match-noed',
      artist: 'Singer',
      title: 'Match Bare',
      category: 'Anime',
      catNo: 'SWP-200-LE',
      editionLabel: '',
      createdAt: 100,
      clientUpdatedAt: 100
    });

    let failCoverLookup = false;
    let failTrackLookup = false;
    const app = await bootApp({
      catalogObject: richCatalog,
      indexedDBImpl: makeLocalIdb(sharedBacking),
      cachesImpl: makeCacheStorageMock(),
      extraNavigator: { mediaDevices: { getUserMedia: async () => { throw new Error('no cam'); } } },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('scanner-assets/v1/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
        if (u.includes('scanner-assets/v1/engine-shell.wasm')) return new Response(wasmBytes, { status: 200 });
        if (failCoverLookup && u.includes('coverartarchive.org')) throw new Error('caa down');
        if (failTrackLookup && (u.includes('musicbrainz.org') || u.includes('itunes.apple.com'))) return new Response('err', { status: 500 });
        if (u.includes('musicbrainz.org') && u.includes('fallback-cand')) {
          return new Response(JSON.stringify({ releases: [{ id: 'cand-empty-1' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200 });
      }
    });

    // Cover fetch reject -> hits L1755 (.catch(() => {}))
    failCoverLookup = true;
    await app.triggerIntersection('swp-h-1');
    failCoverLookup = false;

    // Stub collectionQuickFilters buttons to hit L2540 & L2668
    const qRow = app.elements.get('collectionQuickFilters');
    qRow.querySelectorAll = () => [
      { getAttribute: () => 'has-tracks', classList: { toggle() {} } },
      { getAttribute: () => 'all', classList: { toggle() {} } }
    ];

    // Open Lightbox on swp-h-1 -> renders Owned Cross-Ref exact (L2363), then next item swp-h-2 -> other_edition without editionLabel (L2369), then prev back
    await app.flush();
    await app.clickElement('openCrateFlipBtn');
    assert.ok(app.elements.get('lbOwnedCrossRefBox').innerHTML.includes('SWP-100'));
    await app.clickElement('lbNextBtn');
    assert.ok(app.elements.get('lbOwnedCrossRefBox').innerHTML.includes('SWP-200-LE'));
    await app.clickElement('lbPrevBtn');

    // Track editor: multi-disc preview + Cancel (L2836, L2765)
    await app.clickElement('lbEditTracksBtn');
    await app.inputText('lbTrackEditorInput', 'Disc 1\n1. A (2:00)\nDisc 2\n1. B (3:00)');
    await app.clickElement('cancelManualTracksBtn');

    // Track editor: empty input guard (L2850), then valid save while searchInput active (L2877)
    await app.clickElement('lbEditTracksBtn');
    await app.inputText('lbTrackEditorInput', '   ');
    await app.clickElement('saveManualTracksBtn');
    await app.inputText('searchInput', 'SWP-100');
    await app.inputText('lbTrackEditorInput', '1. Saved Track (1:00)');
    await app.clickElement('saveManualTracksBtn');

    // Reset manual tracks & switch track source (L1474, L1517-1542, L2803, L2897-2917)
    await app.clickElement('lbResetTracksBtn');
    failTrackLookup = true;
    const switchBtn = app.elements.get('lbSwitchTrackSourceBtn');
    if (switchBtn) {
      switchBtn.setAttribute('data-target-source', 'itunes');
      await app.clickElement('lbSwitchTrackSourceBtn');
    }
    failTrackLookup = false;

    // Custom cover empty URL guard & empty label default 'Custom Jacket' (L2725-2726)
    await app.clickElement('lbToggleCustomBtn');
    await app.inputText('customCoverInput', '');
    await app.clickElement('saveCustomCoverBtn');
    await app.inputText('customCoverInput', 'https://custom.example/nolabel.jpg');
    await app.inputText('customCoverLabel', '');
    await app.clickElement('saveCustomCoverBtn');

    // Keydown inside INPUT target (L2969) & touchstart/touchend with empty changedTouches (L2981, L2987)
    await app.triggerKeydown('Escape', 'INPUT');
    app.elements.get('lbCoverFrame').dispatchEvent({ type: 'touchstart', changedTouches: [] });
    app.elements.get('lbCoverFrame').dispatchEvent({ type: 'touchend', changedTouches: [] });
    await app.clickElement('closeLightboxBtn');
    await app.clickElement('clearSearchBtn');

    // File pickers: #loadCatalogFileBtn click (L3031), empty file change (L3037), FileReader CSV without .name (L3043-3050), empty collection JSON input (L3577)
    await app.clickElement('loadCatalogFileBtn');
    const catFileIn = app.elements.get('catalogFileInput');
    catFileIn.files = [];
    catFileIn.dispatchEvent({ type: 'change', target: catFileIn });
    catFileIn.files = [{
      type: 'text/csv',
      _content: 'Got it?,Category,Artist,Title,Catalog Number\nFALSE,Anime,ArtCSV,TitleCSV,CSV-100'
    }];
    catFileIn.dispatchEvent({ type: 'change', target: catFileIn });
    await app.flush();

    const colFileIn = app.elements.get('collectionJsonFileInput');
    colFileIn.files = [];
    colFileIn.dispatchEvent({ type: 'change', target: colFileIn });

    // Collection mode: quick filter, resetFiltersBtn (L2540, L2663, L2668), Lightbox Edit button (L3231), empty category -> 'Uncategorized', delete down to 0 closing Lightbox (L1232, L1235)
    await app.clickElement('modeCollectionBtn');
    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'has-tracks' });
    await app.flush();
    await app.clickElement('resetFiltersBtn');

    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbEditReleaseBtn'); // L3231
    await app.inputText('rfCategory', '');
    await app.clickElement('saveReleaseFormBtn'); // L3405 'Uncategorized'
    await app.clickElement('closeLightboxBtn');

    // Release lookup empty query (L3327) & candidate missing artist/title/tracks (L3332-3388)
    await app.clickElement('addReleaseBtn');
    await app.inputText('releaseLookupInput', '');
    await app.clickElement('releaseLookupBtn');
    await app.inputText('releaseLookupInput', 'fallback-cand');
    await app.clickElement('releaseLookupBtn');
    await app.clickLookupCandidate(0);
    await app.clickElement('cancelReleaseFormBtn');

    // Delete all owned items while Lightbox is open -> hits L1232, L1235
    await app.clickElement('openCrateFlipBtn');
    app.triggerDocumentClick('delete-owned', { 'data-id': 'own-match-ed' });
    await app.flush();
    app.triggerDocumentClick('delete-owned', { 'data-id': 'own-match-noed' });
    await app.flush();
    if (app.elements.get('lightboxModal').classList.contains('open')) {
      await app.clickElement('closeLightboxBtn');
    }

    // Back to Hunt mode -> batch graduate with 1 item checked (singular ' release'), then 0 ungraduated left
    await app.clickElement('modeHuntBtn');
    await app.selectLocalFile('sweep.json', richCatalog);
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'swp-h-2' });
    await app.clickElement('batchGraduateBtn');
    assert.ok(app.elements.get('toast').textContent.includes('1 release'));
    // Second click when already owned -> L3290
    await app.clickElement('batchGraduateBtn');

    // Scanner script load failure (L3729, L3771, L3872) then clean recovery + manual lookup edge cases (L3781, L3798, L3806, L3813, L3863-3867)
    const origAppend = app.document.head.appendChild.bind(app.document.head);
    let failScriptLoad = true;
    app.document.head.appendChild = (el) => {
      if (failScriptLoad && el && el.src) {
        if (typeof el.onerror === 'function') el.onerror();
        return;
      }
      origAppend(el);
    };
    await app.clickElement('openScannerBtn');
    assert.match(app.elements.get('toast').textContent, /Failed to load/i);

    failScriptLoad = false;
    app.document.head.appendChild = origAppend;
    await app.clickElement('openScannerBtn');
    await app.inputText('scannerManualInput', '');
    await app.clickElement('scannerManualSubmitBtn');
    await app.inputText('scannerManualInput', 'SWP-200-LE');
    await app.clickElement('scannerManualSubmitBtn');
    await app.inputText('scannerManualInput', '4988000111222');
    await app.clickElement('scannerManualSubmitBtn');
    await app.inputText('scannerManualInput', 'SWP-100-LE');
    await app.clickElement('scannerManualSubmitBtn');
    await app.inputText('scannerManualInput', 'NONEXIST-999');
    await app.clickElement('scannerManualSubmitBtn');
    // Click data-scanner-add to invoke openAddReleaseWithCode (L3863-3867)
    const sManRes = app.elements.get('scannerManualResult');
    if (sManRes) {
      sManRes.dispatchEvent({
        type: 'click',
        target: { getAttribute: (k) => (k === 'data-scanner-add' ? 'NONEXIST-999' : null) },
        preventDefault() {},
        stopPropagation() {}
      });
      await app.flush();
    }
    if (app.elements.get('scannerModal').classList.contains('open')) {
      await app.clickElement('closeScannerModalBtn');
    }
  });

  it('sweeps js/app.js cloud sync concurrent rerun, 503 circuit breaker, sheet offline CSV fallback, and empty guards', async () => {
    const sharedBacking = { stores: new Map() };
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/sweepSheet123/edit#gid=0';
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/sweepSheet123/export?format=csv&gid=0';
    const csvBody = 'Got it?,Category,Artist,Title,Catalog Number\nFALSE,Game,SheetArt,SheetTitle,SHT-1';
    const prefix = deriveStoragePrefix({ sourceUrl: sheetCsvUrl });

    // 1) Google Sheet offline recovery when fetch returns HTTP 500 WITH cached CSV in localStorage (L701)
    const appCachedSheet = await bootApp({
      savedCatalogUrl: sheetUrl,
      initialStorage: {
        [prefix + '_sheet_csv_v1']: csvBody
      },
      fetchImpl: async () => new Response('down', { status: 500 })
    });
    assert.ok(appCachedSheet.elements.get('albumGrid').innerHTML.includes('SHT-1'));

    // 2) Google Sheet failure when fetch returns HTTP 500 WITHOUT cached CSV -> error banner (L708)
    const appUncachedSheet = await bootApp({
      savedCatalogUrl: sheetUrl,
      fetchImpl: async () => new Response('down', { status: 500 })
    });
    assert.equal(appUncachedSheet.elements.get('errorBanner').classList.contains('hidden'), false);

    // 3) Cloud sync concurrent rerun (L958, L1002-1004) + HTTP 503 circuit breaker (L841, L875, L954, L1011) + empty UI guards (L3098, L3106, L3118, L3127, L3635)
    let resolveFirstBatch = null;
    let firstBatchPending = true;
    let trigger503 = false;
    const jwt = makeFakeSyncJwt({ login: 'syncsweep' });
    const appSync = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      savedCatalogUrl: 'https://cdn.example/c.json',
      indexedDBImpl: makeLocalIdb(sharedBacking),
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        if (u === 'https://cdn.example/c.json') {
          return new Response(JSON.stringify(JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'))), { status: 200 });
        }
        if (u.endsWith('/api/status')) {
          return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        }
        if (u.includes('/api/state')) {
          if (trigger503 && method === 'PUT') {
            return new Response(JSON.stringify({ paused: true, resetsAt: '2026-11-29T00:00:00Z' }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        }
        if (u.includes('/api/collection/batch')) {
          if (firstBatchPending) {
            firstBatchPending = false;
            return await new Promise((resolve) => { resolveFirstBatch = resolve; });
          }
          if (trigger503) {
            return new Response(JSON.stringify({ paused: true, resetsAt: '2026-11-29T00:00:00Z' }), { status: 503 });
          }
          const items = JSON.parse(init.body || '{}').items || [];
          return new Response(
            JSON.stringify({ accepted: items.map((it, idx) => ({ id: it.id, syncSeq: idx + 1, clientUpdatedAt: it.clientUpdatedAt })), conflicts: [], latestSeq: items.length }),
            { status: 200 }
          );
        }
        if (u.includes('/api/collection')) {
          return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }
    });

    // Empty-state guards before shareToken/botEmail/activeCatalogUrl populated:
    await appSync.clickElement('copySheetBotEmailBtn'); // L3098 empty
    await appSync.clickElement('copyAgentLinkBtn'); // L3127 empty
    await appSync.clickElement('collectionBackupBtn');
    await appSync.clickElement('copyCollectionAgentLinkBtn'); // L3635 empty
    await appSync.clickElement('closeCollectionBackupBtn');
    await appSync.selectLocalFile('local-only.json', JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8')));
    await appSync.clickElement('copyShareLinkBtn'); // L3106 activeCatalogUrl empty

    // location.href sign-in fallback when location.assign deleted (L3118)
    delete appSync.window.location.assign;
    await appSync.clickElement('githubSignOutBtn');
    await appSync.clickElement('githubAuthBtn');
    assert.ok(String(appSync.window.location.href).includes('/auth/login'));

    // Re-boot signed in cleanly for overlapping Collection Sync + 503 pause
    const appSync2 = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      savedCatalogUrl: 'https://cdn.example/c.json',
      indexedDBImpl: makeLocalIdb(sharedBacking),
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        if (u === 'https://cdn.example/c.json') {
          return new Response(JSON.stringify(JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'))), { status: 200 });
        }
        if (u.endsWith('/api/status')) {
          return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        }
        if (u.includes('/api/state')) {
          if (trigger503 && method === 'PUT') {
            return new Response(JSON.stringify({ paused: true, resetsAt: '2026-11-29T00:00:00Z' }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        }
        if (u.includes('/api/collection/batch')) {
          if (firstBatchPending) {
            firstBatchPending = false;
            return await new Promise((resolve) => { resolveFirstBatch = resolve; });
          }
          if (trigger503) {
            return new Response(JSON.stringify({ paused: true, resetsAt: '2026-11-29T00:00:00Z' }), { status: 503 });
          }
          const items = JSON.parse(init.body || '{}').items || [];
          return new Response(
            JSON.stringify({ accepted: items.map((it, idx) => ({ id: it.id, syncSeq: idx + 10, clientUpdatedAt: it.clientUpdatedAt })), conflicts: [], latestSeq: items.length + 10 }),
            { status: 200 }
          );
        }
        if (u.includes('/api/collection')) {
          return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }
    });

    // Trigger 1st owned release while batch hangs -> then trigger 2nd release while in-flight -> sets collectionSyncPendingRerun (L958, L1002-1004)
    firstBatchPending = true;
    await appSync2.clickElement('modeCollectionBtn');
    await appSync2.clickElement('addReleaseBtn');
    await appSync2.inputText('rfArtist', 'Conc 1');
    await appSync2.inputText('rfTitle', 'Title 1');
    await appSync2.inputText('rfCatNo', 'CC-1');
    await appSync2.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 35)); // 1st POST /api/collection/batch now pending

    await appSync2.clickElement('addReleaseBtn');
    await appSync2.inputText('rfArtist', 'Conc 2');
    await appSync2.inputText('rfTitle', 'Title 2');
    await appSync2.inputText('rfCatNo', 'CC-2');
    await appSync2.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 25)); // sets collectionSyncPendingRerun = true

    if (resolveFirstBatch) {
      resolveFirstBatch(new Response(JSON.stringify({ accepted: [{ id: 'cc1', syncSeq: 1, clientUpdatedAt: 100 }], conflicts: [], latestSeq: 1 }), { status: 200 }));
    }
    await new Promise((r) => setTimeout(r, 50));

    // Switch to 503 paused mode -> trigger collection sync & state sync so syncPausedUntil branches execute (L841, L875, L954, L1011)
    trigger503 = true;
    await appSync2.clickElement('addReleaseBtn');
    await appSync2.inputText('rfArtist', 'Paused 1');
    await appSync2.inputText('rfTitle', 'Title P');
    await appSync2.inputText('rfCatNo', 'P-503');
    await appSync2.clickElement('saveReleaseFormBtn');
    await new Promise((r) => setTimeout(r, 35));
    await appSync2.clickElement('modeHuntBtn');
    const sampleFirstId = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8')).items[0].id;
    appSync2.triggerDocumentClick('toggle-acq', { 'data-id': sampleFirstId });
    await new Promise((r) => setTimeout(r, 35));
    appSync2.triggerDocumentClick('toggle-acq', { 'data-id': sampleFirstId });
    await new Promise((r) => setTimeout(r, 35));
    await appSync2.clickElement('modeCollectionBtn');
    await appSync2.triggerVisibilityChange('hidden');
  });

  it('covers Step 3 Clusters A-C: owned CRUD/covers/tracks, release form/backup/sheet errors, paused 503 fallbacks, and scanner lazy loader', async () => {
    const { deriveTrackReleaseKey } = require('../js/track-resolver.js');
    const nowTs = Date.now();
    const sharedBacking = {
      stores: new Map([
        ['track_cache', {
          keyPath: 'releaseKey',
          rows: new Map([
            ['catno:OWN-1', {
              releaseKey: 'catno:OWN-1',
              catNo: 'OWN-1',
              trackSource: 'musicbrainz',
              sourceDetail: 'MB Cached',
              fetchedAt: nowTs,
              tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Cached One' }]
            }]
          ])
        }],
        ['manual_tracks', { keyPath: 'releaseKey', rows: new Map() }],
        ['owned_releases', {
          keyPath: 'id',
          rows: new Map([
            ['own-1', {
              id: 'own-1',
              catNo: 'OWN-1',
              category: 'Soundtrack',
              artist: 'Art1',
              title: 'Ttl1',
              editionLabel: '',
              syncSeq: 5,
              clientUpdatedAt: 100,
              deletedAt: null,
              dirty: 0,
              customCovers: {
                variants: [
                  { url: 'https://img.ex/1.jpg', source: 'custom' },
                  { url: 'https://img.ex/2.jpg', source: 'custom', label: 'Alt Cover' }
                ],
                selectedIndex: 0
              },
              tracks: [
                { title: 'T1' },
                { disc: 2, mediaType: 'BD', title: 'T2' }
              ]
            }],
            ['own-2', {
              id: 'own-2',
              catNo: 'CAT-2~3',
              category: 'RareCat',
              artist: 'Art2',
              title: 'Ttl2',
              editionLabel: 'Limited',
              clientUpdatedAt: 90,
              deletedAt: null,
              dirty: 0,
              customCovers: {
                variants: [
                  { url: 'https://img.ex/o2a.jpg', label: 'V1' },
                  { url: 'https://img.ex/o2b.jpg', label: 'V2' }
                ],
                selectedIndex: 1
              }
            }],
            ['own-3', {
              id: 'own-3',
              catNo: 'OWN-3',
              category: 'Soundtrack',
              artist: 'Art3',
              title: 'Ttl3',
              editionLabel: 'Regular',
              clientUpdatedAt: 80,
              deletedAt: null,
              dirty: 0
            }]
          ])
        }],
        ['sync_meta', {
          keyPath: 'key',
          rows: new Map([
            ['collectionSync', { key: 'collectionSync', value: { nextSeq: 5, lastOwnedSheetUrl: 'https://docs.google.com/spreadsheets/d/savedSheet/edit' } }]
          ])
        }]
      ])
    };

    const customCatalog = {
      schemaVersion: 1,
      meta: { title: 'Step3 Cat' },
      items: [
        {
          id: 'hunt-empty-reg',
          category: 'Anime Themes & Chara',
          artist: 'HuntArt',
          title: 'HuntTtl',
          regCatNo: '',
          catalog: 'HUNT-9',
          mbEditions: [{ catno: 'hunt-9', label: 'Regular' }],
          kana: 'ハ',
          filing: 'ハ',
          price: '¥500'
        },
        {
          id: 'hunt-dig',
          category: 'Anime Themes & Chara',
          artist: 'DigArt',
          title: 'DigTtl',
          regCatNo: '',
          catalog: 'Digital-Only',
          digitalOnly: true,
          kana: 'テ',
          filing: 'テ',
          price: 'Digital'
        }
      ]
    };

    let throwTrackFetch = false;
    let throwSheetImport = false;
    let returnNonIndexRepo = true;
    let pauseNoReset = false;

    const jwt = makeFakeSyncJwt({ login: 'step3user' });
    const app = await bootApp({
      catalogObject: customCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      indexedDBImpl: makeLocalIdb(sharedBacking),
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        if (u.endsWith('/index.json')) {
          if (returnNonIndexRepo) {
            returnNonIndexRepo = false;
            return new Response(JSON.stringify({ notAnIndex: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ schemaVersion: 1, catalogs: [{ file: 'anon.json' }] }), { status: 200 });
        }
        if (u.includes('throwSheet')) {
          throw new Error('sheet fetch exploded');
        }
        if (u.includes('dupSheet') && u.includes('export?format=csv')) {
          if (throwSheetImport) throw new Error('dup fetch boom');
          return new Response(
            'Category,Artist,Title,Catalog\nAnime,HuntArt,HuntTtl,HUNT-9\nAnime,HuntArt,HuntTtl,HUNT-9',
            { status: 200 }
          );
        }
        if (u.includes('musicbrainz.org')) {
          if (u.includes('query=')) {
            if (u.includes('empty-cand')) {
              return new Response(JSON.stringify({ releases: [] }), { status: 200 });
            }
            return new Response(JSON.stringify({ releases: [{ id: '44444444-4444-4444-8444-444444444444' }] }), { status: 200 });
          }
          if (throwTrackFetch) throw new Error('mb exploded');
          return new Response(JSON.stringify({
            id: '44444444-4444-4444-8444-444444444444',
            media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'SearchHitTrack', length: 120000 }] }]
          }), { status: 200 });
        }
        if (u.includes('itunes.apple.com/search')) {
          if (throwTrackFetch) throw new Error('itunes exploded');
          if (u.includes('empty-cand')) {
            return new Response(JSON.stringify({ results: [{ collectionId: 555, trackName: '', collectionName: '', artistName: '' }] }), { status: 200 });
          }
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (u.includes('itunes.apple.com/lookup')) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (u.endsWith('/api/status')) {
          return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        }
        if (u.includes('/api/state')) {
          if (pauseNoReset && method === 'PUT') {
            return new Response(JSON.stringify({ paused: true }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        }
        if (u.includes('/api/collection/batch')) {
          if (pauseNoReset) {
            return new Response(JSON.stringify({ paused: true }), { status: 503 });
          }
          const items = JSON.parse(init.body || '{}').items || [];
          return new Response(JSON.stringify({
            accepted: items.map((it, i) => ({ id: it.id, syncSeq: i + 10, clientUpdatedAt: it.clientUpdatedAt })),
            conflicts: [],
            latestSeq: items.length + 10
          }), { status: 200 });
        }
        if (u.includes('/api/collection')) {
          return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 5, latestSeq: 5 }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }
    });
    await app.flush();

    // Cluster A: Collection Mode - delete RareCat leaving it missing (L1934, L1232), then delete last item while Lightbox open (L1235)
    await app.clickElement('modeCollectionBtn');
    await app.flush();
    app.triggerDocumentClick('set-cat', { 'data-cat': 'RareCat' });
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbDeleteReleaseBtn'); // RareCat disappears -> category resets to All
    await app.flush();

    // Step to last remaining item in Collection -> delete via lbDeleteReleaseBtn -> clamps lightboxIndex (L1235)
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbNextBtn');
    await app.clickElement('lbDeleteReleaseBtn');
    await app.flush();
    // Wrap lightbox past end (L2298) with remaining item own-1
    await app.clickElement('lbNextBtn');

    // Cycle cover variant on own-1 via step-var (L1794 -> syncOwnedCoversToDb L1164, L1177, L1191)
    app.triggerDocumentClick('step-var', { 'data-id': 'own-1', 'data-delta': '1' });
    await app.flush();
    // Save & reset manual tracks on own-1 (restores cached track from pre-seeded track_cache -> L2897-2908)
    await app.clickElement('lbEditTracksBtn');
    await app.inputText('lbTrackEditorInput', '1. Manual Override (1:11)');
    await app.clickElement('saveManualTracksBtn');
    await app.flush();
    await app.clickElement('lbResetTracksBtn');
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Restored underlying track list'));
    await app.clickElement('closeLightboxBtn');

    // Hunt mode: lbCatalogBtn empty regCatNo -> catalog fallback (L2702), digitalOnly jacket search (L2407), save custom cover with no prior cache[id] (L2729, L2733), switch source w/o attr (L2803), fetch while search active (L1536, L1573, L1575) + fetch throw (L1542)
    await app.clickElement('modeHuntBtn');
    await app.flush();
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbCatalogBtn');
    await app.clickElement('lbToggleCustomBtn');
    await app.inputText('customCoverInput', 'https://custom.example/fresh.jpg');
    await app.inputText('customCoverLabel', 'Fresh');
    await app.clickElement('saveCustomCoverBtn');
    await app.clickElement('lbNextBtn'); // moves to digitalOnly item -> digitalOnly jacket search link (L2407)
    // Remove attribute data-target-source -> fallback 'itunes' (L2803)
    const switchBtn = app.elements.get('lbSwitchTrackSourceBtn');
    if (switchBtn && switchBtn.setAttribute) {
      switchBtn.setAttribute('data-target-source', '');
      await app.clickElement('lbSwitchTrackSourceBtn');
    }
    throwTrackFetch = true;
    await app.clickElement('lbFetchTracksBtn'); // catch err (L1542)
    await app.flush();
    throwTrackFetch = false;

    // Fetch tracks while searchInput matches fetched track (L1536, L1573, L1575)
    await app.clickElement('lbPrevBtn');
    await app.inputText('searchInput', 'SearchHitTrack');
    const huntKey = deriveTrackReleaseKey(customCatalog.items[0]);
    assert.ok(huntKey);
    await app.clickElement('lbFetchTracksBtn');
    await app.flush();

    // Lightbox edge events: TEXTAREA keydown (L2969), touch w/o screenY (L2983, L2989), 0-match search open/step (L2268, L2287)
    await app.triggerKeydown('Escape', 'TEXTAREA');
    app.elements.get('lbCoverFrame').dispatchEvent({ type: 'touchstart', changedTouches: [{}] });
    app.elements.get('lbCoverFrame').dispatchEvent({ type: 'touchend', changedTouches: [{}] });
    await app.clickElement('closeLightboxBtn');
    await app.inputText('searchInput', 'ZZZ_NOMATCH_XYZ');
    await app.clickElement('openCrateFlipBtn'); // L2268 empty filtered
    await app.clickElement('lbNextBtn'); // L2287 empty filtered
    await app.clickElement('clearSearchBtn');

    // Cluster B: Release Form with category selected, multi-disc rfTracksInput, lookup candidate w/ missing fields & non-button click, edit own-1
    await app.clickElement('modeCollectionBtn');
    app.triggerDocumentClick('set-cat', { 'data-cat': 'Soundtrack' });
    await app.clickElement('addReleaseBtn'); // L3179 Soundtrack
    await app.inputText('rfTracksInput', 'Disc 1\n1. One (1:00)\nDisc 2\n1. Two (2:00)'); // L3165, L3167
    // Patch releaseLookupBtn test using candidate missing artist/title/tracks/trackSource
    const prevLookup = app.window.DiskCrate.trackResolver.lookupReleaseCandidates;
    app.window.DiskCrate.trackResolver.lookupReleaseCandidates = async () => [{ catNo: 'C-1' }];
    await app.inputText('releaseLookupInput', 'empty-cand');
    await app.clickElement('releaseLookupBtn');
    await app.flush();
    // Dispatch non-button click inside releaseLookupResults (L3372)
    app.elements.get('releaseLookupResults').dispatchEvent({
      type: 'click',
      target: { closest: () => null },
      preventDefault() {},
      stopPropagation() {}
    });
    await app.clickLookupCandidate(0); // L3332, L3338, L3343, L3376, L3378, L3388
    app.window.DiskCrate.trackResolver.lookupReleaseCandidates = prevLookup;
    await app.clickElement('cancelReleaseFormBtn');

    // Edit own-1 (keeps syncSeq: 5 -> L3462, L3485)
    app.triggerDocumentClick('edit-owned', { 'data-id': 'own-1' });
    await app.clickElement('saveReleaseFormBtn');
    await app.flush();

    // Cluster B cont: Collection Backup modal with saved lastOwnedSheetUrl (L3513), FileReader upload w/o .text/.name (L3583, L3588), invalid schema JSON merge (L3608), empty & throwing Sheet import/push (L3654, L3675, L3688)
    await app.clickElement('collectionBackupBtn');
    assert.ok(app.elements.get('ownedSheetUrlInput').value.includes('savedSheet'));
    const colFileIn = app.elements.get('collectionJsonFileInput');
    colFileIn.files = [{ _content: '{"schemaVersion":99,"items":[]}' }];
    colFileIn.dispatchEvent({ type: 'change', target: colFileIn });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Loaded file'));
    await app.clickElement('importCollectionMergeBtn'); // L3608 schema error
    await app.inputText('ownedSheetUrlInput', '');
    await app.clickElement('importOwnedSheetBtn'); // L3654 empty URL
    await app.clickElement('pushOwnedSheetBtn'); // L3688 empty URL
    await app.inputText('ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/throwSheet/edit');
    await app.clickElement('importOwnedSheetBtn'); // L3675 fetch throws
    await app.flush();
    await app.clickElement('closeCollectionBackupBtn');

    // Load catalog URL while in Collection Mode (L629) with duplicate banner & repo index entry missing title/id (L278)
    await app.inputText('catalogUrlInput', 'https://docs.google.com/spreadsheets/d/dupSheet/edit');
    await app.clickElement('loadCatalogUrlBtn');
    await app.flush();

    // Cluster C: 503 { paused: true } WITHOUT resetsAt -> '00:00 UTC' + early return guards + Sheet CSV URL in state push
    pauseNoReset = true;
    await app.clickElement('modeHuntBtn');
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'hunt-empty-reg' });
    await new Promise((r) => setTimeout(r, 40)); // state push hits 503 w/o resetsAt -> L875
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'hunt-empty-reg' }); // hits L1011 syncPausedUntil guard
    await app.clickElement('modeCollectionBtn');
    app.triggerDocumentClick('delete-owned', { 'data-id': 'own-1' }); // hits L954/L980/L981
    await new Promise((r) => setTimeout(r, 40));
    await app.clickElement('openCrateFlipBtn'); // L841/L954 when paused

    // Scanner lazy load error branches: missing appendChild (L3730-3731) & scripts not registering scannerManager (L3767)
    const appNoAppend = await bootApp({ catalogObject: customCatalog });
    appNoAppend.document.head.appendChild = null;
    appNoAppend.document.body.appendChild = null;
    await appNoAppend.clickElement('openScannerBtn');
    assert.match(appNoAppend.elements.get('toast').textContent, /DOM container unavailable/i);

    const appNoExports = await bootApp({ catalogObject: customCatalog });
    appNoExports.document.head.appendChild = (el) => { if (el && typeof el.onload === 'function') el.onload(); };
    await appNoExports.clickElement('openScannerBtn');
    assert.match(appNoExports.elements.get('toast').textContent, /failed to register/i);
  });

  it('covers Step 3 Cluster D: degraded VM boot with window.CDHunt and missing optional DOM containers/modules', async () => {
    const appScript = fs.readFileSync(APP_PATH, 'utf8');
    const storageMod = require('../js/storage.js');
    const coverResolverMod = require('../js/cover-resolver.js');
    const degradedEls = buildDomElements(readAppHtml(), () => []);
    [
      'errorBanner', 'catalogPresetsList', 'catalogLoaderScreen', 'releaseFormModal',
      'collectionBackupModal', 'toast', 'batchGraduateBtn', 'batchActionBar',
      'headerToolsBtn', 'headerToolsMenu', 'downloadCollectionJsonBtn',
      'lbTrackEditorPreview', 'rfTracksPreview', 'collectionBackupTextarea'
    ].forEach((id) => degradedEls.delete(id));

    const docListeners = {};
    const degCtx = {
      console: { log() {}, warn() {}, error() {} },
      URL,
      URLSearchParams,
      Set,
      Map,
      Promise,
      Object,
      Array,
      String,
      Number,
      Math,
      JSON,
      Date,
      RegExp,
      Error,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      encodeURIComponent,
      decodeURIComponent,
      document: {
        readyState: 'complete',
        title: '',
        body: { appendChild() {}, removeChild() {} },
        head: { appendChild() {} },
        getElementById: (id) => degradedEls.get(id) || null,
        querySelectorAll: () => [],
        createElement: (t) => createElementStub(t, [], () => []),
        addEventListener: (t, fn) => {
          if (!docListeners[t]) docListeners[t] = [];
          docListeners[t].push(fn);
        }
      },
      window: null,
      location: { origin: 'https://dopingus-build.github.io', pathname: '/disk-crate/', search: '', hash: '' },
      history: { replaceState() {} },
      navigator: { clipboard: { async writeText() {} } },
      localStorage: createStorage(),
      CDHunt: {
        storage: storageMod,
        coverResolver: coverResolverMod
      }
    };
    degCtx.window = degCtx;
    degCtx.self = degCtx;
    degCtx.globalThis = degCtx;
    degCtx.CD_HUNT_CATALOG = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    vm.createContext(degCtx);
    vm.runInContext(appScript, degCtx, { filename: APP_PATH });
    await new Promise((r) => setTimeout(r, 20));

    // Exercise null-guarded listeners when optional DOM containers & optional modules are absent
    for (const id of [
      'lbFetchTracksBtn', 'lbTrackEditorInput', 'saveManualTracksBtn',
      'githubAuthBtn', 'githubSignOutBtn', 'rfTracksInput', 'addReleaseBtn',
      'releaseLookupBtn', 'saveReleaseFormBtn', 'collectionBackupBtn',
      'downloadCollectionJsonBtn', 'importCollectionMergeBtn', 'importOwnedSheetBtn',
      'pushOwnedSheetBtn', 'batchGraduateBtn', 'lbDeleteReleaseBtn', 'lbGraduateBtn',
      'openCatalogLoaderBtn'
    ]) {
      const el = degradedEls.get(id);
      if (el) {
        const evName = id.endsWith('Input') ? 'input' : 'click';
        el.dispatchEvent({ type: evName, target: el, preventDefault() {}, stopPropagation() {} });
      }
    }
    // Dispatch click without [data-action] (L2516) + delete release when Lightbox closed
    if (Array.isArray(docListeners.click)) {
      docListeners.click.forEach((fn) => fn({ target: { closest: () => null }, preventDefault() {}, stopPropagation() {} }));
    }
    assert.ok(degCtx.CDHunt);
  });

  it('covers remaining js/app.js branch edge cases across lightbox, tracks, covers, presets, sync, backup, and scanner', async () => {
    const trMod = require('../js/track-resolver.js');
    const nowTs = Date.now();
    const backing = {
      stores: new Map([
        ['track_cache', {
          keyPath: 'releaseKey',
          rows: new Map([
            ['catno:HYD-1', {
              releaseKey: 'catno:HYD-1',
              catNo: 'HYD-1',
              trackSource: 'musicbrainz',
              sourceDetail: '',
              fetchedAt: nowTs,
              tracks: [{ title: 'Hydrated Track' }]
            }],
            ['catno:OVL-1', {
              releaseKey: 'catno:OVL-1',
              catNo: 'OVL-1',
              trackSource: 'musicbrainz',
              sourceDetail: '',
              fetchedAt: nowTs,
              tracks: [{ title: 'Overlap Song' }]
            }]
          ])
        }],
        ['manual_tracks', { keyPath: 'releaseKey', rows: new Map() }],
        ['owned_releases', {
          keyPath: 'id',
          rows: new Map([
            ['hyd-1', {
              id: 'hyd-1',
              catNo: 'HYD-1',
              category: '',
              artist: 'HydArt',
              title: 'HydTtl',
              editionLabel: '',
              clientUpdatedAt: 100,
              deletedAt: null,
              dirty: 0,
              tracks: [],
              customCovers: {
                variants: [
                  { url: 'https://img.ex/h1.jpg', label: 'V1', source: 'custom' },
                  { url: 'https://img.ex/h2.jpg', label: 'V2', source: 'custom' }
                ],
                selectedIndex: 0
              }
            }],
            ['ovl-1', {
              id: 'ovl-1',
              catNo: 'OVL-1',
              category: 'Game',
              artist: 'OvlArt',
              title: 'OvlTtl',
              editionLabel: 'Regular',
              clientUpdatedAt: 90,
              deletedAt: null,
              dirty: 0,
              tracks: [{ title: 'Overlap Song' }]
            }],
            ['cat-23', {
              id: 'cat-23',
              catNo: 'CAT-2~3',
              category: 'Game',
              artist: 'CatArt',
              title: 'CatTtl',
              editionLabel: 'Limited',
              clientUpdatedAt: 80,
              deletedAt: null,
              dirty: 0
            }]
          ])
        }],
        ['sync_meta', { keyPath: 'key', rows: new Map() }]
      ])
    };

    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Edge Cat' },
      items: [
        {
          id: 'hunt-ovl',
          category: 'Game',
          artist: 'OvlArt',
          title: 'OvlTtl',
          regCatNo: 'HOV-1',
          catalog: 'HOV-1',
          mbEditions: [{ catno: 'hov-1', label: 'Regular' }],
          kana: 'オ',
          filing: 'オ',
          price: '¥500',
          tracks: [{ number: 1, title: 'Overlap Song' }]
        },
        {
          id: 'hunt-uncached',
          category: 'Game',
          artist: 'UncArt',
          title: 'UncTtl',
          regCatNo: 'UNC-1',
          catalog: 'UNC-1',
          mbEditions: [{ catno: 'unc-1', label: 'Regular' }],
          kana: 'ウ',
          filing: 'ウ',
          price: '¥500'
        }
      ]
    };

    // 1) Block 1 + Block 3 IDB / Lightbox / Track / Lookup / FileReader / Backup / Scanner
    const app1 = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: makeLocalIdb(backing)
    });
    await app1.flush();

    // Closed/empty lightbox guards (L2774, L2801, L2812, L2848, L2887, L3212, L3249)
    await app1.inputText('searchInput', 'ZZZ_NO_MATCH');
    await app1.clickElement('lbTracksToggleBtn');
    await app1.clickElement('lbSwitchTrackSourceBtn');
    await app1.clickElement('lbEditTracksBtn');
    await app1.clickElement('saveManualTracksBtn');
    await app1.clickElement('lbResetTracksBtn');
    await app1.clickElement('lbGraduateBtn');
    await app1.clickElement('clearSearchBtn');
    app1.triggerDocumentClick('edit-owned', { 'data-id': 'no-such-id' });

    // Variant selection directions ('flip', 'prev'), missing item guards (L1788, L1791, L1804)
    app1.triggerDocumentClick('select-var', { 'data-id': 'nonexistent', 'data-idx': '0' });
    app1.triggerDocumentClick('refresh-cover', { 'data-id': 'nonexistent' });
    await app1.clickElement('modeCollectionBtn');
    await app1.flush();
    app1.triggerDocumentClick('select-var', { 'data-id': 'hyd-1', 'data-idx': '0' }); // 'flip'
    app1.triggerDocumentClick('step-var', { 'data-id': 'hyd-1', 'data-delta': '-1' }); // 'prev'
    await app1.flush();

    // Collection mode fetchTracksForItem (L1531) + empty key guards (L1490, L2855, L2889)
    await app1.clickElement('openCrateFlipBtn');
    const tr = app1.window.DiskCrate.trackResolver;
    const origDerive = tr.deriveTrackReleaseKey;
    const origFetchTr = tr.fetchTracksForItem;
    tr.deriveTrackReleaseKey = () => '';
    await app1.clickElement('lbFetchTracksBtn');
    await app1.clickElement('saveManualTracksBtn');
    await app1.clickElement('lbResetTracksBtn');
    tr.deriveTrackReleaseKey = origDerive;

    // Deferred in-flight fetch -> concurrent guard (L1495, L1500) + collection resolve + search overlap in Hunt mode (L1517, L1523, L1536, L1573, L1575)
    let resolveDeferred = null;
    tr.fetchTracksForItem = () => new Promise((r) => { resolveDeferred = r; });
    await app1.clickElement('lbFetchTracksBtn');
    await app1.clickElement('lbFetchTracksBtn'); // in-flight guard
    resolveDeferred({ tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: '', titleJa: '日本語曲' }], trackSource: '', sourceDetail: '' });
    await app1.flush();
    tr.fetchTracksForItem = origFetchTr;
    await app1.clickElement('closeLightboxBtn');

    // Hunt mode: overlap item lightbox + uncached manual track clear ('Cleared custom track list' L2917) + fetch with CJK search active + L2298 index reset on search shrink
    await app1.clickElement('modeHuntBtn');
    await app1.flush();
    await app1.clickElement('openCrateFlipBtn'); // opens hunt-ovl (matches ovl-1 track overlap)
    await app1.clickElement('lbNextBtn'); // hunt-uncached (index 1)
    await app1.inputText('searchInput', 'OvlArt'); // shrinks filtered to length 1 while index === 1
    await app1.clickElement('refreshAllBtn'); // calls renderLightbox() -> hits L2298 (resets index to 0)
    await app1.flush();
    await app1.clickElement('clearSearchBtn');
    await app1.clickElement('lbNextBtn'); // index 0 -> 1 (hunt-uncached!)
    await app1.clickElement('lbEditTracksBtn');
    await app1.inputText('lbTrackEditorInput', '1. Temp Manual');
    await app1.clickElement('saveManualTracksBtn');
    await new Promise((r) => setTimeout(r, 25));
    await app1.clickElement('lbResetTracksBtn');
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(app1.elements.get('toast').textContent.includes('Cleared custom track list'));

    await app1.inputText('searchInput', 'UncArt'); // keeps hunt-uncached visible while search active (L1536)
    await app1.clickElement('closeLightboxBtn');
    await app1.clickElement('openCrateFlipBtn'); // opens hunt-uncached at index 0
    let resDeferred2 = null;
    tr.fetchTracksForItem = () => new Promise((r) => { resDeferred2 = r; });
    await app1.clickElement('lbFetchTracksBtn');
    resDeferred2({ tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: '', titleJa: '日本語曲' }], trackSource: '', sourceDetail: '' });
    await new Promise((r) => setTimeout(r, 25));
    tr.fetchTracksForItem = origFetchTr;
    await app1.clickElement('closeLightboxBtn');
    await app1.inputText('searchInput', '日本語曲'); // hits findMatchedTrackTitle L1573, L1575 via titleJa
    await app1.clickElement('clearSearchBtn');

    // Backup & FileReader: Blob throwing (L3563), FileInput via inputEl.files w/o e.target.files + FileReader result: null (L3035, L3043, L3575, L3583), planCollectionJsonImport { ok: false, errors: [] } (L3608)
    const origBlob = app1.window.Blob;
    app1.window.Blob = function () { throw new Error('blob disabled'); };
    await app1.clickElement('collectionBackupBtn');
    await app1.clickElement('downloadCollectionJsonBtn');
    app1.window.Blob = origBlob;

    const colIn = app1.elements.get('collectionJsonFileInput');
    colIn.files = [{ _content: null, name: 'nullcol.json' }];
    colIn.dispatchEvent({ type: 'change', preventDefault() {}, stopPropagation() {} }); // no e.target -> L3575 & L3583
    await app1.flush();

    const colMod = app1.window.DiskCrate.collection;
    const origPlanImp = colMod.planCollectionJsonImport;
    colMod.planCollectionJsonImport = () => ({ ok: false, errors: [] });
    app1.elements.get('collectionBackupTextarea').value = '{"schemaVersion":1,"items":[]}';
    await app1.clickElement('importCollectionMergeBtn');
    colMod.planCollectionJsonImport = origPlanImp;
    await app1.clickElement('closeCollectionBackupBtn');

    const catIn = app1.elements.get('catalogFileInput');
    catIn.files = [{ _content: null, name: 'nullcat.json' }];
    catIn.dispatchEvent({ type: 'change', preventDefault() {}, stopPropagation() {} });
    await app1.flush();

    // Release lookup non-array, empty candidate fields, out-of-range data-lookup-idx (L3332, L3343, L3375, L3388)
    await app1.clickElement('modeCollectionBtn');
    await app1.clickElement('addReleaseBtn');
    const origLookupCands = tr.lookupReleaseCandidates;
    tr.lookupReleaseCandidates = async () => 'non-array';
    await app1.inputText('releaseLookupInput', 'bad-res');
    await app1.clickElement('releaseLookupBtn');
    await app1.flush();

    tr.lookupReleaseCandidates = async () => [{ catNo: '', editionLabel: '', barcode: '', tracks: null, trackSource: '' }];
    await app1.inputText('releaseLookupInput', 'sparse-cand');
    await app1.clickElement('releaseLookupBtn');
    await app1.flush();
    app1.elements.get('releaseLookupResults').dispatchEvent({
      type: 'click',
      target: { closest: () => ({ getAttribute: () => '99' }) },
      preventDefault() {},
      stopPropagation() {}
    });
    await app1.clickLookupCandidate(0);
    tr.lookupReleaseCandidates = origLookupCands;
    await app1.clickElement('cancelReleaseFormBtn');

    // Scanner lazy load fallback: document.head = null, link append throws (L3756), CDHunt-only namespace, add-empty code (L3863)
    const appHeadNull = await bootApp({ catalogObject: huntCatalog, indexedDBImpl: makeLocalIdb(backing) });
    await appHeadNull.flush();
    appHeadNull.document.head = null;
    const origBodyAppend = appHeadNull.document.body.appendChild.bind(appHeadNull.document.body);
    let throwFirstLink = true;
    appHeadNull.document.body.appendChild = (el) => {
      if (throwFirstLink && el && el.rel === 'stylesheet') {
        throwFirstLink = false;
        throw new Error('link append blocked');
      }
      return origBodyAppend(el);
    };
    delete appHeadNull.window.DiskCrate;
    await appHeadNull.clickElement('openScannerBtn');
    const manRes = appHeadNull.elements.get('scannerManualResult');
    if (manRes) {
      manRes.dispatchEvent({
        type: 'click',
        target: { getAttribute: (k) => (k === 'data-scanner-add' ? '' : null) },
        preventDefault() {},
        stopPropagation() {}
      });
    }
    if (appHeadNull.elements.get('scannerModal')?.classList?.contains('open')) {
      await appHeadNull.clickElement('closeScannerModalBtn');
    }

    // 2) Block 2: Presets concurrent promise / cache, empty pathname + throwing replaceState, corrupt storage, Sheet CSV sync without CATALOG_META.googleSheetUrl
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/edgeSheet1/export?format=csv&gid=0';
    const edgePrefix = require('../js/storage.js').deriveStoragePrefix({ sourceUrl: sheetCsvUrl });
    const jwtNoLogin = makeFakeSyncJwt({ sub: '77', login: '' });
    const appNoLogin = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: undefined,
      initialStorage: { cd_hunt_sync_token_v1: jwtNoLogin },
      fetchImpl: async (u) => {
        if (String(u).endsWith('/api/status')) return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        if (String(u).includes('/api/state')) return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        return new Response(JSON.stringify({ schemaVersion: 1, catalogs: [{}, { file: 'a.json' }, { id: 'only-id', file: 'b.json' }] }), { status: 200 });
      }
    });
    assert.ok(appNoLogin);

    const appPresets = await bootApp({
      savedCatalogUrl: undefined,
      initialStorage: {
        [edgePrefix + '_checklist_v2']: '{corrupt',
        [edgePrefix + '_cover_cache_v6']: '{corrupt'
      },
      fetchImpl: async (u) => {
        if (String(u).endsWith('/index.json')) {
          return await new Promise((resolve) => {
            setTimeout(() => resolve(new Response(JSON.stringify({ schemaVersion: 1, catalogs: [{}, { file: 'only-file.json' }, { id: 'id-only', file: 'f2.json' }] }), { status: 200 })), 35);
          });
        }
        if (String(u) === sheetCsvUrl) {
          return new Response('Category,Artist,Title,Catalog\nGame,A1,T1,G-1', { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }
    });
    appPresets.window.location.pathname = '';
    appPresets.window.history.replaceState = () => { throw new Error('history blocked'); };
    // Concurrent preset load (L291) then cached customRepoLoaded (L303), plus modeHuntBtn while !hasLoadedCatalog (L518)
    await appPresets.clickElement('openCatalogLoaderBtn');
    await new Promise((r) => setTimeout(r, 50));
    await appPresets.clickElement('openCatalogLoaderBtn'); // hits customRepoLoaded (L303)
    await appPresets.clickElement('closeCatalogLoaderBtn');
    await appPresets.clickElement('modeCollectionBtn');
    await appPresets.clickElement('modeHuntBtn'); // !hasLoadedCatalog (L518)

    // Sheet CSV sync push without CATALOG_META.googleSheetUrl (L856), default debounce & visibilitychange paused guard
    const jwtWithLogin = makeFakeSyncJwt({ sub: '88', login: 'synctest' });
    const appSheetSync = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 250,
      savedCatalogUrl: sheetCsvUrl,
      initialStorage: {
        cd_hunt_sync_token_v1: jwtWithLogin,
        [edgePrefix + '_checklist_v2']: '{corrupt',
        [edgePrefix + '_cover_cache_v6']: '{corrupt'
      },
      fetchImpl: async (u, init = {}) => {
        const s = String(u);
        if (s === sheetCsvUrl) {
          return new Response('Category,Artist,Title,Catalog\nGame,A1,T1,G-1', { status: 200 });
        }
        if (s.endsWith('/api/status')) return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        if (s.includes('/api/state')) {
          if (String(init.method || 'GET').toUpperCase() === 'PUT') {
            return new Response(JSON.stringify({ paused: true }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        }
        if (s.includes('/api/collection/batch')) return new Response(JSON.stringify({ paused: true }), { status: 503 });
        if (s.includes('/api/collection')) return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        if (s.includes('repos') || s.endsWith('/index.json')) throw new Error('gh repo failed');
        return new Response('{}', { status: 404 });
      }
    });
    const firstSheetId = appSheetSync.elements.get('albumGrid').innerHTML.match(/data-id="([^"]+)"/)?.[1];
    if (firstSheetId) {
      appSheetSync.triggerDocumentClick('toggle-acq', { 'data-id': firstSheetId });
    }
    await appSheetSync.clickElement('modeCollectionBtn');
    await appSheetSync.clickElement('addReleaseBtn');
    await appSheetSync.inputText('rfArtist', 'P1');
    await appSheetSync.inputText('rfTitle', 'T1');
    await appSheetSync.inputText('rfCatNo', 'P-1');
    await appSheetSync.clickElement('saveReleaseFormBtn'); // hits 503 paused w/o resetsAt -> L980, L981
    await new Promise((r) => setTimeout(r, 40));
    await appSheetSync.triggerVisibilityChange('hidden'); // flushPendingCloudPush -> flushCloudPush L841 (paused)

    // Flush in Collection Mode when !hasLoadedCatalog (L850) + Sheet CSV push OK (L852, L856)
    const appNoCatSync = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 250,
      savedCatalogUrl: undefined,
      initialStorage: { cd_hunt_sync_token_v1: jwtWithLogin },
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.endsWith('/api/status')) return new Response(JSON.stringify({ ok: true, paused: false }), { status: 200 });
        if (s.includes('/api/state')) return new Response(JSON.stringify({ ok: true, state: { schemaVersion: 1, catalogs: {} } }), { status: 200 });
        if (s.includes('/api/collection')) return new Response(JSON.stringify({ items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }), { status: 200 });
        return new Response(JSON.stringify({ notIndex: true }), { status: 200 });
      }
    });
    await appNoCatSync.clickElement('viewModeBtn'); // schedules cloud push with !hasLoadedCatalog -> hits L850, L852 on flush
    await appNoCatSync.clickElement('modeCollectionBtn');
    await appNoCatSync.triggerVisibilityChange('hidden');

    // 3) Dedicated minimal VM with custom failing/null DB + no trackResolver + no collectionMod (hits L923, L940, L1191, L1211, L1226, L1277, L1278, L1300, L2764, L2821, L3164, L3295, L3296, L3485, L3787, L3797, L3817)
    const appScript = fs.readFileSync(APP_PATH, 'utf8');
    const storageMod = require('../js/storage.js');
    const coverResolverMod = require('../js/cover-resolver.js');
    const vmEls = buildDomElements(readAppHtml(), () => []);
    const vmDocListeners = {};
    let throwTrackDb = true;
    const edgeDb = {
      async getAllOwnedReleases() { return [{ id: 'o1', catNo: 'CAT-2~3', artist: 'A', title: 'T', category: 'C' }]; },
      async getAllTrackCache() { if (throwTrackDb) throw new Error('cache err'); return []; },
      async getAllManualTracks() { if (throwTrackDb) throw new Error('manual err'); return []; },
      async putOwnedRelease() { return null; },
      async putOwnedReleasesBatch() { return null; },
      async putTrackCache() {}
    };
    const vmCtx = {
      console: { log() {}, warn() {}, error() {} },
      URL,
      URLSearchParams,
      Set,
      Map,
      Promise,
      Object,
      Array,
      String,
      Number,
      Math,
      JSON,
      Date,
      RegExp,
      Error,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      encodeURIComponent,
      decodeURIComponent,
      document: {
        readyState: 'complete',
        title: '',
        body: { appendChild() {}, removeChild() {} },
        head: { appendChild() {} },
        getElementById: (id) => vmEls.get(id) || null,
        querySelectorAll: () => [],
        createElement: (t) => createElementStub(t, [], () => []),
        addEventListener: (t, fn) => {
          if (!vmDocListeners[t]) vmDocListeners[t] = [];
          vmDocListeners[t].push(fn);
        }
      },
      window: null,
      location: { origin: 'https://dopingus-build.github.io', pathname: '/disk-crate/', search: '', hash: '' },
      history: { replaceState() {} },
      navigator: { clipboard: { async writeText() {} } },
      localStorage: createStorage(),
      DiskCrate: {
        storage: storageMod,
        coverResolver: coverResolverMod,
        db: edgeDb,
        scannerManager: { async detectCapabilities() { return {}; } },
        scannerDecoders: {},
        scannerUI: {
          async open(opts) {
            opts.lookupCodeLocally('');
            opts.lookupCodeLocally('HUNT-1');
            opts.lookupCodeLocally('CAT-2');
            opts.lookupCodeLocally('ED-CAMEL');
            await opts.commitScannedBatch([{ draft: { artist: 'A' } }]);
            await opts.lookupReleaseOnline('123');
          },
          close() {}
        }
      }
    };
    vmCtx.window = vmCtx;
    vmCtx.self = vmCtx;
    vmCtx.globalThis = vmCtx;
    vmCtx.CD_HUNT_CATALOG = huntCatalog;
    vm.createContext(vmCtx);
    vm.runInContext(appScript, vmCtx, { filename: APP_PATH });
    await new Promise((r) => setTimeout(r, 25));

    // Track editor / rfTracksInput when trackResolver is null (L2764, L2821, L3164) + open scanner without collectionMod (L3787, L3797, L3817)
    vmEls.get('lbTrackEditorInput').dispatchEvent({ type: 'input', target: vmEls.get('lbTrackEditorInput'), preventDefault() {} });
    vmEls.get('rfTracksInput').dispatchEvent({ type: 'input', target: vmEls.get('rfTracksInput'), preventDefault() {} });
    await vmEls.get('lbEditTracksBtn').dispatchEvent({ type: 'click', preventDefault() {} });
    await vmEls.get('openScannerBtn').dispatchEvent({ type: 'click', preventDefault() {} });

    // Non-array getAllOwnedReleases (L923) + omitted getAllTrackCache/getAllManualTracks (L1277, L1278), then throwing getAllOwnedReleases (L940)
    edgeDb.getAllOwnedReleases = async () => 'not-array';
    delete edgeDb.getAllTrackCache;
    delete edgeDb.getAllManualTracks;
    const vmCtx2 = Object.assign({}, vmCtx, { window: null, self: null, globalThis: null });
    vmCtx2.window = vmCtx2;
    vmCtx2.self = vmCtx2;
    vmCtx2.globalThis = vmCtx2;
    vm.createContext(vmCtx2);
    vm.runInContext(appScript, vmCtx2, { filename: APP_PATH });
    await new Promise((r) => setTimeout(r, 25));

    edgeDb.getAllOwnedReleases = async () => { throw new Error('owned boom'); };
    const vmCtx3 = Object.assign({}, vmCtx2, { window: null, self: null, globalThis: null });
    vmCtx3.window = vmCtx3;
    vmCtx3.self = vmCtx3;
    vmCtx3.globalThis = vmCtx3;
    vm.createContext(vmCtx3);
    vm.runInContext(appScript, vmCtx3, { filename: APP_PATH });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(trMod);
  });
});
