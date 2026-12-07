'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.join(__dirname, '..');
const { validateCollection, validateOwnedRelease, normalizeCatNo } = require('../js/validate.js');
const dbMod = require('../js/db.js');
const trackResolver = require('../js/track-resolver.js');
const sheetAdapter = require('../js/sheet-adapter.js');
const collectionMod = require('../js/collection.js');
const syncMod = require('../js/sync.js');

function makeMockIdbFactoryV2(backing) {
  const state = backing || {
    version: 0,
    stores: new Map(),
    indexes: new Map()
  };

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        executor(req);
      } catch (err) {
        req.error = err;
        if (req.onerror) req.onerror({ target: req });
      }
    });
    return req;
  }

  return {
    _state: state,
    open(_name, targetVersion) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, transaction: null };
      queueMicrotask(() => {
        const dbObj = {
          objectStoreNames: {
            contains: (s) => state.stores.has(s)
          },
          createObjectStore: (s, opts) => {
            if (!state.stores.has(s)) state.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
            if (!state.indexes.has(s)) state.indexes.set(s, new Set());
            const idxSet = state.indexes.get(s);
            return {
              indexNames: { contains: (idxName) => idxSet.has(idxName) },
              createIndex: (idxName) => { idxSet.add(idxName); }
            };
          },
          transaction: (storeName) => {
            const storeMeta = state.stores.get(storeName);
            const idxSet = state.indexes.get(storeName) || new Set();
            const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
            const storeApi = {
              indexNames: { contains: (idxName) => idxSet.has(idxName) },
              createIndex: (idxName) => { idxSet.add(idxName); },
              index: (idxName) => {
                if (!idxSet.has(idxName)) throw new Error('Missing index ' + idxName);
                const fieldMap = {
                  by_catNo: 'catNo',
                  by_barcode: 'barcode',
                  by_category: 'category',
                  by_dirty: 'dirty',
                  by_deletedAt: 'deletedAt'
                };
                const field = fieldMap[idxName];
                return {
                  getAll: (matchVal) =>
                    makeReq((r) => {
                      const all = Array.from(storeMeta.rows.values()).map((x) => JSON.parse(JSON.stringify(x)));
                      r.result = field ? all.filter((item) => item[field] === matchVal) : all;
                      if (r.onsuccess) r.onsuccess({ target: r });
                    })
                };
              },
              get: (k) =>
                makeReq((r) => {
                  r.result = storeMeta.rows.has(k) ? JSON.parse(JSON.stringify(storeMeta.rows.get(k))) : undefined;
                  if (r.onsuccess) r.onsuccess({ target: r });
                }),
              put: (val) =>
                makeReq((r) => {
                  storeMeta.rows.set(val[storeMeta.keyPath], JSON.parse(JSON.stringify(val)));
                  r.result = val[storeMeta.keyPath];
                  if (r.onsuccess) r.onsuccess({ target: r });
                }),
              delete: (k) =>
                makeReq((r) => {
                  storeMeta.rows.delete(k);
                  r.result = undefined;
                  if (r.onsuccess) r.onsuccess({ target: r });
                }),
              getAll: () =>
                makeReq((r) => {
                  r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v)));
                  if (r.onsuccess) r.onsuccess({ target: r });
                }),
              clear: () =>
                makeReq((r) => {
                  storeMeta.rows.clear();
                  r.result = undefined;
                  if (r.onsuccess) r.onsuccess({ target: r });
                })
            };
            tx.objectStore = () => storeApi;
            setTimeout(() => {
              if (tx.oncomplete) tx.oncomplete({ target: tx });
            }, 0);
            return tx;
          },
          close: () => {}
        };
        req.result = dbObj;
        req.transaction = {
          objectStore: (s) => dbObj.transaction(s).objectStore(s)
        };
        if (state.version < targetVersion && req.onupgradeneeded) {
          req.onupgradeneeded({ target: { result: dbObj }, oldVersion: state.version, newVersion: targetVersion });
          state.version = targetVersion;
        }
        if (req.onsuccess) req.onsuccess({ target: req });
      });
      return req;
    }
  };
}

describe('Phase 2 Collection Schema & Validator (collection.v1.schema.json + validate.js)', () => {
  it('ships valid collection.v1.schema.json and validates complete and empty Owned Collection snapshots', () => {
    const schemaPath = path.join(ROOT_DIR, 'schemas', 'collection.v1.schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    assert.equal(schema.properties.schemaVersion.const, 1);
    assert.equal(schema.$defs.OwnedRelease.required.includes('catNo'), true);

    assert.equal(normalizeCatNo(' lacm-24156～1 '), 'LACM-24156~1');

    const validEmpty = validateCollection({ schemaVersion: 1, items: [] });
    assert.equal(validEmpty.valid, true);

    const validFull = validateCollection({
      $schema: 'https://dopingus-build.github.io/disk-crate/schemas/collection.v1.schema.json',
      schemaVersion: 1,
      exportedAt: 1700000000000,
      meta: { title: 'My Shelf', ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit' },
      items: [
        {
          id: 'own-lacm-24156',
          artist: 'Example Artist',
          artistJa: 'サンプル',
          title: 'Moonlight Single',
          titleJa: 'ムーンライト',
          category: 'Anime OST',
          catNo: 'LACM-24156',
          editionLabel: '通常盤 Regular',
          barcode: '4540774241569',
          mbid: '11111111-1111-4111-8111-111111111111',
          trackSource: 'musicbrainz',
          tracks: [
            { disc: 1, mediaType: 'CD', number: 1, title: 'Moonlight', durationMs: 245000 },
            { disc: 2, mediaType: 'BD', number: 1, title: 'MV', notes: 'Blu-ray' }
          ],
          customCovers: {
            selectedIndex: 0,
            variants: [{ url: 'https://img.example/custom.jpg', label: 'Custom', catNo: 'LACM-24156', source: 'custom', isRegular: true }]
          },
          selectedVariant: { url: 'https://img.example/custom.jpg', selectedIndex: 0, label: 'Custom' },
          purchasePrice: '¥900',
          purchaseShop: 'Book Off',
          purchaseDate: '2026-11-20',
          notes: 'Mint with obi',
          createdAt: 1000,
          clientUpdatedAt: 2000,
          syncSeq: null,
          deletedAt: null
        }
      ]
    });
    assert.equal(validFull.valid, true, validFull.errors.join('; '));
  });

  it('rejects malformed Owned Collection snapshots, invalid fields, duplicates, and prohibited domains', () => {
    assert.equal(validateCollection(null).valid, false);
    const bad = validateCollection({
      schemaVersion: 2,
      exportedAt: -5,
      meta: 'wrong',
      items: [
        {
          id: 'bad id!',
          artist: '',
          title: 'Valid Title',
          category: 'Rock',
          catNo: '',
          barcode: '123',
          mbid: 'not-uuid',
          trackSource: 'discogs',
          tracks: [{ number: 0, title: '', mediaType: 'Vinyl' }],
          customCovers: { variants: [{ url: 'https://vgmdb.net/cover.jpg' }], selectedIndex: -1 },
          selectedVariant: { url: '' },
          clientUpdatedAt: -1
        },
        {
          id: 'dup-1',
          artist: 'A',
          title: 'B',
          category: 'C',
          catNo: 'CAT-1'
        },
        {
          id: 'dup-1',
          artist: 'A',
          title: 'B',
          category: 'C',
          catNo: 'CAT-2'
        }
      ]
    });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes('Unsupported schemaVersion')));
    assert.ok(bad.errors.some((e) => e.includes('barcode')));
    assert.ok(bad.errors.some((e) => e.includes('mbid')));
    assert.ok(bad.errors.some((e) => e.includes('trackSource')));
    assert.ok(bad.errors.some((e) => e.includes('vgmdb.net')));
    assert.ok(bad.errors.some((e) => e.includes('Duplicate item id')));

    const singleErrs = [];
    validateOwnedRelease(null, 0, new Set(), singleErrs);
    assert.ok(singleErrs.some((e) => e.includes('must be an object')));
  });
});

describe('IndexedDB v2 upgrade, owned_releases CRUD/indexes & sync_meta (js/db.js)', () => {
  it('upgrades existing v1 databases to v2 without losing track_cache and supports CRUD, indexes, tombstones, and sync_meta', async () => {
    const backing = {
      version: 1,
      stores: new Map([
        ['track_cache', { keyPath: 'releaseKey', rows: new Map([['catno:CPCA-1004', { releaseKey: 'catno:CPCA-1004', tracks: [{ number: 1, title: 'Preserved' }] }]]) }],
        ['manual_tracks', { keyPath: 'releaseKey', rows: new Map() }]
      ]),
      indexes: new Map()
    };

    const client = dbMod.createDbClient({ indexedDBImpl: makeMockIdbFactoryV2(backing) });
    assert.equal(client.isUsingFallback(), false);

    // Phase 1 track cache survives v1 -> v2 upgrade
    const cached = await client.getTrackCache('catno:CPCA-1004');
    assert.equal(cached.tracks[0].title, 'Preserved');

    const batchSaved = await client.putOwnedReleasesBatch([
      {
        id: 'own-1',
        artist: 'Artist A',
        title: 'Title A',
        category: 'OST',
        catNo: 'lacm-24156～1',
        barcode: '4540774-241569',
        clientUpdatedAt: 1000,
        dirty: 1
      },
      {
        id: 'own-2',
        artist: 'Artist B',
        title: 'Title B',
        category: 'OST',
        catNo: 'KSCL-737',
        deletedAt: 5000,
        clientUpdatedAt: 5000,
        dirty: 0
      }
    ]);
    assert.equal(batchSaved.length, 2);
    assert.equal(batchSaved[0].catNo, 'LACM-24156~1');
    assert.equal(batchSaved[0].barcode, '4540774241569');

    const active = await client.getAllOwnedReleases();
    assert.equal(active.length, 1);
    assert.equal(active[0].id, 'own-1');

    const withDeleted = await client.getAllOwnedReleases({ includeDeleted: true });
    assert.equal(withDeleted.length, 2);

    const dirty = await client.getDirtyOwnedReleases();
    assert.equal(dirty.length, 1);
    assert.equal(dirty[0].id, 'own-1');

    const byCat = await client.getOwnedReleasesByCatNo('LACM-24156〜1');
    assert.equal(byCat.length, 1);
    assert.equal(byCat[0].id, 'own-1');

    const byBc = await client.getOwnedReleasesByBarcode('4540774241569');
    assert.equal(byBc.length, 1);
    assert.equal(byBc[0].id, 'own-1');

    await client.putSyncMeta('collectionSync', { lastSyncSeq: 42, lastOwnedSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit' });
    const meta = await client.getSyncMeta('collectionSync');
    assert.equal(meta.lastSyncSeq, 42);
    await client.deleteSyncMeta('collectionSync');
    assert.equal(await client.getSyncMeta('collectionSync'), null);

    await client.deleteOwnedReleaseHard('own-2');
    assert.equal((await client.getAllOwnedReleases({ includeDeleted: true })).length, 1);
    await client.clearOwnedReleases();
    assert.equal((await client.getAllOwnedReleases()).length, 0);
    client.close();
  });

  it('supports owned_releases & sync_meta seamlessly in in-memory fallback mode', async () => {
    const client = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          throw new Error('SecurityError');
        }
      }
    });
    await client.putOwnedRelease({
      id: 'mem-1',
      artist: 'Mem',
      title: 'Fallback',
      category: 'Rock',
      catNo: 'kicm-1234',
      barcode: '4988003000001',
      dirty: 1
    });
    assert.equal(client.isUsingFallback(), true);
    assert.equal((await client.getOwnedRelease('mem-1')).catNo, 'KICM-1234');
    assert.equal((await client.getDirtyOwnedReleases()).length, 1);
    assert.equal((await client.getOwnedReleasesByCatNo('KICM-1234')).length, 1);
    assert.equal((await client.getOwnedReleasesByBarcode('4988003000001')).length, 1);
    await client.putSyncMeta('collectionSync', { lastSyncSeq: 7 });
    assert.equal((await client.getSyncMeta('collectionSync')).lastSyncSeq, 7);
  });
});

