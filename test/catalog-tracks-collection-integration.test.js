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

describe('Phase 1 Track Lists UI, lazy MusicBrainz/iTunes resolution, IndexedDB cache, overrides, and track search', () => {
  function makeMockIDBFactory(backing = new Map()) {
    function makeReq() {
      return { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    }
    return {
      open(dbName) {
        const req = makeReq();
        queueMicrotask(() => {
          if (!backing.has(dbName)) {
            backing.set(dbName, new Map());
          }
          const storeData = backing.get(dbName);
          const dbObj = {
            objectStoreNames: {
              contains(name) { return storeData.has(name); }
            },
            createObjectStore(name) {
              if (!storeData.has(name)) storeData.set(name, new Map());
              return {};
            },
            transaction(storeName) {
              if (!storeData.has(storeName)) storeData.set(storeName, new Map());
              const map = storeData.get(storeName);
              const tx = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    get(key) {
                      const r = makeReq();
                      queueMicrotask(() => {
                        r.result = map.has(key) ? JSON.parse(JSON.stringify(map.get(key))) : undefined;
                        if (r.onsuccess) r.onsuccess();
                        if (tx.oncomplete) tx.oncomplete();
                      });
                      return r;
                    },
                    put(val) {
                      const r = makeReq();
                      queueMicrotask(() => {
                        map.set(val.releaseKey, JSON.parse(JSON.stringify(val)));
                        r.result = val.releaseKey;
                        if (r.onsuccess) r.onsuccess();
                        if (tx.oncomplete) tx.oncomplete();
                      });
                      return r;
                    },
                    delete(key) {
                      const r = makeReq();
                      queueMicrotask(() => {
                        map.delete(key);
                        if (r.onsuccess) r.onsuccess();
                        if (tx.oncomplete) tx.oncomplete();
                      });
                      return r;
                    },
                    getAll() {
                      const r = makeReq();
                      queueMicrotask(() => {
                        r.result = Array.from(map.values()).map((v) => JSON.parse(JSON.stringify(v)));
                        if (r.onsuccess) r.onsuccess();
                        if (tx.oncomplete) tx.oncomplete();
                      });
                      return r;
                    },
                    clear() {
                      const r = makeReq();
                      queueMicrotask(() => {
                        map.clear();
                        if (r.onsuccess) r.onsuccess();
                        if (tx.oncomplete) tx.oncomplete();
                      });
                      return r;
                    }
                  };
                }
              };
              return tx;
            },
            close() {}
          };
          req.result = dbObj;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      }
    };
  }

  it('renders embedded multi-disc catalog tracks expanded immediately and filters cards by track title without network requests', async () => {
    let fetchCalls = 0;
    const catalog = {
      schemaVersion: 1,
      meta: { title: 'Track Catalog Test' },
      items: [
        {
          id: 'tr-01',
          category: 'Anime Themes & Chara',
          artist: 'yama',
          artistJa: 'yama (ヤマ)',
          title: 'slash (Limited CD+BD)',
          titleJa: 'slash',
          regCatNo: 'SRCL-12539',
          catalog: 'SRCL-12539 (通常盤) / SRCL-12536~38 (初回 CD+BD)',
          barcode: '4547366611397',
          kana: 'ヤ / Y',
          filing: 'Look under ヤ',
          price: '¥500',
          tracks: [
            { disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 221000 },
            { disc: 1, mediaType: 'CD', number: 2, title: 'Hidden Coupling Star', titleJa: '隠れ星', artist: 'Guest Composer', durationMs: 252000, notes: 'Instrumental' },
            { disc: 2, mediaType: 'BD', number: 1, title: 'Non-Credit Opening', durationMs: 90000 }
          ]
        },
        {
          id: 'tr-02',
          category: 'J-Rock',
          artist: 'Asian Kung-Fu Generation',
          title: 'Sol-fa',
          regCatNo: 'KSCL-737',
          catalog: 'KSCL-737',
          kana: 'ア / A',
          filing: 'Look under ア',
          price: '¥400'
        }
      ]
    };

    const app = await bootApp({
      catalogObject: catalog,
      fetchImpl: async (url) => {
        fetchCalls++;
        throw new Error('Unexpected network call: ' + url);
      }
    });

    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbTracksToggleBtn').getAttribute('aria-expanded'), 'true');
    assert.equal(app.elements.get('lbTracksBody').classList.contains('hidden'), false);
    assert.equal(app.elements.get('lbTracksHeading').textContent, 'Track List (3 tracks · 2 discs)');
    assert.equal(app.elements.get('lbTrackSourceBadge').textContent, 'Catalog · SRCL-12539');
    assert.equal(app.elements.get('lbTrackDisclaimer').classList.contains('hidden'), true);

    const listHtml = app.elements.get('lbTracksList').innerHTML;
    assert.ok(listHtml.includes('Disc 1 · CD'));
    assert.ok(listHtml.includes('Disc 2 · BD'));
    assert.ok(listHtml.includes('Hidden Coupling Star'));
    assert.ok(listHtml.includes('隠れ星'));
    assert.ok(listHtml.includes('Guest Composer'));
    assert.ok(listHtml.includes('Instrumental'));
    assert.ok(listHtml.includes('4:12'));
    assert.equal(fetchCalls, 0);

    // Track title search (English + Japanese) matches album card and shows compact track chip in both Grid & 1-Col
    await app.inputText('searchInput', '隠れ星');
    assert.equal(app.elements.get('visibleCountText').textContent, 'Showing 1 of 2 physical covers');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('track-match-chip'));
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('Hidden Coupling Star'));

    await app.clickElement('viewModeBtn');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('track-match-chip'));
  });

  it('lazily resolves tracks from MusicBrainz and iTunes, switches sources cleanly, and persists manual overrides in IndexedDB without cloud pushes', async () => {
    const sharedBacking = new Map();
    const fetchedUrls = [];
    let cloudPutCount = 0;

    const catalog = {
      schemaVersion: 1,
      meta: { title: 'Lazy Track Hunt' },
      items: [
        {
          id: 'lz-01',
          category: 'Anime Themes & Chara',
          artist: 'Example Artist',
          artistJa: 'サンプル',
          title: 'Moonlight Single',
          regCatNo: 'LACM-24156',
          catalog: 'LACM-24156 (通常盤)',
          mbEditions: [{ catno: 'LACM-24156', label: '通常盤 Regular' }],
          itunesQuery: 'Moonlight Example Artist',
          requiredGroups: [['moonlight'], ['example']],
          kana: 'サ / S',
          filing: 'Look under サ',
          price: '¥500'
        }
      ]
    };

    const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const jwtPayload = Buffer.from(JSON.stringify({ purpose: 'session', sub: '101', login: 'alice', exp: 9999999999 })).toString('base64url');
    const fakeJwt = `${jwtHeader}.${jwtPayload}.sig`;

    function makeFetchImpl() {
      return async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        fetchedUrls.push({ url: u, method });
        if (u === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { ok: true, user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (u === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          cloudPutCount++;
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (u.startsWith('https://musicbrainz.org/ws/2/release/?query=catno%3ALACM-24156')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                releases: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Moonlight', status: 'Official', 'label-info': [{ 'catalog-number': 'LACM-24156' }] }]
              };
            }
          };
        }
        if (u.startsWith('https://musicbrainz.org/ws/2/release/11111111-1111-4111-8111-111111111111')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '11111111-1111-4111-8111-111111111111',
                title: 'Moonlight',
                'label-info': [{ 'catalog-number': 'LACM-24156' }],
                media: [
                  {
                    position: 1,
                    format: 'CD',
                    tracks: [
                      { position: 1, title: 'Moonlight Overture', length: 245000, 'artist-credit': [{ name: 'Example Artist' }] },
                      { position: 2, title: 'Moonlight Overture (Off Vocal)', length: 245000, 'artist-credit': [{ name: 'Example Artist' }] }
                    ]
                  }
                ]
              };
            }
          };
        }
        if (u.startsWith('https://itunes.apple.com/search?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                results: [
                  { collectionId: 999111, collectionName: 'Moonlight - EP', artistName: 'Example Artist' }
                ]
              };
            }
          };
        }
        if (u.startsWith('https://itunes.apple.com/lookup?id=999111')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                results: [
                  { wrapperType: 'collection', collectionId: 999111 },
                  { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: 'Moonlight (Digital Mix)', artistName: 'Example Artist', trackTimeMillis: 240000 }
                ]
              };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { releases: [], results: [] }; } };
      };
    }

    const app = await bootApp({
      catalogObject: catalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: fakeJwt },
      indexedDBImpl: makeMockIDBFactory(sharedBacking),
      fetchImpl: makeFetchImpl()
    });

    // Opening Crate Flip leaves empty Track List collapsed and fires zero MusicBrainz/iTunes tracklist requests
    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbTracksBody').classList.contains('hidden'), true);
    assert.equal(
      fetchedUrls.some((f) => f.url.includes('inc=recordings') || f.url.includes('itunes.apple.com/lookup')),
      false
    );

    // Expanding triggers lazy MusicBrainz fetch & caches into IndexedDB with zero cloud PUTs
    await app.clickElement('lbTracksToggleBtn');
    await app.flush();
    assert.equal(app.elements.get('lbTracksBody').classList.contains('hidden'), false);
    assert.equal(app.elements.get('lbTrackSourceBadge').textContent, 'MusicBrainz · LACM-24156');
    assert.ok(app.elements.get('lbTracksList').innerHTML.includes('Moonlight Overture'));
    assert.equal(app.elements.get('lbTrackDisclaimer').classList.contains('hidden'), true);
    assert.equal(cloudPutCount, 0);

    // Switching source loads iTunes and displays digital-vs-physical disclaimer
    await app.clickElement('lbSwitchTrackSourceBtn');
    await app.flush();
    assert.equal(app.elements.get('lbTrackSourceBadge').textContent, 'iTunes · Digital');
    assert.equal(app.elements.get('lbTrackDisclaimer').classList.contains('hidden'), false);
    assert.ok(app.elements.get('lbTrackDisclaimer').textContent.includes('may differ from physical CD'));
    assert.ok(app.elements.get('lbTracksList').innerHTML.includes('Moonlight (Digital Mix)'));

    // Edit & paste custom multi-disc override -> Layer 1 wins & persists across reload
    await app.clickElement('lbEditTracksBtn');
    assert.equal(app.elements.get('lbTrackEditorDrawer').classList.contains('hidden'), false);
    await app.inputText('lbTrackEditorInput', 'Disc 1 (CD)\n01. Custom Vocal Track (4:00)\nDisc 2 (BD)\n01. Live Footage (15:00)');
    assert.equal(app.elements.get('lbTrackEditorPreview').textContent, '2 tracks · 2 discs');
    await app.clickElement('saveManualTracksBtn');
    await app.flush();

    assert.equal(app.elements.get('lbTrackSourceBadge').textContent, 'Custom');
    assert.equal(app.elements.get('lbTrackDisclaimer').classList.contains('hidden'), true);
    assert.equal(app.elements.get('lbResetTracksBtn').classList.contains('hidden'), false);

    // Attempted auto-fetch does not overwrite active custom override
    const fetchCountBefore = fetchedUrls.length;
    await app.clickElement('lbFetchTracksBtn');
    assert.equal(fetchedUrls.length, fetchCountBefore);
    assert.ok(app.elements.get('toast').textContent.includes('Reset Override first'));

    // Second boot reading from shared IndexedDB restores Custom override offline and makes it searchable
    const appReload = await bootApp({
      catalogObject: catalog,
      indexedDBImpl: makeMockIDBFactory(sharedBacking),
      fetchImpl: async (url) => {
        throw new Error('Reload should use IndexedDB offline without fetching: ' + url);
      }
    });
    await appReload.clickElement('openCrateFlipBtn');
    assert.equal(appReload.elements.get('lbTrackSourceBadge').textContent, 'Custom');
    assert.ok(appReload.elements.get('lbTracksList').innerHTML.includes('Custom Vocal Track'));

    await appReload.inputText('searchInput', 'Live Footage');
    assert.equal(appReload.elements.get('visibleCountText').textContent, 'Showing 1 of 1 physical covers');
    assert.ok(appReload.elements.get('albumGrid').innerHTML.includes('Live Footage'));

    // Resetting override falls back cleanly to underlying cached iTunes entry
    await appReload.clickElement('lbResetTracksBtn');
    await appReload.flush();
    assert.equal(appReload.elements.get('lbTrackSourceBadge').textContent, 'iTunes · Digital');
    assert.equal(appReload.elements.get('lbResetTracksBtn').classList.contains('hidden'), true);
  });
});