describe('Collection Domain Logic, Graduation & Cross-Referencing (js/collection.js + track-resolver lookup)', () => {
  it('graduates Hunt items keeping only custom covers, normalizes catalog codes, and cross-references exact/other/track overlaps', () => {
    assert.equal(trackResolver.deriveTrackReleaseKey({ catNo: 'LACM-24156' }), 'catno:LACM-24156');

    const huntItem = {
      id: 'hunt-srcl-12539',
      category: 'Anime',
      artist: 'yama',
      title: 'slash',
      titleJa: 'スラッシュ',
      catalog: 'SRCL-12539 (通常盤 Regular)',
      regCatNo: 'SRCL-12539',
      mbEditions: [{ catno: 'SRCL-12539', label: '通常盤 Regular' }, { catno: 'SRCL-12540', label: '期間生産限定 Anime' }],
      kana: 'ヤ',
      filing: 'Shelf A',
      price: '¥1,200'
    };

    const graduated = collectionMod.graduateHuntItemToOwned(
      huntItem,
      {
        activeVariant: { url: 'https://img.example/custom.jpg', label: '通常盤 Regular', catNo: 'SRCL-12539', source: 'custom' },
        effectiveTracksInfo: {
          tracks: [
            { disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 210000 },
            { disc: 1, mediaType: 'CD', number: 2, title: 'slash (Instrumental)', durationMs: 210000 }
          ],
          trackSource: 'musicbrainz'
        },
        customCoverEntry: {
          selectedIndex: 1,
          variants: [
            { url: 'https://coverartarchive.org/pub.jpg', label: 'Public', source: 'musicbrainz' },
            { url: 'https://img.example/custom.jpg', label: '通常盤 Regular', catNo: 'SRCL-12539', source: 'custom', isRegular: true }
          ]
        },
        purchasePrice: '¥950',
        purchaseShop: 'Book Off',
        purchaseDate: '2026-11-25',
        notes: 'With obi',
        existingIds: [],
        nowMs: 123456
      }
    );

    assert.equal(graduated.catNo, 'SRCL-12539');
    assert.equal(graduated.customCovers.variants.length, 1);
    assert.equal(graduated.customCovers.variants[0].url, 'https://img.example/custom.jpg');
    assert.equal(graduated.tracks.length, 2);

    const ownedBestAlbum = collectionMod.createOwnedRelease({
      id: 'own-best',
      artist: 'yama',
      title: 'the meaning of life',
      category: 'J-Pop',
      catNo: 'SRCL-12999～1',
      barcode: '4547366000001',
      tracks: [
        { disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 210000 },
        { disc: 1, mediaType: 'CD', number: 2, title: 'Another Song (TV Size)', durationMs: 90000 }
      ],
      trackSource: 'manual'
    });

    const idx = collectionMod.buildOwnedIndex([graduated, ownedBestAlbum], trackResolver);
    // Exact edition match via SRCL-12539
    const xrefExact = collectionMod.crossReferenceHuntItem(huntItem, idx, graduated.tracks, trackResolver);
    assert.equal(xrefExact.status, 'exact');
    assert.equal(xrefExact.matchedReleases[0].id, graduated.id);

    // Other-edition match (owned Limited/Disc1 SRCL-12999~1, hunting different pressing SRCL-88888 with same title + barcode fallback)
    const huntOther = {
      id: 'hunt-other',
      category: 'J-Pop',
      artist: 'yama',
      title: 'the meaning of life (Limited Edition)',
      catalog: 'SRCL-88888',
      regCatNo: 'SRCL-88888',
      tracks: [
        { disc: 1, mediaType: 'CD', number: 1, title: 'slash', durationMs: 210000 },
        { disc: 1, mediaType: 'CD', number: 2, title: 'Another Song', durationMs: 230000 }
      ]
    };
    const xrefOther = collectionMod.crossReferenceHuntItem(huntOther, idx, huntOther.tracks, trackResolver);
    assert.equal(xrefOther.status, 'other_edition');
    assert.equal(xrefOther.trackOverlap.exactCount, 1); // full "slash" exact match
    assert.equal(xrefOther.trackOverlap.variantCount, 1); // "Another Song" vs "Another Song (TV Size)" -> variant match

    // Base catalog code matching across fullwidth tilde
    const huntBase = { id: 'hunt-base', category: 'J-Pop', artist: 'Someone Else', title: 'Other', regCatNo: 'SRCL-12999', catalog: 'SRCL-12999' };
    const xrefBase = collectionMod.crossReferenceHuntItem(huntBase, idx, [], trackResolver);
    assert.equal(xrefBase.status, 'exact');
  });

  it('plans JSON Merge & Replace imports and non-destructive 11-column Owned Sheet merges', () => {
    const existing = [
      collectionMod.createOwnedRelease({
        id: 'own-lacm-1',
        artist: 'Artist One',
        artistJa: 'アーティスト',
        title: 'First Album',
        category: 'OST',
        catNo: 'LACM-1001',
        editionLabel: '初回盤',
        barcode: '4540774000011',
        mbid: '22222222-2222-4222-8222-222222222222',
        trackSource: 'musicbrainz',
        tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Preserved Local Track' }],
        customCovers: { variants: [{ url: 'https://img.example/keep.jpg', label: 'Keep', source: 'custom' }], selectedIndex: 0 }
      }, 1000),
      collectionMod.createOwnedRelease({
        id: 'own-to-remove',
        artist: 'Old Artist',
        title: 'Removed',
        category: 'OST',
        catNo: 'LACM-9999'
      }, 1000)
    ];

    const exported = collectionMod.exportCollectionJson(existing);
    assert.equal(validateCollection(exported).valid, true);
    assert.equal(exported.items.length, 2);

    // Replace import keeping only LACM-1001 (matched by catNo+editionLabel) and soft-deleting own-to-remove
    const replacePlan = collectionMod.planCollectionJsonImport(
      {
        schemaVersion: 1,
        items: [
          {
            id: 'external-id',
            artist: 'Artist One',
            title: 'First Album',
            category: 'OST',
            catNo: 'lacm-1001',
            editionLabel: '初回盤',
            notes: 'Updated note'
          }
        ]
      },
      existing,
      'replace',
      9000
    );
    assert.equal(replacePlan.ok, true);
    assert.equal(replacePlan.updatedCount, 1);
    assert.equal(replacePlan.deletedCount, 1);
    const updatedRec = replacePlan.toUpsert.find((r) => r.id === 'own-lacm-1');
    const deletedRec = replacePlan.toUpsert.find((r) => r.id === 'own-to-remove');
    assert.equal(updatedRec.notes, 'Updated note');
    assert.equal(deletedRec.deletedAt, 9000);

    // Owned 11-column Sheet CSV round-trip & non-destructive merge preserving tracks/mbid/customCovers
    const matrix = sheetAdapter.buildOwnedSheetRows([existing[0]]);
    assert.equal(matrix[0].length, 11);
    const csvText = matrix.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n') +
      '\n"KICM-2002","通常盤 Regular","Game OST","Composer (コンポーザー)","Battle OST","4988003000022","¥1,500","Surugaya","2026-11-24","0","New sheet row"';
    const parsedSheet = sheetAdapter.parseOwnedSheetCsv(csvText);
    assert.equal(parsedSheet.items.length, 2);

    const sheetPlan = collectionMod.planOwnedSheetMerge(
      [
        Object.assign({}, parsedSheet.items[0], { purchasePrice: '¥800', purchaseShop: 'Mandarake', notes: 'Sheet price edit' }),
        parsedSheet.items[1]
      ],
      existing,
      12000
    );
    assert.equal(sheetPlan.updatedCount, 1);
    assert.equal(sheetPlan.addedCount, 1);
    const mergedExisting = sheetPlan.toUpsert.find((r) => r.id === 'own-lacm-1');
    assert.equal(mergedExisting.purchaseShop, 'Mandarake');
    assert.equal(mergedExisting.tracks[0].title, 'Preserved Local Track');
    assert.equal(mergedExisting.mbid, '22222222-2222-4222-8222-222222222222');
    assert.equal(mergedExisting.customCovers.variants[0].url, 'https://img.example/keep.jpg');
  });

  it('looks up candidate releases via MusicBrainz barcode/catno and iTunes fallback', async () => {
    const queue = trackResolver.createRateLimitedQueue({ minIntervalMs: 0 });
    const mockFetchMb = async (url) => {
      if (url.includes('barcode%3A4540774241569')) {
        return {
          ok: true,
          async json() {
            return {
              releases: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Moonlight', barcode: '4540774241569' }]
            };
          }
        };
      }
      if (url.includes('/release/33333333-3333-4333-8333-333333333333')) {
        return {
          ok: true,
          async json() {
            return {
              id: '33333333-3333-4333-8333-333333333333',
              title: 'Moonlight',
              barcode: '4540774241569',
              'artist-credit': [{ name: 'ChouCho' }],
              'label-info': [{ 'catalog-number': 'LACM-24156' }],
              media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Moonlight Track', length: 220000 }] }]
            };
          }
        };
      }
      return { ok: true, async json() { return { releases: [] }; } };
    };

    const mbCandidates = await trackResolver.lookupReleaseCandidates('4540774241569', { fetchImpl: mockFetchMb, queue });
    assert.equal(mbCandidates.length, 1);
    assert.equal(mbCandidates[0].catNo, 'LACM-24156');
    assert.equal(mbCandidates[0].artist, 'ChouCho');
    assert.equal(mbCandidates[0].tracks.length, 1);

    // Fallback to iTunes when MusicBrainz returns nothing
    const mockFetchItunes = async (url) => {
      if (url.startsWith('https://musicbrainz.org')) {
        return { ok: true, async json() { return { releases: [] }; } };
      }
      if (url.startsWith('https://itunes.apple.com/search')) {
        return {
          ok: true,
          async json() {
            return { results: [{ collectionId: 901, artistName: 'Minami', collectionName: 'Crying for Rain', artworkUrl100: 'https://img.example/100x100bb.jpg' }] };
          }
        };
      }
      if (url.startsWith('https://itunes.apple.com/lookup')) {
        return {
          ok: true,
          async json() {
            return { results: [{ wrapperType: 'collection' }, { wrapperType: 'track', trackNumber: 1, trackName: 'Kawaki wo Ameku', trackTimeMillis: 251000 }] };
          }
        };
      }
      return { ok: false };
    };
    const itunesCandidates = await trackResolver.lookupReleaseCandidates('Minami Crying', { fetchImpl: mockFetchItunes, queue });
    assert.equal(itunesCandidates.length, 1);
    assert.equal(itunesCandidates[0].trackSource, 'itunes');
    assert.equal(itunesCandidates[0].coverUrl, 'https://img.example/600x600bb.jpg');
    assert.equal(itunesCandidates[0].tracks[0].title, 'Kawaki wo Ameku');
  });

  it('exposes window.DiskCrate.collection alongside strict window.CDHunt alias parity', () => {
    const sandbox = {};
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    for (const file of ['validate.js', 'cover-resolver.js', 'track-resolver.js', 'collection.js']) {
      vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'js', file), 'utf8'), sandbox);
    }
    assert.ok(sandbox.DiskCrate.collection.crossReferenceHuntItem);
    assert.equal(sandbox.CDHunt, sandbox.DiskCrate);
  });
});

describe('Frontend Collection Sync Client (js/sync.js)', () => {
  it('paginates GET /api/collection, chunks batches, reconciles LWW conflicts, and catches concurrent seq gaps', async () => {
    const client = dbMod.createDbClient({ indexedDBImpl: null });
    await client.putOwnedRelease({
      id: 'own-dirty-1',
      artist: 'A',
      title: 'Dirty Item',
      category: 'Rock',
      catNo: 'CAT-1',
      clientUpdatedAt: 2000,
      dirty: 1
    });
    await client.putOwnedRelease({
      id: 'own-conflict-stale',
      artist: 'B',
      title: 'Stale Local Edit',
      category: 'Rock',
      catNo: 'CAT-2',
      clientUpdatedAt: 1000,
      dirty: 1
    });

    let getCalls = 0;
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'GET' && u.includes('/api/collection?since=0')) {
        getCalls++;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              items: [{ id: 'own-srv-1', artist: 'S', title: 'Page 1', category: 'OST', catNo: 'SRV-1', clientUpdatedAt: 500, deletedAt: null, syncSeq: 1 }],
              nextCursor: 1,
              hasMore: true,
              latestSeq: 2
            };
          }
        };
      }
      if (method === 'GET' && u.includes('/api/collection?since=1')) {
        getCalls++;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              items: [{ id: 'own-srv-2', artist: 'S2', title: 'Page 2', category: 'OST', catNo: 'SRV-2', clientUpdatedAt: 600, deletedAt: null, syncSeq: 2 }],
              nextCursor: 2,
              hasMore: false,
              latestSeq: 2
            };
          }
        };
      }
      // Follow-up pull triggered when another device inserted sync_seq=3 concurrently before our push got sync_seq=4
      if (method === 'GET' && u.includes('/api/collection?since=2')) {
        getCalls++;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              items: [{ id: 'own-concurrent-3', artist: 'C', title: 'Concurrent', category: 'OST', catNo: 'CON-3', clientUpdatedAt: 1900, deletedAt: null, syncSeq: 3 }],
              nextCursor: 4,
              hasMore: false,
              latestSeq: 4
            };
          }
        };
      }
      if (method === 'POST' && u.endsWith('/api/collection/batch')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              accepted: [{ id: 'own-dirty-1', syncSeq: 4, clientUpdatedAt: 2000, deletedAt: null }],
              conflicts: [
                {
                  id: 'own-conflict-stale',
                  reason: 'stale_client_timestamp',
                  serverItem: { id: 'own-conflict-stale', artist: 'B', title: 'Server Newer Edit', category: 'Rock', catNo: 'CAT-2', clientUpdatedAt: 5000, deletedAt: null, syncSeq: 3 }
                }
              ],
              latestSeq: 4
            };
          }
        };
      }
      throw new Error('Unexpected fetch ' + method + ' ' + u);
    };

    const res = await syncMod.syncOwnedCollection(client, 'https://sync.example', 'tok', mockFetch);
    assert.equal(res.ok, true);
    assert.equal(getCalls, 3);
    assert.equal(res.latestSeq, 4);
    assert.equal(res.conflictCount, 1);

    const dirtyLeft = await client.getDirtyOwnedReleases();
    assert.equal(dirtyLeft.length, 0);
    assert.equal((await client.getOwnedRelease('own-conflict-stale')).title, 'Server Newer Edit');
    assert.equal((await client.getOwnedRelease('own-concurrent-3')).catNo, 'CON-3');
    assert.equal((await client.getSyncMeta('collectionSync')).lastSyncSeq, 4);

    // Verify 429, 503, and Sheet sync error paths cleanly
    const rateRes = await syncMod.pushCollectionBatch('https://sync.example', 'tok', [{ id: 'x', clientUpdatedAt: 1, deletedAt: 1 }], async () => ({
      ok: false,
      status: 429,
      async json() { return { retryAfterSeconds: 45 }; }
    }), { keepalive: true });
    assert.equal(rateRes.rateLimited, true);
    assert.equal(rateRes.retryAfterSeconds, 45);

    const sheetSkipped = await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'https://docs.google.com/spreadsheets/d/abc/edit', async () => ({
      ok: true,
      status: 200,
      async json() { return { ok: false, skipped: true, reason: 'service_account_not_configured' }; }
    }));
    assert.equal(sheetSkipped.skipped, true);

    // Complete error coverage for pullCollectionPage, pushCollectionBatch, and pushOwnedSheetSync
    assert.equal((await syncMod.pullCollectionPage('', 'tok', 0)).offline, true);
    assert.equal((await syncMod.pullCollectionPage('https://sync.example', 'tok', 0, 10, async () => ({ ok: false, status: 401 }))).unauthorized, true);
    assert.equal((await syncMod.pullCollectionPage('https://sync.example', 'tok', 0, 10, async () => ({ ok: false, status: 503, async json() { return { paused: true, resetsAt: 'later' }; } }))).paused, true);
    assert.equal((await syncMod.pullCollectionPage('https://sync.example', 'tok', 0, 10, async () => ({ ok: false, status: 500, async json() { return { error: 'boom' }; } }))).error, 'boom');
    assert.equal((await syncMod.pullCollectionPage('https://sync.example', 'tok', 0, 10, async () => { throw new Error('net down'); })).offline, true);

    assert.equal((await syncMod.pushCollectionBatch('', 'tok', [])).offline, true);
    assert.equal((await syncMod.pushCollectionBatch('https://sync.example', 'tok', [], async () => ({ ok: false, status: 401 }))).unauthorized, true);
    assert.equal((await syncMod.pushCollectionBatch('https://sync.example', 'tok', [], async () => ({ ok: false, status: 413 }))).payloadTooLarge, true);
    assert.equal((await syncMod.pushCollectionBatch('https://sync.example', 'tok', [], async () => ({ ok: false, status: 503, async json() { return { paused: true }; } }))).paused, true);
    assert.equal((await syncMod.pushCollectionBatch('https://sync.example', 'tok', [], async () => ({ ok: false, status: 500, async json() { return { error: 'srv' }; } }))).error, 'srv');
    assert.equal((await syncMod.pushCollectionBatch('https://sync.example', 'tok', [], async () => { throw new Error('net'); })).offline, true);

    assert.equal((await syncMod.pushOwnedSheetSync('', 'tok', 'u')).offline, true);
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => ({ ok: false, status: 401 }))).unauthorized, true);
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => ({ ok: false, status: 429, async json() { return { retryAfterSeconds: 30 }; } }))).rateLimited, true);
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => ({ ok: false, status: 503, async json() { return { paused: true }; } }))).paused, true);
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => ({ ok: false, status: 502, async json() { return { error: 'sheet fail' }; } }))).error, 'sheet fail');
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => ({ ok: true, status: 200, async json() { return { ok: true, writtenRows: 3, tabTitle: 'Owned' }; } }))).writtenRows, 3);
    assert.equal((await syncMod.pushOwnedSheetSync('https://sync.example', 'tok', 'u', async () => { throw new Error('offline'); })).offline, true);
  });

  it('rejects malformed collection root fields, customCovers, selectedVariant, and release timestamps in validateCollection', () => {
    const rootErrs = validateCollection({
      $schema: '',
      exportedAt: -1,
      meta: { title: 99, ownedSheetUrl: 123, exportedBy: false },
      items: 'not-array'
    });
    assert.equal(rootErrs.valid, false);
    assert.ok(rootErrs.errors.some((e) => e.includes('$schema')));
    assert.ok(rootErrs.errors.some((e) => e.includes('schemaVersion is required')));
    assert.ok(rootErrs.errors.some((e) => e.includes('items must be an array')));

    const floatVer = validateCollection({ schemaVersion: 1.5, items: [] });
    assert.equal(floatVer.valid, false);
    assert.ok(floatVer.errors.some((e) => e.includes('must be an integer')));

    const itemErrs = validateCollection({
      schemaVersion: 1,
      items: [
        null,
        {
          id: 'bad id!',
          artist: 'A',
          title: 'T',
          category: 'OST',
          catNo: 'C-1',
          notes: 42,
          barcode: 123,
          mbid: 456,
          trackSource: 'bad-src',
          createdAt: -1,
          clientUpdatedAt: -1,
          syncSeq: -1,
          deletedAt: -1,
          customCovers: 'bad',
          selectedVariant: { url: 'https://ok.example/cover.jpg', selectedIndex: -1, label: 9 }
        },
        {
          id: 'ok-1',
          artist: 'A',
          title: 'T',
          category: 'OST',
          catNo: 'C-2',
          customCovers: {
            selectedIndex: -1,
            variants: [
              { url: '' },
              { url: 'https://ok.example/v.jpg', label: 1, catNo: 2, source: 3, isRegular: 'yes' }
            ]
          },
          selectedVariant: 'bad'
        }
      ]
    });
    assert.equal(itemErrs.valid, false);
    assert.ok(itemErrs.errors.some((e) => e.includes('must be an object')));
    assert.ok(itemErrs.errors.some((e) => e.includes('customCovers')));
    assert.ok(itemErrs.errors.some((e) => e.includes('selectedVariant')));
    assert.ok(itemErrs.errors.some((e) => e.includes('syncSeq')));
    assert.ok(itemErrs.errors.some((e) => e.includes('deletedAt')));
  });

  it('covers collection, db, and sync edge branches, error statuses, IDB lifecycle callbacks, and fallback paths', async () => {
    // 1) Standalone VM load of js/collection.js without CommonJS validate/trackResolver -> covers lines 12, 17, 753
    const colPath = path.join(ROOT_DIR, 'js', 'collection.js');
    const sbCol = { window: null, self: null, globalThis: null, CDHunt: {} };
    sbCol.window = sbCol;
    sbCol.self = sbCol;
    sbCol.globalThis = sbCol;
    vm.runInNewContext(fs.readFileSync(colPath, 'utf8'), sbCol, { filename: colPath });
    const colVm = sbCol.DiskCrate.collection;

    assert.equal(colVm.generateReleaseId('', null), 'own-release');
    assert.equal(collectionMod.generateReleaseId('CAT-1', new Map([['own-cat-1', 1], ['own-cat-1-2', 2]])), 'own-cat-1-3');
    assert.equal(collectionMod.generateReleaseId('CAT-1', ['own-cat-1']), 'own-cat-1-2');
    assert.equal(collectionMod.generateReleaseId('CAT-1', [{ id: 'own-cat-1' }]), 'own-cat-1-2');

    const cyc = {};
    cyc.self = cyc;
    const recDef = collectionMod.createOwnedRelease(null);
    assert.equal(recDef.catNo, 'UNCATALOGED');
    const recCirc = collectionMod.createOwnedRelease({
      artist: 'A',
      title: 'T',
      catNo: 'CIRC~1',
      accent: '#fff',
      trackSource: 'catalog',
      customCovers: { variants: [{ url: 'https://ok.example/c.jpg', source: 'custom' }] },
      dirty: 0
    });
    assert.equal(recCirc.customCovers.variants[0].source, 'custom');
    assert.equal(collectionMod.ownedToDisplayItem(null), null);
    assert.ok(collectionMod.ownedToDisplayItem({ id: 'x', catNo: '' }).requiredGroups.length === 1);

    const gradFallback = collectionMod.graduateHuntItemToOwned({ artist: 'H', title: 'HT' }, {
      customCoverEntry: { variants: [null, { url: 'https://ok.example/g.jpg', source: 'custom' }], selectedIndex: 1 },
      effectiveTracksInfo: { tracks: [{ number: 1, title: 'T' }], trackSource: 'manual' },
      notes: 'Note'
    });
    assert.equal(gradFallback.catNo, 'UNCATALOGED');
    assert.equal(gradFallback.customCovers.variants[0].label, 'Custom Jacket');
    assert.equal(collectionMod.graduateHuntItemToOwned(null).artist, 'Unknown Artist');

    // crossReferenceHuntItem CJK compact + variant + matched-release tie-breaking + planCollectionJsonImport + planOwnedSheetMerge
    const ownedIdx = collectionMod.buildOwnedIndex([
      null,
      { id: 'del', catNo: 'DEL-1', deletedAt: 100 },
      { id: 'ow-1', artist: 'A', title: 'S', catNo: 'CAT-1', editionLabel: 'Regular', barcode: '4547366000011', tracks: [{ number: 1, title: 'ア イ', titleJa: 'アイ' }] },
      { id: 'ow-2', artist: 'B', title: 'U', catNo: 'CAT-1', editionLabel: 'Limited', tracks: [{ number: 1, title: 'Song' }, { number: 2, title: '' }] }
    ], trackResolver);
    const xrefCjk = collectionMod.crossReferenceHuntItem(
      { id: 'h1', digitalOnly: false, barcode: '4547366000011', artist: 'A', title: 'S', mbEditions: [{ catNo: 'CAT-X' }] },
      ownedIdx,
      [{ number: 1, title: 'アイ', titleJa: 'アイ' }, { number: 2, title: 'Song (Instrumental)' }, { number: 3, title: '' }],
      trackResolver
    );
    assert.equal(xrefCjk.status, 'exact');
    assert.equal(xrefCjk.trackOverlap.exactCount, 1);
    assert.equal(xrefCjk.trackOverlap.variantCount, 1);
    assert.equal(collectionMod.crossReferenceHuntItem(null, ownedIdx).status, 'none');

    // Circular cloneJson trigger inside sanitizeOwnedForExport / exportCollectionJson (catches JSON cycle -> returns val)
    assert.equal(collectionMod.exportCollectionJson([cyc]).items.length, 1);
    assert.equal(collectionMod.planCollectionJsonImport({ schemaVersion: 2, items: [] }, []).ok, false);
    const repPlan = collectionMod.planCollectionJsonImport(
      { schemaVersion: 1, items: [{ id: 'ow-1', artist: 'A', title: 'S', category: 'OST', catNo: 'CAT-1', barcode: '', mbid: '' }] },
      [{ id: 'ow-1', createdAt: 50, syncSeq: 3, clientUpdatedAt: 90, catNo: 'CAT-1' }, { id: 'ow-old', artist: 'Old', title: 'Old', category: 'OST', catNo: 'OLD-1' }],
      'replace',
      200
    );
    assert.equal(repPlan.ok, true);
    assert.equal(repPlan.deletedCount, 1);

    const sheetMergePlan = collectionMod.planOwnedSheetMerge(
      [
        null,
        { catNo: '' },
        { catNo: 'CAT-1', editionLabel: 'Limited', category: 'Rock', artist: 'B2', artistJa: 'ビー', title: 'U2', titleJa: 'ユー', barcode: '4547366000099', purchasePrice: '¥900', purchaseShop: 'Shop', purchaseDate: '2026-01-01', notes: 'N' },
        { catNo: 'NEW-CAT', barcode: '4547366000011', notes: '' }
      ],
      [
        null,
        { id: 'del', deletedAt: 50 },
        { id: 'ow-1', artist: 'A', title: 'S', catNo: 'CAT-1', editionLabel: 'Regular', barcode: '4547366000011' },
        { id: 'ow-2', artist: 'B', title: 'U', catNo: 'CAT-1', editionLabel: 'Limited' }
      ],
      500
    );
    assert.equal(sheetMergePlan.updatedCount, 2);

    // 2) db.js: memory fallback empty/null guards + IDB onupgradeneeded fallback/onclose/req.onerror/tx.onerror/tx.onabort/throws
    const memDb = dbMod.createDbClient({ indexedDBImpl: null });
    assert.equal(await memDb.getTrackCache(''), null);
    assert.equal(await memDb.putTrackCache(null), null);
    assert.equal(await memDb.deleteTrackCache(''), false);
    assert.equal(await memDb.deleteTrackCache('nonexistent'), true);
    assert.equal(await memDb.getManualTracks(''), null);
    assert.equal(await memDb.putManualTracks(null), null);
    assert.equal(await memDb.deleteManualTracks(''), false);
    assert.equal(await memDb.getOwnedRelease(''), null);
    assert.equal(await memDb.getOwnedRelease('missing'), null);
    assert.equal(await memDb.putOwnedRelease(null), null);
    assert.deepEqual(await memDb.putOwnedReleasesBatch([]), []);
    assert.deepEqual(await memDb.putOwnedReleasesBatch('bad'), []);
    assert.equal(await memDb.deleteOwnedReleaseHard(''), false);
    assert.deepEqual(await memDb.getOwnedReleasesByCatNo(''), []);
    assert.deepEqual(await memDb.getOwnedReleasesByBarcode(''), []);
    assert.equal(await memDb.getSyncMeta(''), null);
    assert.equal(await memDb.putSyncMeta('', {}), null);
    assert.equal(await memDb.deleteSyncMeta(''), false);
    assert.equal(await memDb.clearScannerCoverIndex(), false);
    await memDb.putOwnedRelease({ id: 'cyc-id', catNo: 'CYC', barcode: '4547366000888', bad: cyc });
    assert.equal((await memDb.getOwnedReleasesByCatNo('cyc')).length, 1);
    assert.equal((await memDb.getOwnedReleasesByBarcode('4547366000888')).length, 1);

    // IndexedDB req.onerror -> falls back cleanly
    const errOpenDb = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          const req = { result: null, error: new Error('open denied'), onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => { if (req.onerror) req.onerror({ target: req }); });
          return req;
        }
      }
    });
    assert.equal(await errOpenDb.getTrackCache('k'), null);
    assert.equal(errOpenDb.isUsingFallback(), true);

    // IndexedDB lifecycle: onclose, req.transaction index creation, store errors -> catch fallback
    let txMode = 'req-err';
    const fakeIdb = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              onclose: null,
              close() { throw new Error('close ignored'); },
              objectStoreNames: { contains: () => true },
              createObjectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }),
              transaction() {
                if (txMode === 'throw') throw new Error('tx threw');
                const tx = { error: new Error('tx fail'), oncomplete: null, onerror: null, onabort: null };
                tx.objectStore = () => ({
                  get() {
                    const r = { error: new Error('req err'), onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      if (txMode === 'req-err' && r.onerror) r.onerror({ target: r });
                      else if (txMode === 'tx-err' && tx.onerror) tx.onerror({ target: tx });
                      else if (txMode === 'tx-abort' && tx.onabort) tx.onabort({ target: tx });
                    });
                    return r;
                  },
                  clear() {
                    const r = { onsuccess: null, onerror: null };
                    queueMicrotask(() => { if (r.onsuccess) r.onsuccess({ target: r }); if (tx.oncomplete) tx.oncomplete({ target: tx }); });
                    return r;
                  }
                });
                return tx;
              }
            };
            req.result = dbObj;
            req.transaction = { objectStore: () => ({ indexNames: { contains: () => false }, createIndex: () => {} }) };
            if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      }
    });
    assert.equal(await fakeIdb.getTrackCache('a'), null);
    txMode = 'tx-err';
    assert.equal(await dbMod.createDbClient({ indexedDBImpl: { open: () => null } }).getTrackCache('a'), null);
    const idbTxErr = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              onclose: null,
              close() { throw new Error('ignore'); },
              objectStoreNames: { contains: () => true },
              transaction() {
                const tx = { error: new Error('tx-err'), oncomplete: null, onerror: null, onabort: null };
                tx.objectStore = () => ({
                  delete() {
                    const r = { onsuccess: null, onerror: null };
                    queueMicrotask(() => { if (tx.onerror) tx.onerror({ target: tx }); });
                    return r;
                  }
                });
                return tx;
              }
            };
            req.result = dbObj;
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      }
    });
    assert.equal(await idbTxErr.deleteTrackCache('x'), true);
    assert.equal(idbTxErr.isUsingFallback(), true);
    const idbAbort = dbMod.createDbClient({
      indexedDBImpl: {
        open() {
          const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
          queueMicrotask(() => {
            const dbObj = {
              onclose: null,
              objectStoreNames: { contains: (n) => n === 'scanner_cover_index' },
              transaction() {
                const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
                tx.objectStore = () => ({
                  clear() {
                    const r = { onsuccess: null, onerror: null };
                    queueMicrotask(() => { if (tx.onabort) tx.onabort({ target: tx }); });
                    return r;
                  }
                });
                return tx;
              }
            };
            req.result = dbObj;
            if (req.onsuccess) req.onsuccess({ target: req });
          });
          return req;
        }
      }
    });
    assert.equal(await idbAbort.clearScannerCoverIndex(), true);
    fakeIdb.close();

    // 3) sync.js: URL, JWT, storage catches, merge edge cases, & all network/error responses
    assert.equal(syncMod.resolveSyncApiUrl(null, null, { syncApiUrl: 'ftp://invalid.example' }), '');
    assert.equal(syncMod.resolveSyncApiUrl(null, null, { syncApiUrl: 'not a url' }), '');
    assert.equal(syncMod.parseJwtPayload(''), null);
    assert.equal(syncMod.parseJwtPayload('bad.token'), null);
    assert.equal(syncMod.parseJwtPayload('a.!!!.c'), null);
    assert.equal(syncMod.buildLoginUrl('', null), '');
    assert.equal(syncMod.buildLoginUrl('https://sync.example', { origin: 'null' }), 'https://sync.example/auth/login');

    const badHist = { replaceState() { throw new Error('sandboxed'); } };
    const goodTok = Buffer.from(JSON.stringify({ purpose: 'session', sub: '1', login: 'u', exp: 9999999999 })).toString('base64url');
    const capturedOk = syncMod.captureAuthTokenFromHash({ hash: 'auth_token=h.' + goodTok + '.s', pathname: '/', search: '' }, badHist, null, 100);
    assert.equal(capturedOk.user.login, 'u');
    assert.equal(syncMod.captureAuthTokenFromHash({ hash: '' }, badHist, null), null);

    // Storage catches & array checklist migration
    const memMap = new Map([
      ['cd_hunt_sync_token_v1', 'bad.jwt.tok'],
      ['cd_hunt_sync_meta_v1', '{bad-json'],
      ['cd_hunt_test_00001111_checklist_v2', JSON.stringify([{ id: 'i1', checked: true }])],
      ['cd_hunt_test_00001111_cover_cache_v6', '{bad']
    ]);
    const throwingStorage = {
      safeGetItem: (k) => memMap.get(k) || null,
      safeSetItem: (k, v) => memMap.set(k, v),
      safeRemoveItem: (k) => memMap.delete(k)
    };
    assert.equal(syncMod.getAuthSession(throwingStorage), null);
    assert.equal(syncMod.markPrefixUpdated(throwingStorage, 'bad-prefix'), 0);
    const built = syncMod.buildLocalSyncPayload(throwingStorage, 'https://cat.example/a.json', 'cd_hunt_test_00001111', { acquiredMap: [{ id: 'i1', checked: true }], coverCache: null, viewMode: 'single' }, 1000);
    assert.equal(built.catalogs.cd_hunt_test_00001111.checklist.i1, true);
    const mergedNull = syncMod.mergeAndApplyCloudState(throwingStorage, built, null);
    assert.equal(mergedNull.changedRemote, false);

    assert.equal((await syncMod.pullCloudState('', 't')).offline, true);
    assert.equal((await syncMod.pullCloudState('https://s.ex', 't', async () => ({ ok: false, status: 500, async json() { throw new Error('no json'); } }))).error, 'HTTP 500');
    assert.equal((await syncMod.pullCloudState('https://s.ex', 't', async () => ({ ok: false, status: 503, async json() { return { paused: true }; } }))).paused, true);
    assert.equal((await syncMod.pushCloudState('', 't', {})).offline, true);
    const keepaliveOk = await syncMod.pushCloudState(
      'https://s.ex',
      't',
      {},
      async (_url, init) => ({ ok: true, status: 200, async json() { return { ok: true, updatedAt: init.keepalive ? 1 : 0 }; } }),
      { keepalive: true }
    );
    assert.equal(keepaliveOk.ok, true);
    assert.equal(keepaliveOk.updatedAt, 1);
    assert.equal((await syncMod.pushCloudState('https://s.ex', 't', {}, async () => ({ ok: false, status: 413 }))).payloadTooLarge, true);
    assert.equal((await syncMod.pushCloudState('https://s.ex', 't', {}, async () => ({ ok: false, status: 429, async json() { return {}; } }))).retryAfterSeconds, 60);
    assert.equal((await syncMod.pushCloudState('https://s.ex', 't', {}, async () => ({ ok: false, status: 503, async json() { return { paused: true }; } }))).paused, true);
    assert.equal((await syncMod.pushCloudState('https://s.ex', 't', {}, async () => ({ ok: false, status: 500, async json() { throw new Error('x'); } }))).error, 'HTTP 500');

    // Byte-splitting via syncOwnedCollection (>50KB items trigger 2 batch requests) & pushCollectionBatch sanitization
    const bigItems = [
      { id: 'big-1', catalogNumber: 'B-1', title: 'Big 1', artist: 'A', notes: 'x'.repeat(60000), dirty: 1, clientUpdatedAt: 10 },
      { id: 'big-2', catalogNumber: 'B-2', title: 'Big 2', artist: 'B', notes: 'y'.repeat(60000), dirty: 1, clientUpdatedAt: 20 }
    ];
    let batchCalls = 0;
    let savedMeta = null;
    const mockDbClient = {
      async getSyncMeta() { return { lastSyncSeq: 0 }; },
      async getAllOwnedReleases() { return []; },
      async putOwnedReleasesBatch() {},
      async getDirtyOwnedReleases() { return bigItems; },
      async putSyncMeta(_k, v) { savedMeta = v; }
    };
    const chunkedSyncRes = await syncMod.syncOwnedCollection(
      mockDbClient,
      'https://s.ex',
      't',
      async (_url, init) => {
        if (init && init.method === 'POST') {
          batchCalls += 1;
          const sent = JSON.parse(init.body).items;
          return {
            ok: true,
            status: 200,
            async json() { return { accepted: sent.map((it) => ({ id: it.id, syncSeq: batchCalls, clientUpdatedAt: it.clientUpdatedAt })), conflicts: [], latestSeq: batchCalls }; }
          };
        }
        return {
          ok: true,
          status: 200,
          async json() { return { items: [], hasMore: false, nextSeq: 0, latestSeq: 0 }; }
        };
      }
    );
    assert.equal(chunkedSyncRes.ok, true);
    assert.equal(batchCalls, 2);
    assert.equal(chunkedSyncRes.pushedCount, 2);
    assert.equal(savedMeta.lastSyncSeq, 2);

    const sanitizedBatchRes = await syncMod.pushCollectionBatch(
      'https://s.ex',
      't',
      [null, { id: 'del-1', deletedAt: 10 }],
      async (_u, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.items.length, 1);
        assert.equal(body.items[0].id, 'del-1');
        return { ok: true, status: 200, async json() { return { ok: true, applied: [], conflicts: [], deletes: [] }; } };
      }
    );
    assert.equal(sanitizedBatchRes.ok, true);
    assert.equal((await syncMod.syncOwnedCollection(null, '', '')).offline, true);

    const gapDb = dbMod.createDbClient({ indexedDBImpl: null });
    await gapDb.putOwnedRelease({ id: 'dirty-1', artist: 'A', title: 'T', category: 'OST', catNo: 'G-1', clientUpdatedAt: 100, dirty: 1 });
    await gapDb.putOwnedRelease({ id: 'conf-1', artist: 'A', title: 'T2', category: 'OST', catNo: 'G-2', clientUpdatedAt: 50, dirty: 1 });
    const syncResGap = await syncMod.syncOwnedCollection(gapDb, 'https://s.ex', 'tok', async (url, init) => {
      if (String(url).includes('/api/collection/batch')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              accepted: [{ id: 'dirty-1', syncSeq: 5, clientUpdatedAt: 100 }],
              conflicts: [null, { id: 'conf-1', serverItem: { id: 'conf-1', artist: 'Srv', title: 'T2', category: 'OST', catNo: 'G-2', clientUpdatedAt: 200, syncSeq: 4 } }],
              latestSeq: 6
            };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, items: [{ id: 'other-1', artist: 'O', title: 'T', category: 'OST', catNo: 'O-1', clientUpdatedAt: 150, syncSeq: 6 }], nextCursor: 6, hasMore: false, latestSeq: 6 };
        }
      };
    });
    assert.equal(syncResGap.ok, true);
    assert.equal(syncResGap.conflictCount, 1);
  });

  it('sweeps remaining collection, db, and sync edge branches and 100% function coverage', async () => {
    const fsMod = require('node:fs');
    const pathMod = require('node:path');
    const vmMod = require('node:vm');
    const collMod = require('../js/collection.js');
    const dbMod = require('../js/db.js');
    const syncMod = require('../js/sync.js');

    // --- 1) js/collection.js remaining branches ---
    const emptyIdx = collMod.buildOwnedIndex(null);
    assert.equal(emptyIdx.activeCount, 0);
    assert.equal(emptyIdx.byCatNo.size, 0);
    assert.equal(collMod.crossReferenceHuntItem({ id: 'h-na', title: 'T', regCatNo: 'N/A', catalog: 'DIGITAL' }, emptyIdx).status, 'none');
    assert.equal(collMod.crossReferenceHuntItem({ id: 'h-none', title: 'T', regCatNo: 'NONE' }, emptyIdx).status, 'none');
    const dispMin = collMod.ownedToDisplayItem({ id: 'd-min', artist: 'A', title: 'T', category: 'Game', catNo: '' });
    assert.ok(dispMin && dispMin.id === 'd-min');
    const idxBlankTrack = collMod.buildOwnedIndex([
      null,
      { id: 'o-1', catNo: 'C-1', tracks: [{ number: 1, title: '   ' }] },
      { id: 'o-2', catNo: 'C-2', barcode: '4547366000011', editionLabel: 'Limited', tracks: [{ number: 1, title: 'Song A' }] }
    ]);
    assert.deepEqual(collMod.crossReferenceHuntItem(null, idxBlankTrack), { status: 'none', matchedReleases: [], trackOverlap: null });
    const crossBlankTrack = collMod.crossReferenceHuntItem({ id: 'h-1', title: 'T', regCatNo: 'X-9', tracks: [{ number: 1, title: '' }] }, idxBlankTrack);
    assert.equal(crossBlankTrack.status, 'none');

    // graduateHuntItemToOwned edge cases
    const gradCatTracks = collMod.graduateHuntItemToOwned(
      {
        id: 'h-tr',
        artist: 'Art',
        title: 'Title',
        category: 'Anime',
        regCatNo: 'ANM-1',
        mbid: '550e8400-e29b-41d4-a716-446655440000',
        tracks: [{ number: 1, title: 'Track 1' }]
      },
      {
        customCoverEntry: { variants: [{ url: 'https://itunes.example/regular.jpg', source: 'itunes', isCustom: false }] },
        activeVariant: { url: 'https://itunes.example/regular.jpg' },
        nowMs: 1000
      }
    );
    assert.equal(gradCatTracks.trackSource, 'catalog');
    assert.equal(gradCatTracks.customCovers, undefined);
    assert.equal(gradCatTracks.mbid, '550e8400-e29b-41d4-a716-446655440000');

    // exportCollectionJson edge cases (null input, empty barcode/mbid stripping)
    const expEmpty = collMod.exportCollectionJson(null);
    assert.deepEqual(expEmpty.items, []);
    const expClean = collMod.exportCollectionJson([
      { id: 'e-1', artist: 'A', title: 'T', category: 'Game', catNo: 'GM-1', barcode: '', mbid: '', createdAt: 10, clientUpdatedAt: 10 }
    ], { source: 'test-meta' });
    assert.equal(expClean.meta.source, 'test-meta');
    assert.equal('barcode' in expClean.items[0], false);
    assert.equal('mbid' in expClean.items[0], false);

    // planCollectionJsonImport without validateMod in VM (L537/L543) & barcode match / missing createdAt / generateReleaseId / replace w/ null
    const collPath = pathMod.join(__dirname, '..', 'js', 'collection.js');
    const cVm = {
      URL,
      Map,
      Set,
      Object,
      Array,
      String,
      Number,
      Math,
      Date,
      JSON,
      Error,
      RegExp,
      DiskCrate: {}
    };
    cVm.window = cVm;
    cVm.globalThis = cVm;
    vmMod.runInNewContext(fsMod.readFileSync(collPath, 'utf8'), cVm, { filename: collPath });
    const badVmImport = cVm.DiskCrate.collection.planCollectionJsonImport(null, []);
    assert.equal(badVmImport.ok, false);
    const noIdVmImport = cVm.DiskCrate.collection.planCollectionJsonImport(
      cVm.JSON.parse(JSON.stringify({ schemaVersion: 1, items: [null, { artist: 'BrandNew', title: 'T3', category: 'Game', catNo: 'BN-1', clientUpdatedAt: 600 }] })),
      cVm.JSON.parse('[]'),
      'merge',
      2000
    );
    assert.equal(noIdVmImport.ok, true);
    assert.equal(noIdVmImport.addedCount, 1);

    const barcodeImport = collMod.planCollectionJsonImport(
      {
        schemaVersion: 1,
        items: [
          { id: 'imp-1', artist: 'Act', title: 'T', category: 'Game', catNo: 'NEW-99', barcode: '4547366000011', createdAt: 500, clientUpdatedAt: 600 },
          { id: 'brand-new-2', artist: 'BrandNew', title: 'T3', category: 'Game', catNo: 'BN-1', createdAt: 500, clientUpdatedAt: 600 }
        ]
      },
      [
        null,
        { id: '' },
        { id: 'no-seq', artist: 'Old', title: 'OldT', category: 'Game', catNo: 'OLD-1', barcode: '4547366000011', createdAt: 'not-int' }
      ],
      'merge',
      2000
    );
    assert.equal(barcodeImport.ok, true);
    assert.ok(barcodeImport.toUpsert.some((r) => r.id === 'no-seq' && r.syncSeq === null));

    const replaceImportNull = collMod.planCollectionJsonImport(
      { schemaVersion: 1, items: [] },
      [null, { id: 'old-drop', artist: 'A', title: 'T', category: 'Game', catNo: 'D-1', createdAt: 10, clientUpdatedAt: 10 }],
      'replace',
      3000
    );
    assert.equal(replaceImportNull.deletedCount, 1);

    // planOwnedSheetMerge with non-array args, edition tie-break, and empty catNo
    assert.equal(collMod.planOwnedSheetMerge(null, null, 1000).toUpsert.length, 0);
    const sheetMergeEd = collMod.planOwnedSheetMerge(
      [
        null,
        { catNo: 'dup-1', editionLabel: 'Limited', artist: 'A', title: 'T-Ed', category: 'Anime', notes: 'n' },
        { catNo: '', artist: 'B', title: 'NoCat', category: 'Other' }
      ],
      [
        null,
        { id: 'ed-reg', catNo: 'DUP-1', editionLabel: 'Regular', artist: 'A', title: 'T', category: 'Anime', createdAt: 1, clientUpdatedAt: 1 },
        { id: 'ed-lim', catNo: 'DUP-1', editionLabel: 'Limited', artist: 'A', title: 'T', category: 'Anime', createdAt: 1, clientUpdatedAt: 1 }
      ],
      5000
    );
    assert.ok(sheetMergeEd.toUpsert.some((r) => r.id === 'ed-lim' && r.title === 'T-Ed'));

    // VM load with empty global for IIFE root branches
    vmMod.runInNewContext(fsMod.readFileSync(collPath, 'utf8'), { Object, Array, String, Number, Math, Date, JSON, Error, RegExp, Map, Set }, { filename: collPath });

    // --- 2) js/db.js remaining 4 functions & IDB edge branches ---
    const memDb = dbMod.createDbClient({ indexedDBImpl: null });
    assert.equal(await memDb.deleteOwnedReleaseHard('nonexistent'), true); // L353
    assert.equal(await memDb.deleteOwnedReleaseHard(''), false);
    assert.equal(await memDb.clearScannerCoverIndex(), false); // usingFallback true
    await memDb.putOwnedRelease({ id: 'soft-del', artist: 'A', title: 'T', category: 'OST', catNo: 'SD-1', barcode: '4547366000099', deletedAt: 100, clientUpdatedAt: 100 });
    assert.deepEqual(await memDb.getOwnedReleasesByCatNo('SD-1'), []); // L380
    assert.deepEqual(await memDb.getOwnedReleasesByBarcode('4547366000099'), []); // L390
    assert.deepEqual(await memDb.getOwnedReleasesByCatNo(''), []);
    assert.deepEqual(await memDb.getOwnedReleasesByBarcode(''), []);
    assert.equal(await memDb.putTrackCache(null), null); // L52

    // Mock IDB exercising: onupgradeneeded null target, onclose, req.onerror(null), tx.onerror(null), missing store.getAll, undefined get, clearTrackStores, clearScannerCoverIndex missing store, close() throw
    let capturedDbObj = null;
    const mockIdbEdge = {
      open() {
        const req = {
          result: {
            onclose: null,
            objectStoreNames: { contains: () => false },
            createObjectStore: () => ({ createIndex() {} }),
            transaction() {
              const tx = {
                error: null,
                onerror: null,
                oncomplete: null,
                onabort: null,
                objectStore() {
                  return {
                    get() {
                      const r = { error: null, onsuccess: null, onerror: null, result: undefined };
                      setTimeout(() => { if (r.onsuccess) r.onsuccess(); }, 0);
                      return r;
                    },
                    clear() {
                      const r = { error: null, onsuccess: null, onerror: null, result: undefined };
                      setTimeout(() => { if (r.onsuccess) r.onsuccess(); }, 0);
                      return r;
                    }
                  };
                }
              };
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 5);
              return tx;
            },
            close() { throw new Error('close error ignored'); }
          },
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null
        };
        capturedDbObj = req.result;
        setTimeout(() => {
          if (req.onupgradeneeded) req.onupgradeneeded({ target: {} }); // req.result used -> exercise event.target.result null
          if (req.onsuccess) req.onsuccess();
        }, 0);
        return req;
      }
    };
    const edgeIdb = dbMod.createDbClient({ indexedDBImpl: mockIdbEdge });
    assert.equal(await edgeIdb.getTrackCache('missing-k'), null); // L211
    assert.equal(await edgeIdb.getOwnedRelease('missing-id'), null); // L299
    assert.deepEqual(await edgeIdb.getAllOwnedReleases(), []); // L254 + L260 (no store.getAll)
    assert.deepEqual(await edgeIdb.getDirtyOwnedReleases(), []); // L280 + L286 (no store.index / getAll)
    assert.equal(await edgeIdb.clearScannerCoverIndex(), false); // L468 (store missing)
    await edgeIdb.clearTrackStores(); // L451 & L457 (IDB store.clear())
    assert.equal(typeof capturedDbObj.onclose, 'function');
    capturedDbObj.onclose(); // L143
    edgeIdb.close(); // resets cleanly
    // Re-open and test close() catch branch
    await edgeIdb.getSyncMeta('k');
    edgeIdb.close(); // L484 catch on close()

    // Error IDB where req.error === null and tx.error === null
    const errIdbImpl = {
      open() {
        const req = {
          result: {
            objectStoreNames: { contains: () => true },
            transaction() {
              const tx = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    get() {
                      const r = { error: null, onsuccess: null, onerror: null };
                      setTimeout(() => { if (r.onerror) r.onerror(); }, 0);
                      return r;
                    },
                    delete() {
                      const r = { error: null, onsuccess: null, onerror: null };
                      setTimeout(() => { if (r.onsuccess) r.onsuccess(); if (tx.onerror) tx.onerror(); }, 0);
                      return r;
                    }
                  };
                }
              };
              return tx;
            }
          }
        };
        setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
        return req;
      }
    };
    const errIdb = dbMod.createDbClient({ indexedDBImpl: errIdbImpl });
    assert.equal(await errIdb.getOwnedRelease('x'), null); // L180 caught & falls back
    assert.equal(errIdb.isUsingFallback(), true);
    const errIdbTx = dbMod.createDbClient({ indexedDBImpl: errIdbImpl });
    assert.equal(await errIdbTx.deleteTrackCache('x'), true); // L188 caught & falls back
    assert.equal(errIdbTx.isUsingFallback(), true);

    // --- 3) js/sync.js remaining 3 functions (bad JSON catches) & branch sweep ---
    assert.equal(syncMod.parseJwtPayload('', 100), null);
    assert.equal(syncMod.parseJwtPayload('not-jwt'), null);
    assert.equal(syncMod.resolveSyncApiUrl(null, null, { syncApiUrl: 'http://localhost:8787' }), 'http://localhost:8787');
    assert.equal(syncMod.resolveSyncApiUrl(null, null, { syncApiUrl: 'ftp://invalid.example' }), '');
    assert.equal(syncMod.resolveSyncApiUrl(null, null, { syncApiUrl: 'not a url' }), '');
    assert.equal(syncMod.getAuthSession(null), null);
    assert.equal(syncMod.buildLoginUrl('https://s.ex', { origin: 'https://a.ex', pathname: '', search: '' }), 'https://s.ex/auth/login?redirect=https%3A%2F%2Fa.ex%2F');

    // captureAuthTokenFromHash without URLSearchParams (VM) & bad hash / invalid token
    const syncPath = pathMod.join(__dirname, '..', 'js', 'sync.js');
    const syncNoUspCtx = { URL, Math, Date, JSON, String, Number, Object, Array, RegExp, Error, Promise, decodeURIComponent, atob, DiskCrate: {} };
    syncNoUspCtx.window = syncNoUspCtx;
    syncNoUspCtx.globalThis = syncNoUspCtx;
    vmMod.runInNewContext(fsMod.readFileSync(syncPath, 'utf8'), syncNoUspCtx, { filename: syncPath });
    assert.equal(syncNoUspCtx.DiskCrate.sync.captureAuthTokenFromHash({ hash: '#auth_token=bad' }, { replaceState() {} }, null, 100), null);

    // mergeCustomCovers, extractCustomCovers, mergeCatalogState, mergeAndApplyCloudState edge branches
    assert.deepEqual(syncMod.extractCustomCovers(null), { customCovers: {}, selectedVariants: {} });
    const extractedOne = syncMod.extractCustomCovers({ 'id-1': { variants: [{ url: 'u', source: 'custom' }] }, 'id-2': null });
    assert.equal(extractedOne.customCovers['id-1'].variants[0].label, 'Custom Jacket');
    const mergedCov = syncMod.mergeCustomCovers(
      { 'id-1': 'bad', 'id-2': { variants: [{ url: 'local-u', source: 'custom' }] } },
      { 'id-1': { variants: [{ url: 'cloud-u', source: 'custom' }] }, 'id-3': 'bad' },
      { 'id-1': { url: 'cloud-u', label: 'L' } }
    );
    assert.equal(mergedCov['id-1'].variants[0].label, 'Custom Jacket');
    assert.equal(mergedCov['id-2'].variants[0].url, 'local-u');

    const mCatLocalOnly = syncMod.mergeCatalogState({ updatedAt: 10, checklist: {} }, null);
    assert.equal(mCatLocalOnly.updatedAt, 10);
    const mCatEqual = syncMod.mergeCatalogState(
      { customCovers: { a: { variants: [{ url: 'l', source: 'custom' }] } } },
      { updatedAt: 0 }
    );
    assert.ok(mCatEqual.customCovers.a);

    assert.equal(syncMod.markPrefixUpdated(null, 'x'), 0);
    const emptyCol = syncMod.buildLocalSyncPayload(null, null, null, null, 100);
    assert.deepEqual(emptyCol.catalogs, {});
    syncMod.applySyncedStateToStorage(null, {});
    const stMap = new Map([
      ['cd_hunt_badprefix', '1'],
      ['cd_hunt_test_00001111_checklist_v2', '{corrupt'],
      ['cd_hunt_test_00001111_cover_cache_v6', JSON.stringify({ it1: { variants: [{ url: 'u1', source: 'custom' }] } })]
    ]);
    const stWrap = {
      safeGetItem: (k) => (stMap.has(k) ? stMap.get(k) : null),
      safeSetItem: (k, v) => stMap.set(k, v)
    };
    assert.equal(syncMod.markPrefixUpdated(stWrap, 'bad_prefix'), 0);
    const builtSt = syncMod.buildLocalSyncPayload(stWrap, null, 'cd_hunt_test_00001111', { coverCache: { it1: { variants: [{ url: 'u1', source: 'custom' }] } } }, 200);
    assert.ok(builtSt.catalogs.cd_hunt_test_00001111.customCovers.it1);
    syncMod.applySyncedStateToStorage(stWrap, null);
    syncMod.applySyncedStateToStorage(stWrap, {
      updatedAt: 50,
      catalogs: {
        bad_key: {},
        cd_hunt_test_00002222: null,
        cd_hunt_test_00003333: { checklist: { x: true } }
      }
    });
    const mStates = syncMod.mergeAndApplyCloudState(
      stWrap,
      { updatedAt: 200, activeCatalogUrl: null, catalogs: { bad: {}, cd_hunt_test_00001111: { updatedAt: 10 } } },
      { updatedAt: 100, activeCatalogUrl: 'https://a.ex/c.json', catalogs: { cd_hunt_test_00001111: { updatedAt: 20, checklist: { x: true } } } }
    );
    assert.equal(mStates.merged.activeCatalogUrl, 'https://a.ex/c.json');

    // Non-ok responses whose .json() rejects -> hits L718, L806, L999!
    const badJsonFetch = async () => ({
      ok: false,
      status: 500,
      async json() { throw new Error('invalid json'); }
    });
    assert.equal((await syncMod.pullCollectionPage('https://s.ex', 't', 'not-int', 'not-int', badJsonFetch)).error, 'HTTP 500'); // L718
    assert.equal((await syncMod.pushCollectionBatch('https://s.ex', 't', null, badJsonFetch)).error, 'HTTP 500'); // L790 & L806
    assert.equal((await syncMod.pushOwnedSheetSync('https://s.ex', 't', 'https://sheet', badJsonFetch)).error, 'HTTP 500'); // L999

    // Additional network payload branch combinations
    assert.equal(
      (await syncMod.pullCloudState('https://s.ex', 't', async () => ({ ok: true, status: 200, async json() { return { state: {} }; } }))).user,
      null
    );
    assert.equal(
      (await syncMod.pushCloudState('https://s.ex', 't', {}, async () => ({ ok: true, status: 200, async json() { return { ok: true }; } }))).updatedAt,
      null
    );
    const prevGlobalFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      assert.equal(
        (await syncMod.pushCollectionBatch('https://s.ex', 't', [{ id: 'x', clientUpdatedAt: 1 }], { keepalive: true })).offline,
        true
      );
    } finally {
      globalThis.fetch = prevGlobalFetch;
    }
    assert.equal(
      (await syncMod.pushOwnedSheetSync('https://s.ex', 't', 'https://sheet', async () => ({ ok: true, status: 200, async json() { return { ok: true, tabTitle: 'T' }; } }))).writtenRows,
      0
    );

    const dbGap2 = dbMod.createDbClient({ indexedDBImpl: null });
    await dbGap2.putOwnedRelease({ id: 'd-stale', artist: 'A', title: 'T', category: 'OST', catNo: 'S-1', clientUpdatedAt: 500, dirty: 1 });
    await dbGap2.putOwnedRelease({ id: 'd-2', artist: 'A', title: 'T2', category: 'OST', catNo: 'S-2', clientUpdatedAt: 0, dirty: 1 });
    const gapRes2 = await syncMod.syncOwnedCollection(dbGap2, 'https://s.ex', 'tok', async (url) => {
      if (String(url).includes('/api/collection/batch')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accepted: [null, { id: 'd-stale', clientUpdatedAt: 100 }, { id: 'd-2', syncSeq: 2, clientUpdatedAt: 10 }],
              conflicts: 'non-array',
              latestSeq: 3
            };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { items: [null], hasMore: false, nextSeq: 3, lastCursor: 3, latestSeq: 1 };
        }
      };
    });
    assert.equal(gapRes2.ok, true);

    const dbEmptyAccepted = dbMod.createDbClient({ indexedDBImpl: null });
    await dbEmptyAccepted.putOwnedRelease({ id: 'd-empty', artist: 'A', title: 'T', category: 'OST', catNo: 'E-1', clientUpdatedAt: 10, dirty: 1 });
    let emptyAccGetCalls = 0;
    const emptyAccRes = await syncMod.syncOwnedCollection(dbEmptyAccepted, 'https://s.ex', 'tok', async (url) => {
      if (String(url).includes('/api/collection/batch')) {
        return { ok: true, status: 200, async json() { return { accepted: [], conflicts: [], latestSeq: 9 }; } };
      }
      emptyAccGetCalls += 1;
      return { ok: true, status: 200, async json() { return { items: [], hasMore: false, latestSeq: 0 }; } };
    });
    assert.equal(emptyAccRes.ok, true);
    assert.equal(emptyAccGetCalls, 2);
  });

  it('covers remaining js/sync.js login, null-guard, storage-corrupt, offline-fetch, and TextEncoder-fallback branches', async () => {
    // buildLoginUrl without origin
    assert.equal(syncMod.buildLoginUrl('https://s.ex', {}), 'https://s.ex/auth/login');
    // mergeCustomCovers with all nulls
    assert.deepEqual(syncMod.mergeCustomCovers(null, null, null), {});

    // buildLocalSyncPayload with corrupt cover_cache_v6 and non-object meta catalogs
    const memMap = new Map([
      [syncMod.SYNC_META_KEY, JSON.stringify({ updatedAt: 100, activeCatalogUrl: '', catalogs: 'bad' })],
      ['cd_hunt_cat_aabbccdd_checklist_v2', JSON.stringify({ id1: true })],
      ['cd_hunt_cat_aabbccdd_cover_cache_v6', '{corrupt-json']
    ]);
    const storageApi = {
      safeGetItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
      safeSetItem: (k, v) => { memMap.set(k, String(v)); },
      safeRemoveItem: (k) => { memMap.delete(k); },
      getActiveCatalogUrl: () => null,
      setActiveCatalogUrl: (u) => { memMap.set('__active__', u); }
    };
    const payloadCorrupt = syncMod.buildLocalSyncPayload(storageApi, null, null, null, 500);
    assert.equal(typeof payloadCorrupt, 'object');

    // applySyncedStateToStorage with entry missing .checklist
    syncMod.applySyncedStateToStorage(storageApi, {
      updatedAt: 900,
      activeCatalogUrl: 'https://c.ex/cat.json',
      catalogs: {
        cd_hunt_cat_aabbccdd: {
          updatedAt: 900,
          viewMode: 'single',
          noteDismissed: true
        }
      }
    });
    assert.equal(memMap.get('cd_hunt_cat_aabbccdd_checklist_v2'), '{}');
    assert.equal(memMap.get('__active__'), 'https://c.ex/cat.json');

    // mergeAndApplyCloudState with localPayload = null
    const mergedNullLocal = syncMod.mergeAndApplyCloudState(storageApi, null, {
      updatedAt: 1000,
      activeCatalogUrl: 'https://c.ex',
      catalogs: {}
    });
    assert.equal(mergedNullLocal.changedRemote, true);
    assert.equal(mergedNullLocal.merged.activeCatalogUrl, 'https://c.ex');

    // pullCloudState / pushCloudState / pullCollectionPage / pushOwnedSheetSync when globalThis.fetch is undefined
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      assert.deepEqual(await syncMod.pullCloudState('https://s.ex', 'tok'), { ok: false, offline: true });
      assert.deepEqual(await syncMod.pushCloudState('https://s.ex', 'tok', { catalogs: {} }), { ok: false, offline: true });
      assert.deepEqual(await syncMod.pullCollectionPage('https://s.ex', 'tok', 0, 50), { ok: false, offline: true });
      assert.deepEqual(await syncMod.pushOwnedSheetSync('https://s.ex', 'tok', 'https://docs.google.com/spreadsheets/d/x'), { ok: false, offline: true });
    } finally {
      globalThis.fetch = origFetch;
    }

    // VM js/sync.js without TextEncoder so chunkCollectionItems hits jsonStr.length * 2 fallback (L689)
    const syncPath = path.join(ROOT_DIR, 'js', 'sync.js');
    const syncCode = fs.readFileSync(syncPath, 'utf8');
    const noTeSandbox = {
      URL,
      URLSearchParams,
      Set,
      JSON,
      Date,
      Number,
      Array,
      Object,
      String,
      Math,
      atob,
      encodeURIComponent,
      decodeURIComponent,
      TextEncoder: undefined
    };
    noTeSandbox.window = noTeSandbox;
    noTeSandbox.self = noTeSandbox;
    noTeSandbox.globalThis = noTeSandbox;
    vm.runInNewContext(syncCode, noTeSandbox, { filename: syncPath });
    const noTeSync = noTeSandbox.DiskCrate.sync;
    const bigItems = [
      { id: '1', catNo: 'A-1', artist: 'x'.repeat(200), title: 'T1', clientUpdatedAt: 1 },
      { id: '2', catNo: 'A-2', artist: 'y'.repeat(200), title: 'T2', clientUpdatedAt: 2 }
    ];
    let batchCount = 0;
    const batchRes = await noTeSync.pushCollectionBatch('https://s.ex', 'tok', bigItems, async (_url, init) => {
      batchCount++;
      const parsedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { synced: parsedBody.items.map((it) => ({ id: it.id, syncSeq: batchCount })), latestSeq: batchCount };
        }
      };
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchCount, 1);
  });

  it('covers remaining js/sync.js and js/collection.js edge branches', async () => {
    // 1) js/sync.js: parseJwtPayload(null), resolveSyncApiUrl invalid override/ftp/bad URL
    assert.equal(syncMod.parseJwtPayload(null), null);
    const badOvStorage = {
      getMap: new Map([[syncMod.SYNC_API_OVERRIDE_KEY, 'ftp://bad.host']]),
      safeGetItem: function (k) { return this.getMap.get(k) || null; },
      safeSetItem: function (k, v) { this.getMap.set(k, v); },
      safeRemoveItem: function (k) { this.getMap.delete(k); }
    };
    syncMod.resolveSyncApiUrl({ search: '' }, badOvStorage, { syncApiUrl: 'http://[invalid' });
    syncMod.resolveSyncApiUrl({ search: '?syncApi=http://[invalid' }, badOvStorage, { syncApiUrl: 'https://valid.example' });

    // discoverKnownPrefixes with window.localStorage.key() throwing
    const syncPath = path.join(ROOT_DIR, 'js', 'sync.js');
    const syncCode = fs.readFileSync(syncPath, 'utf8');
    const throwEnumBox = {
      localStorage: {
        length: 2,
        key() { throw new Error('storage blocked'); }
      },
      URL,
      URLSearchParams,
      Set,
      JSON,
      Date,
      Number,
      Array,
      Object,
      String,
      Math,
      atob,
      encodeURIComponent,
      decodeURIComponent,
      TextEncoder,
      TextDecoder
    };
    throwEnumBox.window = throwEnumBox;
    throwEnumBox.self = throwEnumBox;
    throwEnumBox.globalThis = throwEnumBox;
    vm.runInNewContext(syncCode, throwEnumBox, { filename: syncPath });
    const enumSync = throwEnumBox.DiskCrate.sync;

    // buildLocalSyncPayload where meta.catalogs contains known prefixes with corrupt _checklist_v2 & _cover_cache_v6
    const p1 = 'cd_hunt_cat_aabbccdd';
    const p2 = 'cd_hunt_cat_11223344';
    const corruptStore = new Map([
      [enumSync.SYNC_META_KEY, JSON.stringify({ updatedAt: 100, catalogs: { [p1]: 100, [p2]: 100 } })],
      [p1 + '_checklist_v2', '{corrupt'],
      [p1 + '_cover_cache_v6', 'null'],
      [p2 + '_cover_cache_v6', '{corrupt']
    ]);
    const corruptApi = {
      safeGetItem: (k) => (corruptStore.has(k) ? corruptStore.get(k) : null),
      safeSetItem: (k, v) => { corruptStore.set(k, String(v)); },
      safeRemoveItem: (k) => { corruptStore.delete(k); },
      getActiveCatalogUrl: () => null
    };
    const localCorrupt = enumSync.buildLocalSyncPayload(corruptApi, null, null, null, 200);
    assert.ok(localCorrupt.catalogs[p1]);
    assert.ok(localCorrupt.catalogs[p2]);

    // mergeAndApplyCloudState with { updatedAt: 1 } (missing catalogs & activeCatalogUrl)
    const minMerged = syncMod.mergeAndApplyCloudState(corruptApi, localCorrupt, { updatedAt: 1 });
    assert.equal(typeof minMerged.changedRemote, 'boolean');

    // pushCollectionBatch filtering out null items
    const batchNullRes = await syncMod.pushCollectionBatch(
      'https://s.ex',
      'tok',
      [null, { id: 'ok-1', artist: 'A', title: 'T', category: 'C', catNo: 'C-1', clientUpdatedAt: 10 }],
      async () => ({ ok: true, status: 200, async json() { return { accepted: [{ id: 'ok-1', syncSeq: 1, clientUpdatedAt: 10 }], latestSeq: 1 }; } })
    );
    assert.equal(batchNullRes.ok, true);

    // pullAllCollectionDeltas with startSeq: -1
    const pullNeg = await syncMod.pullAllCollectionDeltas(
      'https://s.ex',
      'tok',
      -1,
      async () => ({ ok: true, status: 200, async json() { return { items: [], hasMore: false, nextCursor: 0, latestSeq: 0 }; } })
    );
    assert.equal(pullNeg.ok, true);

    // syncOwnedCollection: pull lastCursor <= currentSeq, dirty items missing clientUpdatedAt, accepted item older than local record
    let currentSeq = 10;
    const localRecs = new Map([
      ['d1', { id: 'd1', artist: 'A', title: 'T', category: 'C', catNo: 'D-1', dirty: 1, syncSeq: 1 }],
      ['d2', { id: 'd2', artist: 'B', title: 'U', category: 'C', catNo: 'D-2', dirty: 1, clientUpdatedAt: 500, syncSeq: 1 }]
    ]);
    const mockDb = {
      async getSyncMeta() { return { key: 'collectionSync', nextSeq: currentSeq }; },
      async putSyncMeta(v) { currentSeq = v.nextSeq; return v; },
      async getAllOwnedReleases() { return Array.from(localRecs.values()); },
      async getDirtyOwnedReleases() { return Array.from(localRecs.values()).filter((r) => r.dirty); },
      async getOwnedRelease(id) { return localRecs.get(id) || null; },
      async putOwnedReleasesBatch(items) { items.forEach((it) => localRecs.set(it.id, it)); return items; },
      async putOwnedRelease(it) { localRecs.set(it.id, it); return it; }
    };
    const syncEdgeRes = await syncMod.syncOwnedCollection(mockDb, 'https://s.ex', 'tok', async (url) => {
      const s = String(url);
      if (s.includes('/api/collection/batch')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accepted: [
                { id: 'd1', syncSeq: 11, clientUpdatedAt: 9999999999999 },
                { id: 'd2', syncSeq: 12, clientUpdatedAt: 100 } // older than localRecs.get('d2').clientUpdatedAt (500)
              ],
              conflicts: [],
              latestSeq: 12
            };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() { return { items: [], hasMore: false, nextCursor: 2, latestSeq: 10 }; }
      };
    });
    assert.equal(syncEdgeRes.ok, true);

    // 2) js/collection.js: null guards, DIGITAL-ONLY placeholder, blank catNo, empty tracks, non-array existingReleases, whitespace catNo + editionLabel tie-breaker, CDHunt alias VM
    const emptyIdx = collectionMod.buildOwnedIndex([{ id: 'no-cat', catNo: '' }]);
    assert.equal(collectionMod.crossReferenceHuntItem(null, emptyIdx).status, 'none');
    assert.equal(collectionMod.crossReferenceHuntItem({ id: 'h-empty-cat', regCatNo: '', catalog: 'DIGITAL-ONLY' }, emptyIdx).status, 'none');

    const huntTrItem = {
      id: 'h-tr',
      regCatNo: 'H-1',
      tracks: [{ title: '' }, { title: 'Different Song' }]
    };
    const trMatch = collectionMod.crossReferenceHuntItem(
      huntTrItem,
      collectionMod.buildOwnedIndex([
        {
          id: 'o-tr',
          catNo: 'O-1',
          artist: 'A',
          title: 'T',
          category: 'C',
          tracks: [{ title: 'Owned Song' }]
        }
      ]),
      huntTrItem.tracks,
      trackResolver
    );
    assert.equal(trMatch.status, 'none');

    const validExport = collectionMod.exportCollectionJson([]);
    const planNonArr = collectionMod.planCollectionJsonImport(validExport, 'not-array', 'merge');
    assert.equal(planNonArr.ok, true);

    const mergedByBc = collectionMod.planOwnedSheetMerge(
      [
        { catNo: '   ', editionLabel: 'Limited', barcode: '4547366611397', category: 'Anime', artist: 'A', title: 'T', notes: 'bc-note' }
      ],
      [
        { id: 'dup-1', catNo: 'KEEP-ME', editionLabel: 'Regular', barcode: '4547366611397', category: 'Anime', artist: 'A', title: 'T' },
        { id: 'dup-2', catNo: 'KEEP-ME', editionLabel: 'Limited', barcode: '4547366611397', category: 'Anime', artist: 'A', title: 'T' }
      ]
    );
    assert.equal(mergedByBc.updatedCount, 1);

    const colPath = path.join(ROOT_DIR, 'js', 'collection.js');
    const colBox = { CDHunt: { validate: require('../js/validate.js') } };
    colBox.window = colBox;
    vm.runInNewContext(fs.readFileSync(colPath, 'utf8'), colBox, { filename: colPath });
    assert.ok(colBox.DiskCrate.collection.buildOwnedIndex);
  });

  it('computes collection stats summary (track coverage, top category/shop ties, multi-currency spend)', () => {
    const emptyStats = collectionMod.computeCollectionStats([]);
    assert.deepEqual(emptyStats, {
      totalReleases: 0,
      totalTracks: 0,
      withTracksCount: 0,
      trackCoveragePct: 0,
      topCategory: null,
      topShop: null,
      spendByCurrency: []
    });
    assert.equal(collectionMod.computeCollectionStats(null).totalReleases, 0);

    const stats = collectionMod.computeCollectionStats([
      null,
      { id: 'del', deletedAt: 123, category: 'Game', purchaseShop: 'ShopA', purchasePrice: '¥999', tracks: [{ title: 'X' }] },
      { id: 'r1', category: 'Game', purchaseShop: 'Disk Union', purchasePrice: '¥1,500', tracks: [{ title: 'T1' }, { title: 'T2' }] },
      { id: 'r2', category: 'Anime', purchaseShop: 'Mandarake', purchasePrice: 'JPY 2500', tracks: [{ title: 'T3' }] },
      { id: 'r3', category: 'Anime', purchaseShop: 'Disk Union', purchasePrice: '$12.50' },
      { id: 'r4', category: 'Game', purchaseShop: 'Tower', purchasePrice: '€15.00' },
      { id: 'r5', category: 'Indie', purchaseShop: 'Bandcamp', purchasePrice: '£8.25' },
      { id: 'r6', category: '', purchaseShop: '', purchasePrice: 'Free / Gift' },
      { id: 'r7', category: 'Vocal', purchasePrice: '500' }
    ]);

    assert.equal(stats.totalReleases, 7);
    assert.equal(stats.withTracksCount, 2);
    assert.equal(stats.totalTracks, 3);
    assert.equal(stats.trackCoveragePct, 29);
    // Game (2) vs Anime (2) -> alphabetical tie-break picks Anime
    assert.deepEqual(stats.topCategory, { name: 'Anime', count: 2 });
    assert.deepEqual(stats.topShop, { name: 'Disk Union', count: 2 });
    assert.deepEqual(
      stats.spendByCurrency.map((s) => ({ symbol: s.symbol, formatted: s.formatted })),
      [
        { symbol: '¥', formatted: '¥4,000' },
        { symbol: '', formatted: '500' },
        { symbol: '$', formatted: '$12.50' },
        { symbol: '£', formatted: '£8.25' },
        { symbol: '€', formatted: '€15' }
      ]
    );
  });
});