describe('Phase 2 Owned Collection, Cross-Referencing, Graduation & Shared releaseKey Integration', () => {
  function makeMockIDBFactoryLocal(backing) {
    const state = backing || { stores: new Map() };
    function makeReq(executor) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        try { executor(req); } catch (err) { req.error = err; if (req.onerror) req.onerror({ target: req }); }
      });
      return req;
    }
    return {
      open() {
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          const dbObj = {
            objectStoreNames: { contains: (s) => state.stores.has(s) },
            createObjectStore: (s, opts) => {
              if (!state.stores.has(s)) state.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
              return { indexNames: { contains: () => true }, createIndex: () => {} };
            },
            transaction: (storeName) => {
              const storeMeta = state.stores.get(storeName);
              const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
              const storeApi = {
                get: (k) => makeReq((r) => { r.result = storeMeta.rows.has(k) ? JSON.parse(JSON.stringify(storeMeta.rows.get(k))) : undefined; if (r.onsuccess) r.onsuccess({ target: r }); }),
                put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
                delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
                clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
              };
              tx.objectStore = () => storeApi;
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
  }

  it('reuses shared releaseKey IndexedDB tracks across different Hunt catalogs and Collection without refetching, and enriches Sheet+JSON hybrid overlays', async () => {
    const sharedBacking = { stores: new Map() };
    const catJsonUrl = 'https://cdn.example/hybrid-tracks.json';
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/hybridTrackSheet/export?format=csv&gid=12';

    const hybridBaseCatalog = {
      schemaVersion: 1,
      meta: {
        title: 'Hybrid Overlay Catalog',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/hybridTrackSheet/edit#gid=12'
      },
      items: [
        {
          id: 'hyb-lacm-24156',
          category: 'Anime',
          artist: 'ChouCho',
          title: 'Moonlight',
          regCatNo: 'LACM-24156',
          catalog: 'LACM-24156 (通常盤)',
          barcode: '4540774241569',
          mbid: '11111111-1111-4111-8111-111111111111',
          trackSource: 'catalog',
          tracks: [
            { disc: 1, mediaType: 'CD', number: 1, title: 'Hybrid Overlay Opening', durationMs: 240000 }
          ],
          kana: 'チ',
          filing: 'Shelf A',
          price: '¥1,320'
        },
        {
          id: 'hyb-lazy',
          category: 'Anime',
          artist: 'yama',
          title: 'slash',
          regCatNo: 'SRCL-12539',
          catalog: 'SRCL-12539 (通常盤)',
          kana: 'ヤ',
          filing: 'Shelf B',
          price: '¥1,200'
        }
      ]
    };

    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title,Catalog Number,Where to Find,Price,Priority,Recommended Shops',
      'FALSE,Anime,ChouCho,Moonlight,LACM-24156,Shelf A,¥1320,High,Tower Records',
      'TRUE,Game,Capcom,Battle OST,CPCA-9001,Shelf C,¥2000,Med,Book Off'
    ].join('\n');

    let trackFetchCalls = 0;
    const appA = await bootApp({
      savedCatalogUrl: catJsonUrl,
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === catJsonUrl) return { ok: true, status: 200, async json() { return hybridBaseCatalog; } };
        if (u === sheetCsvUrl) return { ok: true, status: 200, async text() { return sheetCsv; } };
        if (u.startsWith('https://musicbrainz.org/ws/2/release/?query=catno%3ASRCL-12539')) {
          trackFetchCalls++;
          return {
            ok: true,
            status: 200,
            async json() {
              return { releases: [{ id: '99999999-9999-4999-8999-999999999999', title: 'slash', status: 'Official', 'label-info': [{ 'catalog-number': 'SRCL-12539' }] }] };
            }
          };
        }
        if (u.startsWith('https://musicbrainz.org/ws/2/release/99999999-9999-4999-8999-999999999999')) {
          trackFetchCalls++;
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '99999999-9999-4999-8999-999999999999',
                title: 'slash',
                'label-info': [{ 'catalog-number': 'SRCL-12539' }],
                media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Shared Cached slash Track', length: 215000 }] }]
              };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { releases: [], results: [] }; } };
      }
    });

    // Hybrid overlay kept JSON tracks/barcode/mbid while merging Sheet's priority & extra CPCA-9001 row
    for (let i = 0; i < 20 && !appA.elements.get('albumGrid').innerHTML.includes('ChouCho'); i++) {
      await appA.flush();
    }
    await appA.clickElement('openCrateFlipBtn');
    assert.equal(appA.elements.get('lbTrackSourceBadge').textContent, 'Catalog · LACM-24156');
    assert.ok(appA.elements.get('lbTracksList').innerHTML.includes('Hybrid Overlay Opening'));
    assert.equal(appA.elements.get('lbPriorityBadge').textContent, 'Priority: High');

    // Step to SRCL-12539, lazily fetch its tracks into shared IndexedDB track_cache
    await appA.clickElement('lbNextBtn');
    await appA.clickElement('lbTracksToggleBtn');
    await appA.flush();
    assert.ok(appA.elements.get('lbTracksList').innerHTML.includes('Shared Cached slash Track'));
    assert.ok(trackFetchCalls >= 1);

    // Boot completely different Catalog B (different ID 'alt-srcl') referencing the same SRCL-12539 offline
    const altCatalog = {
      schemaVersion: 1,
      meta: { title: 'Catalog B' },
      items: [
        {
          id: 'alt-srcl-different-id',
          category: 'Rock',
          artist: 'yama',
          title: 'slash (Re-Listed)',
          regCatNo: 'SRCL-12539',
          catalog: 'SRCL-12539',
          kana: 'ヤ',
          filing: 'Row 2',
          price: '¥1,100'
        }
      ]
    };

    const appB = await bootApp({
      catalogObject: altCatalog,
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking),
      fetchImpl: async (url) => {
        throw new Error('Catalog B & Collection must reuse shared releaseKey without fetching: ' + url);
      }
    });

    // Hunt Catalog B immediately renders SRCL-12539 tracks from shared IndexedDB cache
    await appB.clickElement('openCrateFlipBtn');
    assert.ok(appB.elements.get('lbTracksList').innerHTML.includes('Shared Cached slash Track'));

    // Switch to Collection mode and add SRCL-12539 with empty track editor -> shares releaseKey cache immediately
    await appB.clickElement('modeCollectionBtn');
    await appB.clickElement('addReleaseBtn');
    await appB.inputText('rfArtist', 'yama');
    await appB.inputText('rfTitle', 'slash');
    await appB.inputText('rfCatNo', 'SRCL-12539');
    await appB.clickElement('saveReleaseFormBtn');
    await appB.clickElement('openCrateFlipBtn');
    assert.ok(appB.elements.get('lbTracksList').innerHTML.includes('Shared Cached slash Track'));
  });

  it('supports Hunt <-> Collection mode switching, MB lookup, CRUD, graduation, Owned & Track Overlap badges, JSON Merge/Replace, and Sheet sync', async () => {
    const sharedBacking = { stores: new Map() };
    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Cross-Ref Hunt List' },
      items: [
        {
          id: 'hunt-01',
          category: 'Anime',
          artist: 'yama',
          title: 'slash',
          regCatNo: 'SRCL-12539',
          catalog: 'SRCL-12539 (通常盤)',
          kana: 'ヤ',
          filing: 'Shelf 1',
          price: '¥1,200',
          tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 210000 }]
        },
        {
          id: 'hunt-02',
          category: 'Anime',
          artist: 'yama',
          title: 'the meaning of life',
          regCatNo: 'SRCL-99999',
          catalog: 'SRCL-99999 (Limited)',
          kana: 'ヤ',
          filing: 'Shelf 2',
          price: '¥4,000',
          tracks: [
            { disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 210000 },
            { disc: 1, mediaType: 'CD', number: 2, title: 'Bonus Live Track', durationMs: 240000 }
          ]
        }
      ]
    };

    const ownedSheetCsv = [
      'Catalog Number,Edition,Category,Artist,Title,Barcode,Purchase Price,Purchase Shop,Purchase Date,Track Count,Notes',
      'SRCL-12539,通常盤 Regular,Anime,yama,slash,4547366000001,¥850,Book Off,2026-11-24,1,Updated shop note',
      'KICM-7777,初回盤,Game,Square,Imported Sheet Release,4988003000099,¥1900,Surugaya,2026-11-25,0,Mint'
    ].join('\n');

    const app = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://musicbrainz.org/ws/2/release/?query=barcode%3A4547366000001')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { releases: [{ id: '44444444-4444-4444-8444-444444444444', title: 'slash', barcode: '4547366000001' }] };
            }
          };
        }
        if (u.startsWith('https://musicbrainz.org/ws/2/release/44444444-4444-4444-8444-444444444444')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '44444444-4444-4444-8444-444444444444',
                title: 'slash',
                barcode: '4547366000001',
                'artist-credit': [{ name: 'yama' }],
                'label-info': [{ 'catalog-number': 'SRCL-12539' }],
                media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'slash', length: 210000 }] }]
              };
            }
          };
        }
        if (u === 'https://docs.google.com/spreadsheets/d/myOwnedSheet1/export?format=csv') {
          return { ok: true, status: 200, async text() { return ownedSheetCsv; } };
        }
        return { ok: true, status: 200, async json() { return { releases: [], results: [] }; } };
      }
    });

    // Switch to Collection -> Add release via Barcode Lookup
    await app.clickElement('modeCollectionBtn');
    assert.equal(app.elements.get('addReleaseBtn').classList.contains('hidden'), false);
    assert.equal(app.elements.get('progressBadge').textContent, '0 releases · 0 tracks');

    await app.clickElement('addReleaseBtn');
    await app.inputText('releaseLookupInput', '4547366000001');
    await app.clickElement('releaseLookupBtn');
    await app.clickLookupCandidate(0);
    assert.equal(app.elements.get('rfCatNo').value, 'SRCL-12539');
    assert.equal(app.elements.get('rfArtist').value, 'yama');
    await app.inputText('rfNotes', 'Original local note');
    await app.clickElement('saveReleaseFormBtn');

    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 1 track');

    // Add second release without tracks manually -> test quick filters
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'yama');
    await app.inputText('rfTitle', 'the meaning of life');
    await app.inputText('rfCatNo', 'SRCL-99900');
    await app.inputText('rfCategory', 'Anime');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '2 releases · 1 track');

    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'missing-tracks' });
    await app.flush();
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('SRCL-99900'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('SRCL-12539'), false);
    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'all' });
    await app.flush();

    // Switch back to Hunt -> Owned badge, Other Edition Owned badge, and Tracks Owned badge appear!
    await app.clickElement('modeHuntBtn');
    const huntHtml = app.elements.get('albumGrid').innerHTML;
    assert.ok(huntHtml.includes('✓ Owned'));
    assert.ok(huntHtml.includes('Other Ed. Owned (SRCL-99900)'));
    assert.ok(huntHtml.includes('Tracks Owned: 1/2'));

    // Open Crate Flip on hunt-02 -> verify #lbOwnedCrossRefBox & Graduate modal
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '1' });
    await app.flush();
    assert.equal(app.elements.get('lbOwnedCrossRefBox').classList.contains('hidden'), false);
    assert.ok(app.elements.get('lbOwnedCrossRefBox').innerHTML.includes('SRCL-99900'));
    assert.ok(app.elements.get('lbOwnedCrossRefBox').innerHTML.includes('SRCL-12539 (slash)'));
    await app.clickElement('lbGraduateBtn');
    assert.equal(app.elements.get('rfCatNo').value, 'SRCL-99999');
    await app.clickElement('saveReleaseFormBtn');
    await app.clickElement('closeLightboxBtn');

    // Check off both Hunt items, graduate physical via batch button (hunt-01 & hunt-02 already exact-owned -> batch button hidden cleanly)
    assert.equal(app.elements.get('batchGraduateBtn').classList.contains('hidden'), true);

    // Switch back to Collection -> Import Owned Google Sheet non-destructively (updates shop/notes while preserving slash tracks)
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('collectionBackupBtn');
    await app.inputText('ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/myOwnedSheet1/edit');
    await app.clickElement('importOwnedSheetBtn');
    await app.flush();

    assert.ok(app.elements.get('albumGrid').innerHTML.includes('KICM-7777'));
    // Add custom cover then soft-delete item via Crate Flip -> Undo via toast restores release & cover, then delete again cleanly
    await app.clickElement('openCrateFlipBtn');
    await app.inputText('customCoverInput', 'https://example.com/undo-cover.jpg');
    await app.clickElement('saveCustomCoverBtn');
    await app.clickElement('lbDeleteReleaseBtn');
    assert.equal(app.elements.get('toastActionBtn').textContent, 'Undo');
    assert.equal(app.elements.get('toastActionBtn').classList.contains('hidden'), false);
    await app.clickElement('toastActionBtn');
    assert.ok(app.elements.get('toast').textContent.includes('Restored'));
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('https://example.com/undo-cover.jpg'));
    await app.clickElement('lbDeleteReleaseBtn');
    await app.clickElement('closeLightboxBtn');

    // Test JSON Replace import (2-step arming + confirmation)
    await app.clickElement('collectionBackupBtn');
    const snapshotText = JSON.stringify({
      schemaVersion: 1,
      items: [{ id: 'own-replaced', artist: 'Replaced Artist', title: 'Replaced Title', category: 'Rock', catNo: 'REP-001' }]
    });
    await app.inputText('collectionBackupTextarea', snapshotText);
    await app.clickElement('importCollectionReplaceBtn');
    assert.ok(app.elements.get('importCollectionReplaceBtn').textContent.includes('Confirm Replace'));
    assert.equal(app.elements.get('collectionBackupModal').classList.contains('open'), true);
    await app.clickElement('importCollectionReplaceBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 0 tracks');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('REP-001'));
  });

  it('supports batch graduation (#batchGraduateBtn), Collection quick filters, owned custom cover persistence, and JSON Merge import + validation errors', async () => {
    const sharedBacking = { stores: new Map() };
    const huntCatalog = {
      schemaVersion: 1,
      meta: { title: 'Batch Grad Catalog' },
      items: [
        {
          id: 'p1',
          category: 'Anime',
          artist: 'Artist 1',
          title: 'Already Owned Disc',
          regCatNo: 'OWN-001',
          catalog: 'OWN-001',
          kana: 'ア',
          filing: 'Shelf A',
          price: '¥500',
          tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Owned Track 1' }]
        },
        {
          id: 'p2',
          category: 'Game',
          artist: 'Artist 2',
          title: 'Graduate With Cover & Tracks',
          regCatNo: 'GRAD-002',
          catalog: 'GRAD-002',
          kana: 'カ',
          filing: 'Shelf B',
          price: '¥1,200',
          tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Battle Theme' }]
        },
        {
          id: 'p3',
          category: 'Rock',
          artist: 'Artist 3',
          title: 'Trackless Graduate',
          regCatNo: 'GRAD-003',
          catalog: 'GRAD-003',
          kana: 'サ',
          filing: 'Shelf C',
          price: '¥800'
        },
        {
          id: 'd1',
          digitalOnly: true,
          category: 'Digital-Only',
          artist: 'Digital Artist',
          title: 'Digital Track',
          regCatNo: 'DIGITAL-ONLY',
          catalog: 'DIGITAL-ONLY',
          kana: 'ハ',
          filing: 'Digital',
          price: 'Digital Only'
        }
      ]
    };

    const app = await bootApp({
      catalogObject: huntCatalog,
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking)
    });

    // Seed p1 (OWN-001) in Collection beforehand
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Artist 1');
    await app.inputText('rfTitle', 'Already Owned Disc');
    await app.inputText('rfCatNo', 'OWN-001');
    await app.inputText('rfCategory', 'Anime');
    await app.inputText('rfNotes', 'Bought in Osaka');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '1 release · 0 tracks');

    // Back in Hunt mode: add a custom cover on p2, then check off p1, p2, p3, and digital d1
    await app.clickElement('modeHuntBtn');
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '1' });
    await app.flush();
    await app.clickElement('lbToggleCustomBtn');
    await app.inputText('customCoverInput', 'https://custom.example/hunt-grad-cover.jpg');
    await app.inputText('customCoverLabel', 'Usually Custom');
    await app.clickElement('saveCustomCoverBtn');
    await app.clickElement('closeLightboxBtn');

    app.triggerDocumentClick('toggle-acq', { 'data-id': 'p1' });
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'p2' });
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'p3' });
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'd1' });
    await app.flush();

    // Only p2 and p3 are un-owned physical items -> Move Found to Collection (2)
    assert.equal(app.elements.get('batchGraduateBtn').classList.contains('hidden'), false);
    assert.equal(app.elements.get('batchGraduateBtn').textContent, 'Move Found to Collection (2)');

    await app.clickElement('batchGraduateBtn');
    assert.ok(app.elements.get('toast').textContent.includes('Added 2 releases to Owned Collection'));
    assert.equal(app.elements.get('batchGraduateBtn').classList.contains('hidden'), true);

    // Switch to Collection -> verify 3 total releases (p1 not duplicated, d1 skipped, p2 kept cover + tracks)
    await app.clickElement('modeCollectionBtn');
    assert.equal(app.elements.get('progressBadge').textContent, '3 releases · 1 track');

    const dbClient = app.window.DiskCrate.db.createDbClient({
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking)
    });
    const allOwnedAfterGrad = await dbClient.getAllOwnedReleases();
    const grad2Row = allOwnedAfterGrad.find((r) => r.catNo === 'GRAD-002');
    assert.ok(grad2Row, 'GRAD-002 must exist in IndexedDB owned_releases');
    assert.equal(grad2Row.tracks[0].title, 'Battle Theme');
    assert.equal(grad2Row.customCovers.variants[0].url, 'https://custom.example/hunt-grad-cover.jpg');

    // Quick filters: has-tracks, missing-tracks, has-notes, all
    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'has-tracks' });
    await app.flush();
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('GRAD-002'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('GRAD-003'), false);

    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'missing-tracks' });
    await app.flush();
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('OWN-001'));
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('GRAD-003'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('GRAD-002'), false);

    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'has-notes' });
    await app.flush();
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('OWN-001'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('GRAD-003'), false);

    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'all' });
    await app.flush();

    // Add and then remove custom cover directly in Collection Crate Flip -> persists cleanly to IndexedDB
    const grad3RowBefore = (await dbClient.getAllOwnedReleases()).find((r) => r.catNo === 'GRAD-003');
    app.triggerDocumentClick('open-lb', { 'data-lb-catno': 'GRAD-003', 'data-lb-idx': '0' });
    // Ensure we open GRAD-003 cleanly by filtering search first so idx 0 is GRAD-003
    await app.inputText('searchInput', 'GRAD-003');
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('lbToggleCustomBtn');
    await app.inputText('customCoverInput', 'https://custom.example/col-only-cover.jpg');
    await app.inputText('customCoverLabel', 'Direct Collection Cover');
    await app.clickElement('saveCustomCoverBtn');
    await app.flush();

    const grad3WithCover = await dbClient.getOwnedRelease(grad3RowBefore.id);
    assert.equal(grad3WithCover.customCovers.variants[0].url, 'https://custom.example/col-only-cover.jpg');
    assert.equal(grad3WithCover.selectedVariant.url, 'https://custom.example/col-only-cover.jpg');

    app.triggerDocumentClick('del-var', { 'data-id': grad3RowBefore.id, 'data-idx': '0' });
    await app.flush();
    const grad3AfterDel = await dbClient.getOwnedRelease(grad3RowBefore.id);
    assert.equal(grad3AfterDel.customCovers, undefined);

    await app.clickElement('closeLightboxBtn');
    await app.clickElement('clearSearchBtn');

    // Collection Backup modal: invalid JSON & schema validation errors, then valid Merge import
    await app.clickElement('collectionBackupBtn');
    await app.inputText('collectionBackupTextarea', '{ broken json');
    await app.clickElement('importCollectionMergeBtn');
    assert.equal(app.elements.get('toast').textContent, 'Invalid JSON format');

    await app.inputText('collectionBackupTextarea', JSON.stringify({ schemaVersion: 99, items: [] }));
    await app.clickElement('importCollectionMergeBtn');
    assert.ok(app.elements.get('toast').textContent.startsWith('Validation failed:'));

    await app.inputText(
      'collectionBackupTextarea',
      JSON.stringify({
        schemaVersion: 1,
        items: [{ id: 'own-mrg-001', artist: 'Merge Artist', title: 'Merge Album', category: 'Rock', catNo: 'MRG-001' }]
      })
    );
    await app.clickElement('importCollectionMergeBtn');
    assert.equal(app.elements.get('collectionBackupModal').classList.contains('open'), false);
    assert.ok(app.elements.get('toast').textContent.includes('Collection import (merge): +1 added'));
    assert.equal(app.elements.get('progressBadge').textContent, '4 releases · 1 track');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('MRG-001'));
  });

  it('copies Collection Agent Link (&include=collection) and flushes debounced Collection writes immediately with keepalive on visibilitychange and pagehide', async () => {
    const sharedBacking = { stores: new Map() };
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const catalogUrl = 'https://cdn.example/sample-catalog.json';
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const shareUrl = 'https://cd-hunt-sync.tndo.workers.dev/api/share/tok_alice_123';
    const batchCalls = [];

    const app = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 5000,
      savedCatalogUrl: catalogUrl,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      indexedDBImpl: makeMockIDBFactoryLocal(sharedBacking),
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                user: { login: 'alice' },
                updatedAt: 1000,
                shareUrl,
                state: { schemaVersion: 1, updatedAt: 1000, activeCatalogUrl: catalogUrl, catalogs: {} }
              };
            }
          };
        }
        if (String(url).startsWith('https://cd-hunt-sync.tndo.workers.dev/api/collection') && method === 'GET') {
          return { ok: true, status: 200, async json() { return { ok: true, paused: false, items: [], hasMore: false, latestSeq: 0 }; } };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/collection/batch' && method === 'POST') {
          const parsed = JSON.parse(init.body);
          batchCalls.push({ keepalive: init.keepalive, count: parsed.items.length, ids: parsed.items.map((x) => x.id) });
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                ok: true,
                paused: false,
                accepted: parsed.items.map((x, i) => ({
                  id: x.id,
                  syncSeq: batchCalls.length * 10 + i + 1,
                  clientUpdatedAt: x.clientUpdatedAt,
                  deletedAt: x.deletedAt || null
                })),
                conflicts: [],
                latestSeq: batchCalls.length * 10 + parsed.items.length
              };
            }
          };
        }
        if (url === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    // Hunt mode Agent Link -> ?format=markdown without include=collection
    await app.clickElement('copyAgentLinkBtn');
    assert.equal(app.copiedTexts[0], `${shareUrl}?format=markdown`);

    // Collection mode Agent Link -> &include=collection
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('copyAgentLinkBtn');
    assert.equal(app.copiedTexts[1], `${shareUrl}?format=markdown&include=collection`);

    // Backup modal Copy Collection Agent Link button
    await app.clickElement('collectionBackupBtn');
    await app.clickElement('copyCollectionAgentLinkBtn');
    assert.equal(app.copiedTexts[2], `${shareUrl}?format=markdown&include=collection`);
    assert.equal(app.elements.get('toast').textContent, 'Copied Agent Collection status link');
    await app.clickElement('closeCollectionBackupBtn');

    // Add first Owned release (schedules 5s debounce -> 0 immediate POSTs) -> visibilitychange('hidden') flushes with keepalive: true
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Flush Artist 1');
    await app.inputText('rfTitle', 'Flush Album 1');
    await app.inputText('rfCatNo', 'FLSH-001');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(batchCalls.length, 0);

    await app.triggerVisibilityChange('hidden');
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].keepalive, true);

    // Add second Owned release -> pagehide flushes immediately with keepalive: true
    await app.clickElement('addReleaseBtn');
    await app.inputText('rfArtist', 'Flush Artist 2');
    await app.inputText('rfTitle', 'Flush Album 2');
    await app.inputText('rfCatNo', 'FLSH-002');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(batchCalls.length, 1);

    await app.triggerPageHide();
    assert.equal(batchCalls.length, 2);
    assert.equal(batchCalls[1].keepalive, true);
  });
});

describe('Hunt & Collection Pagination', () => {
  function makePagedHuntCatalog(physicalCount = 165, digitalCount = 2) {
    const items = [];
    for (let i = 1; i <= physicalCount; i++) {
      const code = String(i).padStart(3, '0');
      items.push({
        id: 'p-' + code,
        category: i <= 90 ? 'Game' : 'Anime',
        artist: 'Artist ' + code,
        title: 'Physical Disc ' + code,
        regCatNo: 'PG-' + code,
        catalog: 'PG-' + code,
        kana: 'あ',
        filing: 'Shelf ' + code,
        price: '¥1000'
      });
    }
    for (let j = 1; j <= digitalCount; j++) {
      const code = String(j).padStart(3, '0');
      items.push({
        id: 'd-' + code,
        category: 'Anime',
        artist: 'Digital Artist ' + code,
        title: 'Digital Drop ' + code,
        regCatNo: 'DIG-' + code,
        catalog: 'DIG-' + code,
        kana: 'い',
        filing: 'Streaming only',
        price: 'Digital',
        digitalOnly: true
      });
    }
    return {
      schemaVersion: 1,
      meta: { title: 'Paged Hunt Catalog' },
      items
    };
  }

  function makeLocalIdb(backing) {
    const state = backing || { stores: new Map() };
    function makeReq(executor) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        try { executor(req); } catch (err) { req.error = err; if (req.onerror) req.onerror({ target: req }); }
      });
      return req;
    }
    return {
      open() {
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          const dbObj = {
            objectStoreNames: { contains: (s) => state.stores.has(s) },
            createObjectStore: (s, opts) => {
              if (!state.stores.has(s)) state.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
              return { indexNames: { contains: () => true }, createIndex: () => {} };
            },
            transaction: (storeName) => {
              const storeMeta = state.stores.get(storeName);
              const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
              const storeApi = {
                get: (k) => makeReq((r) => { r.result = storeMeta.rows.has(k) ? JSON.parse(JSON.stringify(storeMeta.rows.get(k))) : undefined; if (r.onsuccess) r.onsuccess({ target: r }); }),
                put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
                delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
                getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
                clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
              };
              tx.objectStore = () => storeApi;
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
  }

  function makeSeededOwnedMap(count = 45) {
    const rows = new Map();
    for (let i = 1; i <= count; i++) {
      const code = String(i).padStart(2, '0');
      const id = 'own-' + code;
      const rec = {
        id,
        artist: 'Owned Artist ' + code,
        title: 'Owned Title ' + code,
        catNo: 'OWN-' + code,
        category: i <= 25 ? 'Game' : 'Anime',
        clientUpdatedAt: 100 + i,
        deletedAt: null
      };
      if (i === 1) {
        rec.tracks = [{ disc: 1, track: 1, title: 'Tracked Song One' }];
        rec.notes = 'Obi included';
      }
      if (i === 42) {
        rec.notes = 'Target 42';
      }
      rows.set(id, rec);
    }
    return rows;
  }

  it('paginates Hunt catalog with default 30/page, ellipsis collapse, pageSize persistence, and smooth scroll-to-top', async () => {
    const catalogObj = makePagedHuntCatalog(165, 2);
    const app = await bootApp({ catalogObject: catalogObj });
    const scrollCalls = [];
    app.window.scrollTo = (opts) => scrollCalls.push(opts);

    // Default 30 per page: 6 pages, no ellipsis, Digital-Only rendered separately below
    assert.equal(app.elements.get('pageSizeSelect').value, '30');
    assert.equal(app.elements.get('pagerTopBar').classList.contains('hidden'), false);
    assert.equal(app.elements.get('pagerBottomBar').classList.contains('hidden'), false);
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–30 of 165');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 6');
    assert.equal(app.elements.get('pagerTopPrevBtn').disabled, true);
    assert.equal(app.elements.get('pagerBottomPrevBtn').disabled, true);
    assert.equal(app.elements.get('pagerTopNextBtn').disabled, false);
    assert.equal(app.elements.get('pagerBottomNextBtn').disabled, false);
    assert.equal(app.elements.get('pagerBottomNumbers').innerHTML.includes('pager-ellipsis'), false);
    assert.ok(app.elements.get('pagerBottomNumbers').innerHTML.includes('data-page="6"'));

    const page1Cards = app.elements.get('albumGrid').innerHTML.match(/<article class="cd-card/g) || [];
    assert.equal(page1Cards.length, 30);
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('p-001'));
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('p-030'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('p-031'), false);
    assert.equal((app.elements.get('digitalGrid').innerHTML.match(/<article class="cd-card/g) || []).length, 2);

    // Prev on Page 1 is a no-op (no scroll)
    app.triggerDocumentClick('page-prev');
    await app.flush();
    assert.equal(scrollCalls.length, 0);

    // Next -> Page 2 scrolls smoothly to top and renders p-031..p-060
    app.triggerDocumentClick('page-next');
    await app.flush();
    assert.deepEqual(JSON.parse(JSON.stringify(scrollCalls)), [{ top: 0, behavior: 'smooth' }]);
    assert.equal(app.elements.get('pagerTopRange').textContent, '31–60 of 165');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 6');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('p-031'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('p-001'), false);

    // Prev -> Page 1
    app.triggerDocumentClick('page-prev');
    await app.flush();
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 6');
    assert.equal(scrollCalls.length, 2);

    // Change pageSizeSelect -> '20' (9 pages -> ellipsis branches: start, middle, end)
    const sizeSelect = app.elements.get('pageSizeSelect');
    sizeSelect.value = '20';
    sizeSelect.dispatchEvent({ type: 'change', target: sizeSelect });
    await app.flush();
    assert.equal(app.localStorage.getItem('disk_crate_page_size_v1'), '20');
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–20 of 165');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 9');
    let numsHtml = app.elements.get('pagerBottomNumbers').innerHTML;
    assert.equal((numsHtml.match(/pager-ellipsis/g) || []).length, 1);
    assert.ok(numsHtml.includes('data-page="2"') && numsHtml.includes('data-page="9"'));

    // Middle page 5 -> both ellipses (1, ..., 4, 5, 6, ..., 9)
    app.triggerDocumentClick('page-set', { 'data-page': '5' });
    await app.flush();
    numsHtml = app.elements.get('pagerBottomNumbers').innerHTML;
    assert.equal((numsHtml.match(/pager-ellipsis/g) || []).length, 2);
    assert.ok(numsHtml.includes('data-page="4"') && numsHtml.includes('data-page="6"'));
    assert.equal(app.elements.get('pagerTopRange').textContent, '81–100 of 165');

    // Clicking active page 5 again is a no-op
    const scrollBeforeNoop = scrollCalls.length;
    app.triggerDocumentClick('page-set', { 'data-page': '5' });
    await app.flush();
    assert.equal(scrollCalls.length, scrollBeforeNoop);

    // Final page 9 -> leading ellipsis only (1, ..., 8, 9) and partial tail 161-165
    app.triggerDocumentClick('page-set', { 'data-page': '9' });
    await app.flush();
    numsHtml = app.elements.get('pagerBottomNumbers').innerHTML;
    assert.equal((numsHtml.match(/pager-ellipsis/g) || []).length, 1);
    assert.ok(numsHtml.includes('data-page="8"') && numsHtml.includes('data-page="9"'));
    assert.equal(app.elements.get('pagerTopRange').textContent, '161–165 of 165');
    assert.equal(app.elements.get('pagerTopNextBtn').disabled, true);
    assert.equal(app.elements.get('pagerBottomNextBtn').disabled, true);

    // page-set without data-page falls back cleanly to Page 1
    app.triggerDocumentClick('page-set', {});
    await app.flush();
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 9');

    // Change pageSizeSelect -> 'all' (renders all 165 physical cards, keeps pagerTopBar range, hides nav & bottom bar)
    sizeSelect.value = 'all';
    sizeSelect.dispatchEvent({ type: 'change', target: sizeSelect });
    await app.flush();
    assert.equal(app.localStorage.getItem('disk_crate_page_size_v1'), 'all');
    assert.equal(app.elements.get('pagerTopBar').classList.contains('hidden'), false);
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–165 of 165');
    assert.equal(app.elements.get('pagerTopNav').classList.contains('hidden'), true);
    assert.equal(app.elements.get('pagerBottomBar').classList.contains('hidden'), true);
    assert.equal((app.elements.get('albumGrid').innerHTML.match(/<article class="cd-card/g) || []).length, 165);

    // Opening Lightbox while in 'all' mode leaves pagination unchanged
    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 167');

    // Reload with 'all' persisted in localStorage
    const allBoot = await bootApp({
      catalogObject: makePagedHuntCatalog(45, 0),
      initialStorage: { disk_crate_page_size_v1: 'all' }
    });
    assert.equal(allBoot.elements.get('pageSizeSelect').value, 'all');
    assert.equal((allBoot.elements.get('albumGrid').innerHTML.match(/<article class="cd-card/g) || []).length, 45);

    // Reload with invalid saved page size falls back to default 30 & works without window.scrollTo defined
    const fallbackBoot = await bootApp({
      catalogObject: makePagedHuntCatalog(45, 0),
      initialStorage: { disk_crate_page_size_v1: '999' }
    });
    assert.equal(fallbackBoot.elements.get('pageSizeSelect').value, '30');
    fallbackBoot.triggerDocumentClick('page-next');
    await fallbackBoot.flush();
    assert.equal(fallbackBoot.elements.get('pagerTopRange').textContent, '31–45 of 45');
  });

  it('syncs Crate Flip Lightbox across page boundaries, clamps filtered pages, and handles digital-only & catalog loader visibility', async () => {
    const app = await bootApp({ catalogObject: makePagedHuntCatalog(62, 2) });

    // Page 2 -> #openCrateFlipBtn opens item #31 (31 / 64), #lbPrevBtn crosses boundary back to Page 1
    app.triggerDocumentClick('page-set', { 'data-page': '2' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 3');

    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '31 / 64');
    await app.clickElement('lbPrevBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '30 / 64');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 3');
    await app.clickElement('closeLightboxBtn');

    // Opening a Digital-Only item in Lightbox does not alter physical grid page
    app.triggerDocumentClick('page-set', { 'data-page': '2' });
    await app.flush();
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '62' });
    await app.flush();
    assert.equal(app.elements.get('lbCounter').textContent, '63 / 64');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 3');
    await app.clickElement('closeLightboxBtn');

    // Category filter resets to Page 1; restoring All allows searching Digital-Only items
    app.triggerDocumentClick('set-cat', { 'data-cat': 'Game' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 3');
    app.triggerDocumentClick('set-cat', { 'data-cat': 'All' });
    await app.flush();

    // Search matching only Digital-Only items: pager hides & #openCrateFlipBtn falls back to index 0 (slice.length === 0)
    await app.inputText('searchInput', 'DIG-001');
    assert.equal(app.elements.get('pagerTopBar').classList.contains('hidden'), true);
    assert.equal(app.elements.get('pagerBottomBar').classList.contains('hidden'), true);
    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 1');
    await app.clickElement('closeLightboxBtn');

    // Search matching 0 items hides both pager bars; clear & reset restore grid
    await app.inputText('searchInput', 'no-such-release-xyz');
    assert.equal(app.elements.get('pagerTopBar').classList.contains('hidden'), true);
    assert.equal(app.elements.get('emptyState').classList.contains('hidden'), false);
    await app.clickElement('resetFiltersBtn');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 3');

    // Toggling acquired on Page 3 items under Hunting Only clamps back cleanly to Page 2
    await app.clickElement('huntingOnlyBtn');
    app.triggerDocumentClick('page-set', { 'data-page': '3' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '61–62 of 62');
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'p-061' });
    await app.flush();
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'p-062' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '31–60 of 60');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 2');

    // Opening Catalog Loader hides both pager bars
    await app.clickElement('openCatalogLoaderBtn');
    assert.equal(app.elements.get('pagerTopBar').classList.contains('hidden'), true);
    assert.equal(app.elements.get('pagerBottomBar').classList.contains('hidden'), true);
  });

  it('paginates Collection independently per mode, syncs Lightbox & scanner jumps, and clamps on delete', async () => {
    const dbBacking = {
      stores: new Map([
        ['owned_releases', { keyPath: 'id', rows: makeSeededOwnedMap(45) }]
      ])
    };
    const app = await bootApp({
      catalogObject: makePagedHuntCatalog(65, 0),
      indexedDBImpl: makeLocalIdb(dbBacking),
      initialStorage: { disk_crate_page_size_v1: '20' }
    });

    // Advance Hunt mode to Page 2
    app.triggerDocumentClick('page-next');
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 65');

    // Switch to Collection -> starts independently on Page 1 (1–20 of 45)
    await app.clickElement('modeCollectionBtn');
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–20 of 45');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '1 / 3');

    // Advance Collection to Page 2 (21–40 of 45)
    app.triggerDocumentClick('page-next');
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 45');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('own-21'));
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('own-01'), false);

    // Switch to Hunt -> Hunt is still on Page 2; switch back to Collection -> Collection is still on Page 2
    await app.clickElement('modeHuntBtn');
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 65');
    await app.clickElement('modeCollectionBtn');
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 45');

    // #openCrateFlipBtn in Collection opens first item of Page 2 (21 / 45); #lbPrevBtn syncs back to Page 1
    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '21 / 45');
    await app.clickElement('lbPrevBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '20 / 45');
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–20 of 45');
    await app.clickElement('closeLightboxBtn');

    // Collection quick filter resets Collection page to 1
    app.triggerDocumentClick('page-set', { 'data-page': '3' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '41–45 of 45');
    app.triggerDocumentClick('set-col-filter', { 'data-filter': 'has-tracks' });
    await app.flush();
    assert.equal(app.elements.get('pagerTopRange').textContent, '1–1 of 1');
    await app.clickElement('resetFiltersBtn');

    // Delete all 5 releases on Page 3 -> auto-clamps cleanly to Page 2 (21–40 of 40)
    app.triggerDocumentClick('page-set', { 'data-page': '3' });
    await app.flush();
    for (const delId of ['own-41', 'own-42', 'own-43', 'own-44', 'own-45']) {
      app.triggerDocumentClick('delete-owned', { 'data-id': delId });
      await app.flush();
    }
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 40');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 2');

    // Scanner onJumpToItem from Hunt into owned item #38 jumps to Lightbox 38 / 40 & syncs Collection Page 2
    let capturedScannerOpts = null;
    app.window.DiskCrate.scannerManager = {};
    app.window.DiskCrate.scannerDecoders = {};
    app.window.DiskCrate.scannerUI = { async open(o) { capturedScannerOpts = o; } };
    await app.clickElement('modeHuntBtn');
    await app.clickElement('openScannerBtn');
    capturedScannerOpts.onJumpToItem('owned', 'own-38');
    await app.flush();
    assert.equal(app.elements.get('lbCounter').textContent, '38 / 40');
    assert.equal(app.elements.get('pagerTopPageText').textContent, '2 / 2');
    assert.equal(app.elements.get('pagerTopRange').textContent, '21–40 of 40');
  });

  it('sorts Hunt and Collection items independently, resets page to 1, and restores saved sort preferences', async () => {
    const sortCatalog = {
      schemaVersion: 1,
      meta: { title: 'Sort Test Catalog' },
      items: [
        {
          id: 'h1',
          category: 'Anime',
          artist: 'Zed',
          title: 'Zeta',
          regCatNo: 'ZZ-2',
          catalog: 'ZZ-2',
          mbEditions: [{ catno: 'ZZ-2', label: '通常盤 Regular' }],
          kana: 'ゼ',
          filing: 'Shelf Z',
          price: '¥500',
          itunesQuery: 'Zed Zeta',
          requiredGroups: [['zeta'], ['zed']],
          priority: 'Low'
        },
        {
          id: 'h2',
          category: 'Anime',
          artist: 'Alpha',
          title: 'Beta',
          regCatNo: 'AA-1',
          catalog: 'AA-1',
          mbEditions: [{ catno: 'AA-1', label: '通常盤 Regular' }],
          kana: 'ア',
          filing: 'Shelf A',
          price: '¥600',
          itunesQuery: 'Alpha Beta',
          requiredGroups: [['beta'], ['alpha']],
          priority: 'High'
        },
        {
          id: 'h3',
          category: 'Game',
          artist: 'Mid',
          title: 'Alpha Song',
          regCatNo: 'MM-3',
          catalog: 'MM-3',
          mbEditions: [{ catno: 'MM-3', label: '通常盤 Regular' }],
          kana: 'ミ',
          filing: 'Shelf M',
          price: '¥700',
          itunesQuery: 'Mid Alpha Song',
          requiredGroups: [['alpha'], ['mid']],
          priority: 'Medium'
        }
      ]
    };

    const sharedBacking = { stores: new Map() };
    const app = await bootApp({ catalogObject: sortCatalog, indexedDBImpl: makeLocalIdb(sharedBacking) });
    const sortEl = app.elements.get('sortSelect');
    assert.equal(sortEl.value, 'default');

    // Hunt Priority sort puts AA-1 (High) before MM-3 (Medium) before ZZ-2 (Low)
    sortEl.value = 'priority';
    sortEl.dispatchEvent({ type: 'change', target: sortEl });
    await app.flush();
    const htmlPriority = app.elements.get('albumGrid').innerHTML;
    assert.ok(htmlPriority.indexOf('AA-1') < htmlPriority.indexOf('MM-3'));
    assert.ok(htmlPriority.indexOf('MM-3') < htmlPriority.indexOf('ZZ-2'));
    assert.equal(app.localStorage.getItem('disk_crate_hunt_sort_v1'), 'priority');

    // Switch to Collection & merge 2 releases, then sort by price-asc
    await app.clickElement('modeCollectionBtn');
    assert.equal(sortEl.value, 'default');
    assert.ok(sortEl.innerHTML.includes('Price (Low → High)'));
    await app.clickElement('collectionBackupBtn');
    await app.inputText(
      'collectionBackupTextarea',
      JSON.stringify({
        schemaVersion: 1,
        items: [
          { id: 'col-exp', artist: 'Expensive', title: 'High Price', category: 'OST', catNo: 'EXP-1', purchasePrice: '¥2,400', purchaseDate: '2026-01-01', createdAt: 10 },
          { id: 'col-cheap', artist: 'Bargain', title: 'Low Price', category: 'OST', catNo: 'CHP-1', purchasePrice: '¥500', purchaseDate: '2026-06-01', createdAt: 20 }
        ]
      })
    );
    await app.clickElement('importCollectionMergeBtn');
    sortEl.value = 'price-asc';
    sortEl.dispatchEvent({ type: 'change', target: sortEl });
    await app.flush();
    const colHtml = app.elements.get('albumGrid').innerHTML;
    assert.ok(colHtml.indexOf('CHP-1') < colHtml.indexOf('EXP-1'));
    assert.equal(app.localStorage.getItem('disk_crate_collection_sort_v1'), 'price-asc');

    // Switching back to Hunt restores Hunt sortSelect = 'priority'
    await app.clickElement('modeHuntBtn');
    assert.equal(app.elements.get('sortSelect').value, 'priority');

    // Fresh reload restores persisted sort preferences
    const reloaded = await bootApp({
      catalogObject: sortCatalog,
      initialStorage: Object.fromEntries(app.localStorage._store.entries()),
      indexedDBImpl: makeLocalIdb(sharedBacking)
    });
    assert.equal(reloaded.elements.get('sortSelect').value, 'priority');
    await reloaded.clickElement('modeCollectionBtn');
    assert.equal(reloaded.elements.get('sortSelect').value, 'price-asc');
  });

  it('renders Collection Stats Summary Strip, downloads owned-collection.csv, dismisses Collection modals via backdrop, and syncs quick-filter aria-pressed', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const downloads = [];
    class MockBlob {
      constructor(parts, opts) {
        this.text = parts.join('');
        this.type = opts && opts.type ? opts.type : '';
      }
    }
    const app = await bootApp({
      catalogObject: sampleCatalog,
      indexedDBImpl: makeLocalIdb({ stores: new Map() })
    });
    app.window.Blob = MockBlob;
    app.window.URL = {
      createObjectURL(blob) {
        downloads.push(blob);
        return 'blob:owned-csv-1';
      },
      revokeObjectURL() {}
    };

    const statsBar = app.elements.get('collectionStatsBar');
    assert.equal(statsBar.classList.contains('hidden'), true);

    await app.clickElement('modeCollectionBtn');
    // Empty collection keeps stats bar hidden
    assert.equal(statsBar.classList.contains('hidden'), true);

    // Import releases via #collectionBackupModal
    await app.clickElement('collectionBackupBtn');
    const backupModal = app.elements.get('collectionBackupModal');
    assert.equal(backupModal.classList.contains('open'), true);
    // Backdrop inner click keeps open; backdrop click closes it
    backupModal.dispatchEvent({ type: 'click', target: app.elements.get('collectionBackupTextarea') });
    assert.equal(backupModal.classList.contains('open'), true);
    backupModal.dispatchEvent({ type: 'click', target: backupModal });
    assert.equal(backupModal.classList.contains('open'), false);

    await app.clickElement('collectionBackupBtn');
    await app.inputText(
      'collectionBackupTextarea',
      JSON.stringify({
        schemaVersion: 1,
        items: [
          {
            id: 'col-st-1',
            artist: 'Stats Artist A',
            title: 'Stats Title 1',
            category: 'Game',
            catNo: 'ST-001',
            purchasePrice: '¥2,000',
            purchaseShop: 'Tower Records',
            tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Opening' }]
          },
          {
            id: 'col-st-2',
            artist: 'Stats Artist B',
            title: 'Stats Title 2',
            category: 'Game',
            catNo: 'ST-002',
            purchasePrice: '$10.00',
            purchaseShop: 'Disk Union'
          }
        ]
      })
    );
    await app.clickElement('importCollectionMergeBtn');

    assert.equal(statsBar.classList.contains('hidden'), false);
    assert.ok(statsBar.innerHTML.includes('Tracks:'));
    assert.ok(statsBar.innerHTML.includes('1/2 (50%)'));
    assert.ok(statsBar.innerHTML.includes('¥2,000'));
    assert.ok(statsBar.innerHTML.includes('Game (2)'));

    // Download CSV button creates CSV Blob matching Owned Sheet header
    await app.clickElement('collectionBackupBtn');
    await app.clickElement('downloadCollectionCsvBtn');
    assert.equal(downloads.length, 1);
    assert.ok(downloads[0].type.includes('text/csv'));
    assert.ok(downloads[0].text.startsWith('Catalog Number,Edition,Category,Artist,Title,Barcode,Purchase Price,Purchase Shop,Purchase Date,Track Count,Notes\n'));
    assert.ok(downloads[0].text.includes('ST-001'));
    assert.ok(app.elements.get('toast').textContent.includes('Downloaded owned-collection.csv'));

    // Quick-filter aria-pressed sync via wired filter buttons
    const qfRow = app.elements.get('collectionQuickFilters');
    const qfAll = app.elements.get('qfAll');
    const qfNoTracks = app.elements.get('qfNoTracks');
    if (qfRow && qfAll && qfNoTracks) {
      qfAll.setAttribute('data-filter', 'all');
      qfNoTracks.setAttribute('data-filter', 'no-tracks');
      qfRow.querySelectorAll = () => [qfAll, qfNoTracks];
      app.triggerDocumentClick('set-col-filter', { 'data-filter': 'no-tracks' });
      assert.equal(qfNoTracks.getAttribute('aria-pressed'), 'true');
      assert.equal(qfAll.getAttribute('aria-pressed'), 'false');
    }

    // #releaseFormModal backdrop click closes modal without saving
    await app.clickElement('addReleaseBtn');
    const rfModal = app.elements.get('releaseFormModal');
    assert.equal(rfModal.classList.contains('open'), true);
    rfModal.dispatchEvent({ type: 'click', target: app.elements.get('rfArtist') });
    assert.equal(rfModal.classList.contains('open'), true);
    rfModal.dispatchEvent({ type: 'click', target: rfModal });
    assert.equal(rfModal.classList.contains('open'), false);

    // Switching back to Hunt hides #collectionStatsBar again
    await app.clickElement('modeHuntBtn');
    assert.equal(statsBar.classList.contains('hidden'), true);
  });
});
