'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { validateCatalog } = require('../js/validate.js');
const dbModule = require('../js/db.js');
const trackResolver = require('../js/track-resolver.js');

const ROOT_DIR = path.join(__dirname, '..');

function makeBaseCatalog(itemOverrides = {}) {
  return {
    schemaVersion: 1,
    meta: { title: 'Unit Test Catalog' },
    items: [
      Object.assign(
        {
          id: 'cd-01',
          category: 'Anime Themes & Chara',
          artist: 'yama',
          title: 'slash',
          catalog: 'SRCL-12539',
          regCatNo: 'SRCL-12539',
          kana: 'ヤ / Y',
          filing: 'Look under ヤ',
          price: '¥500'
        },
        itemOverrides
      )
    ]
  };
}

describe('Phase 1 Schema & Validator Extensions (barcode, mbid, trackSource, tracks[])', () => {
  it('accepts valid barcode, mbid, trackSource, and multi-disc tracks[]', () => {
    const validCatalog = makeBaseCatalog({
      barcode: '4547366611397',
      mbid: '11111111-1111-4111-8111-111111111111',
      trackSource: 'catalog',
      tracks: [
        { disc: 1, mediaType: 'CD', number: 1, title: 'slash', titleJa: 'slash', durationMs: 221000 },
        { disc: 1, mediaType: 'CD', number: 2, title: 'Bonus B-Side', artist: 'Guest Vocal', durationMs: 0, notes: 'Instrumental' },
        { disc: 2, mediaType: 'BD', number: 1, title: 'Non-Credit OP', notes: 'Bonus Blu-ray' }
      ]
    });

    assert.deepEqual(validateCatalog(validCatalog), { valid: true, errors: [] });

    // Formatted barcode with hyphens/spaces and empty optional fields also allowed
    const formatted = makeBaseCatalog({ barcode: '454-7366-611397', mbid: '', tracks: [] });
    assert.deepEqual(validateCatalog(formatted), { valid: true, errors: [] });
  });

  it('rejects malformed barcode, mbid, trackSource, tracks[] fields, and prohibited domains inside tracks', () => {
    const cases = [
      { field: 'barcode', obj: { barcode: 'ABC-123' }, substr: '.barcode' },
      { field: 'barcode-num', obj: { barcode: 12345678 }, substr: '.barcode must be a string' },
      { field: 'mbid', obj: { mbid: 'not-a-uuid' }, substr: '.mbid' },
      { field: 'trackSource', obj: { trackSource: 'discogs' }, substr: '.trackSource' },
      { field: 'tracks-array', obj: { tracks: 'nope' }, substr: '.tracks must be an array' },
      { field: 'track-obj', obj: { tracks: ['bad'] }, substr: '.tracks[0] must be an object' },
      { field: 'track-num', obj: { tracks: [{ number: 0, title: 'A' }] }, substr: '.number must be an integer >= 1' },
      { field: 'track-title', obj: { tracks: [{ number: 1, title: '  ' }] }, substr: '.title must be a non-empty string' },
      { field: 'track-disc', obj: { tracks: [{ disc: 0, number: 1, title: 'A' }] }, substr: '.disc must be an integer >= 1' },
      { field: 'track-media', obj: { tracks: [{ mediaType: 'VHS', number: 1, title: 'A' }] }, substr: '.mediaType must be one of' },
      { field: 'track-dur', obj: { tracks: [{ number: 1, title: 'A', durationMs: -5 }] }, substr: '.durationMs must be a non-negative integer' },
      { field: 'track-notes-type', obj: { tracks: [{ number: 1, title: 'A', notes: 42 }] }, substr: '.notes must be a string' },
      { field: 'track-domain', obj: { tracks: [{ number: 1, title: 'Track https://vgmdb.net/album/1' }] }, substr: 'prohibited hotlinked domain "vgmdb.net"' }
    ];

    for (const c of cases) {
      const res = validateCatalog(makeBaseCatalog(c.obj));
      assert.equal(res.valid, false, `Expected ${c.field} to fail`);
      assert.ok(res.errors.some((e) => e.includes(c.substr)), `Expected error matching "${c.substr}" for ${c.field}, got ${JSON.stringify(res.errors)}`);
    }
  });
});

describe('IndexedDB foundation & sandbox fallback (js/db.js)', () => {
  it('operates cleanly with in-memory fallback when indexedDB is unavailable or throws SecurityError', async () => {
    const clientNoIdb = dbModule.createDbClient({ indexedDBImpl: null });
    assert.equal(clientNoIdb.isUsingFallback(), true);
    assert.equal(await clientNoIdb.getTrackCache('catno:A-1'), null);

    await clientNoIdb.putTrackCache({ releaseKey: 'catno:A-1', trackSource: 'musicbrainz', tracks: [{ number: 1, title: 'Song 1' }] });
    await clientNoIdb.putManualTracks({ releaseKey: 'catno:A-1', trackSource: 'manual', tracks: [{ number: 1, title: 'Edited' }] });

    const cached = await clientNoIdb.getTrackCache('catno:A-1');
    const manual = await clientNoIdb.getManualTracks('catno:A-1');
    assert.equal(cached.tracks[0].title, 'Song 1');
    assert.equal(manual.tracks[0].title, 'Edited');

    // Deep-cloned reads isolate caller mutations
    cached.tracks[0].title = 'Mutated';
    assert.equal((await clientNoIdb.getTrackCache('catno:A-1')).tracks[0].title, 'Song 1');

    assert.equal((await clientNoIdb.getAllTrackCache()).length, 1);
    assert.equal((await clientNoIdb.getAllManualTracks()).length, 1);

    await clientNoIdb.deleteManualTracks('catno:A-1');
    assert.equal(await clientNoIdb.getManualTracks('catno:A-1'), null);
    await clientNoIdb.clearTrackStores();
    assert.deepEqual(await clientNoIdb.getAllTrackCache(), []);

    // Throwing SecurityError on indexedDB.open triggers fallback seamlessly
    const throwingClient = dbModule.createDbClient({
      indexedDBImpl: {
        open() {
          throw new Error('SecurityError: blocked');
        }
      }
    });
    await throwingClient.putTrackCache({ releaseKey: 'catno:B-2', tracks: [{ number: 1, title: 'Safe' }] });
    assert.equal(throwingClient.isUsingFallback(), true);
    assert.equal((await throwingClient.getTrackCache('catno:B-2')).tracks[0].title, 'Safe');
  });

  it('persists and reads track_cache and manual_tracks through IndexedDB API lifecycle', async () => {
    const backing = new Map();
    const makeReq = () => ({ result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null });
    let closeCount = 0;

    const fakeIdb = {
      open(name) {
        const req = makeReq();
        queueMicrotask(() => {
          if (!backing.has(name)) backing.set(name, new Map());
          const stores = backing.get(name);
          const dbObj = {
            objectStoreNames: { contains: (s) => stores.has(s) },
            createObjectStore: (s) => { if (!stores.has(s)) stores.set(s, new Map()); return {}; },
            close: () => { closeCount++; },
            transaction(storeName) {
              const map = stores.get(storeName);
              const tx = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    get(k) {
                      const r = makeReq();
                      queueMicrotask(() => { r.result = map.get(k); if (r.onsuccess) r.onsuccess(); if (tx.oncomplete) tx.oncomplete(); });
                      return r;
                    },
                    put(v) {
                      const r = makeReq();
                      queueMicrotask(() => { map.set(v.releaseKey, v); r.result = v.releaseKey; if (r.onsuccess) r.onsuccess(); if (tx.oncomplete) tx.oncomplete(); });
                      return r;
                    },
                    delete(k) {
                      const r = makeReq();
                      queueMicrotask(() => { map.delete(k); if (r.onsuccess) r.onsuccess(); if (tx.oncomplete) tx.oncomplete(); });
                      return r;
                    },
                    getAll() {
                      const r = makeReq();
                      queueMicrotask(() => { r.result = Array.from(map.values()); if (r.onsuccess) r.onsuccess(); if (tx.oncomplete) tx.oncomplete(); });
                      return r;
                    },
                    clear() {
                      const r = makeReq();
                      queueMicrotask(() => { map.clear(); if (r.onsuccess) r.onsuccess(); if (tx.oncomplete) tx.oncomplete(); });
                      return r;
                    }
                  };
                }
              };
              return tx;
            }
          };
          req.result = dbObj;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      }
    };

    const clientA = dbModule.createDbClient({ indexedDBImpl: fakeIdb, dbName: 'test_idb_1' });
    await clientA.putTrackCache({ releaseKey: 'catno:X-1', trackSource: 'musicbrainz', tracks: [{ number: 1, title: 'IDB Song' }] });
    assert.equal(clientA.isUsingFallback(), false);
    clientA.close();
    assert.equal(closeCount, 1);

    const clientB = dbModule.createDbClient({ indexedDBImpl: fakeIdb, dbName: 'test_idb_1' });
    const restored = await clientB.getTrackCache('catno:X-1');
    assert.equal(restored.tracks[0].title, 'IDB Song');
  });
});

describe('Track key derivation, duration formatting, provenance precedence, & rate limiter (js/track-resolver.js)', () => {
  it('derives deterministic release keys in priority order (mbid > regCatNo/mbEditions > barcode > fallback)', () => {
    assert.equal(
      trackResolver.deriveTrackReleaseKey({
        id: 'x',
        mbid: '11111111-1111-4111-8111-111111111111',
        regCatNo: 'LACM-24156',
        barcode: '4540774241569'
      }),
      'mbid:11111111-1111-4111-8111-111111111111'
    );
    assert.equal(
      trackResolver.deriveTrackReleaseKey({ id: 'x', regCatNo: 'cpca-1043～4' }),
      'catno:CPCA-1043~4'
    );
    assert.equal(
      trackResolver.deriveTrackReleaseKey({ id: 'x', regCatNo: 'DIGITAL-ONLY', barcode: '4988001234567', digitalOnly: false }),
      'barcode:4988001234567'
    );
    assert.equal(
      trackResolver.deriveTrackReleaseKey({ id: 'dig-01', digitalOnly: true, regCatNo: 'DIGITAL-ONLY', artist: 'Hanatan (花たん)', titleJa: 'gradation' }),
      'item:hanatan 花たん|gradation'
    );
  });

  it('formats durations into m:ss and h:mm:ss cleanly', () => {
    assert.equal(trackResolver.formatDurationMs(252000), '4:12');
    assert.equal(trackResolver.formatDurationMs(3723000), '1:02:03');
    assert.equal(trackResolver.formatDurationMs(0), '');
    assert.equal(trackResolver.formatDurationMs(null), '');
  });

  it('enforces 3-layer precedence: manual override > catalog embedded > auto-fetched cache', () => {
    const itemWithTracks = makeBaseCatalog({
      tracks: [{ number: 1, title: 'Catalog Track' }]
    }).items[0];
    const manualRecord = { releaseKey: 'catno:SRCL-12539', trackSource: 'manual', tracks: [{ number: 1, title: 'Manual Track' }] };
    const cacheRecord = { releaseKey: 'catno:SRCL-12539', trackSource: 'musicbrainz', sourceDetail: 'SRCL-12539', tracks: [{ number: 1, title: 'MB Track' }] };

    const layer1 = trackResolver.resolveEffectiveTracks(itemWithTracks, { manualRecord, cacheRecord });
    assert.equal(layer1.trackSource, 'manual');
    assert.equal(layer1.isOverride, true);
    assert.equal(layer1.tracks[0].title, 'Manual Track');

    const layer2 = trackResolver.resolveEffectiveTracks(itemWithTracks, { manualRecord: null, cacheRecord });
    assert.equal(layer2.trackSource, 'catalog');
    assert.equal(layer2.isOverride, false);
    assert.equal(layer2.tracks[0].title, 'Catalog Track');

    const itemBare = makeBaseCatalog().items[0];
    const layer3 = trackResolver.resolveEffectiveTracks(itemBare, { manualRecord: null, cacheRecord });
    assert.equal(layer3.trackSource, 'musicbrainz');
    assert.equal(layer3.sourceDetail, 'SRCL-12539');
    assert.equal(layer3.tracks[0].title, 'MB Track');
  });

  it('enforces >= 1100ms polite spacing between consecutive MusicBrainz queue calls', async () => {
    let fakeNow = 10000;
    const sleeps = [];
    const callTimes = [];

    const queue = trackResolver.createRateLimitedQueue({
      minIntervalMs: 1100,
      nowFn: () => fakeNow,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      }
    });

    await Promise.all([
      queue.schedule(async () => { callTimes.push(fakeNow); fakeNow += 150; return 'a'; }),
      queue.schedule(async () => { callTimes.push(fakeNow); return 'b'; }),
      queue.schedule(async () => { throw new Error('transient'); }).catch(() => {}),
      queue.schedule(async () => { callTimes.push(fakeNow); return 'c'; })
    ]);

    assert.equal(callTimes.length, 3);
    assert.ok(sleeps.every((ms) => ms > 0 && ms <= 1100));
    assert.ok(callTimes[1] - callTimes[0] >= 1100, `Expected >= 1100ms spacing, got ${callTimes[1] - callTimes[0]}`);
  });
});

describe('MusicBrainz & iTunes Track Fetching (js/track-resolver.js)', () => {
  it('resolves multi-disc MusicBrainz tracklists via fullwidth tilde + base-disc fallback and strips matching solo artist', async () => {
    const requestedUrls = [];
    const queue = trackResolver.createRateLimitedQueue({ minIntervalMs: 0 });

    const fetchImpl = async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('query=catno%3ACPCA-1043~4')) {
        return { ok: true, status: 200, async json() { return { releases: [] }; } };
      }
      if (u.includes('query=catno%3ACPCA-1043')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              releases: [
                { id: '22222222-2222-4222-8222-222222222222', title: 'BOF IV OST', status: 'Official', 'label-info': [{ 'catalog-number': 'CPCA-1043~4' }] }
              ]
            };
          }
        };
      }
      if (u.includes('22222222-2222-4222-8222-222222222222')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              id: '22222222-2222-4222-8222-222222222222',
              title: 'Breath of Fire IV OST',
              'label-info': [{ 'catalog-number': 'CPCA-1043~4' }],
              media: [
                {
                  position: 1,
                  format: 'CD',
                  tracks: [
                    { position: 1, title: 'The End and The Beginning', length: 185000, 'artist-credit': [{ name: 'カプコン' }] }
                  ]
                },
                {
                  position: 2,
                  format: 'Blu-ray Disc',
                  tracks: [
                    { position: 1, title: 'Ending Vocal', length: 240000, 'artist-credit': [{ name: 'Special Singer' }] }
                  ]
                }
              ]
            };
          }
        };
      }
      return { ok: true, status: 200, async json() { return { releases: [] }; } };
    };

    const item = {
      id: 'bof4',
      artist: 'Capcom (カプコン)',
      artistJa: 'カプコン',
      title: 'Breath of Fire IV OST',
      regCatNo: 'CPCA-1043～4',
      mbEditions: [{ catno: 'CPCA-1043～4', label: 'Regular' }]
    };

    const res = await trackResolver.fetchTracksForItem(item, { fetchImpl, queue });
    assert.equal(res.trackSource, 'musicbrainz');
    assert.equal(res.sourceDetail, 'CPCA-1043~4');
    assert.equal(res.mbid, '22222222-2222-4222-8222-222222222222');
    assert.equal(res.tracks.length, 2);
    assert.deepEqual(res.tracks[0], { disc: 1, mediaType: 'CD', number: 1, title: 'The End and The Beginning', durationMs: 185000 });
    assert.deepEqual(res.tracks[1], { disc: 2, mediaType: 'BD', number: 1, title: 'Ending Vocal', artist: 'Special Singer', durationMs: 240000 });
  });

  it('falls back to iTunes Search + Lookup for physical CDs without MB data and handles digitalOnly singles directly', async () => {
    const queue = trackResolver.createRateLimitedQueue({ minIntervalMs: 0 });
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org')) {
        return { ok: true, status: 200, async json() { return { releases: [] }; } };
      }
      if (u.includes('itunes.apple.com/search') && u.includes('entity=song') && u.includes('gradation')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              results: [{ wrapperType: 'track', trackName: 'gradation', artistName: '花たん', collectionName: 'gradation - Single', trackTimeMillis: 210000 }]
            };
          }
        };
      }
      if (u.includes('itunes.apple.com/search') && u.includes('slash')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              results: [
                { collectionId: 5001, collectionName: 'slash (Limited)', artistName: 'yama' },
                { collectionId: 5002, collectionName: 'slash - Single (通常盤 Regular)', artistName: 'yama' }
              ]
            };
          }
        };
      }
      if (u.includes('itunes.apple.com/lookup?id=5002')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              results: [
                { wrapperType: 'collection', collectionId: 5002 },
                { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: 'slash', artistName: 'yama', trackTimeMillis: 221000 },
                { wrapperType: 'track', discNumber: 1, trackNumber: 2, trackName: 'strokes', artistName: 'yama', trackTimeMillis: 198000 }
              ]
            };
          }
        };
      }
      return { ok: true, status: 200, async json() { return { results: [] }; } };
    };

    const physicalRes = await trackResolver.fetchTracksForItem({
      id: 'yama',
      artist: 'yama',
      title: 'slash',
      regCatNo: 'SRCL-12539',
      itunesQuery: 'slash yama',
      requiredGroups: [['slash'], ['yama']]
    }, { fetchImpl, queue });

    assert.equal(physicalRes.trackSource, 'itunes');
    assert.equal(physicalRes.tracks.length, 2);
    assert.equal(physicalRes.tracks[0].title, 'slash');
    assert.equal(physicalRes.tracks[1].durationMs, 198000);

    const digitalRes = await trackResolver.fetchTracksForItem({
      id: 'dig-01',
      digitalOnly: true,
      artist: 'Hanatan',
      artistJa: '花たん',
      title: 'gradation',
      itunesQuery: 'gradation 花たん',
      requiredGroups: [['gradation'], ['hanatan', '花たん']]
    }, { fetchImpl, queue });

    assert.equal(digitalRes.trackSource, 'itunes');
    assert.equal(digitalRes.tracks.length, 1);
    assert.equal(digitalRes.tracks[0].mediaType, 'Digital');
    assert.equal(digitalRes.tracks[0].title, 'gradation');
  });
});

describe('Smart Paste Parser & Variant-Aware Track Matcher (js/track-resolver.js)', () => {
  it('parses multi-disc, numbered, tabbed, and duration text and round-trips through formatTracklistForEdit', () => {
    const pasted = [
      'Disc 1 (CD)',
      '1. Opening Theme (4:12)',
      '02 - Coupling Track [3:58]',
      '03\tEnding Suite\tGuest Vocal\t1:02:03',
      '',
      'Disc 2 (Blu-ray)',
      'Live Digest 15:30'
    ].join('\n');

    const parsed = trackResolver.parseTracklistText(pasted);
    assert.equal(parsed.length, 4);
    assert.deepEqual(parsed[0], { disc: 1, mediaType: 'CD', number: 1, title: 'Opening Theme', durationMs: 252000 });
    assert.deepEqual(parsed[1], { disc: 1, mediaType: 'CD', number: 2, title: 'Coupling Track', durationMs: 238000 });
    assert.deepEqual(parsed[2], { disc: 1, mediaType: 'CD', number: 3, title: 'Ending Suite', artist: 'Guest Vocal', durationMs: 3723000 });
    assert.deepEqual(parsed[3], { disc: 2, mediaType: 'BD', number: 1, title: 'Live Digest', durationMs: 930000 });

    const serialized = trackResolver.formatTracklistForEdit(parsed);
    const reparsed = trackResolver.parseTracklistText(serialized);
    assert.deepEqual(reparsed, parsed);
  });

  it('classifies track variants accurately and separates vocal vs instrumental/short/alternate overlap', () => {
    assert.equal(trackResolver.classifyTrackVariant('ホウキボシ'), 'vocal');
    assert.equal(trackResolver.classifyTrackVariant('ホウキボシ (Instrumental)'), 'instrumental');
    assert.equal(trackResolver.classifyTrackVariant('slash -Off Vocal Ver.-'), 'instrumental');
    assert.equal(trackResolver.classifyTrackVariant('青い記憶 (TV Size)'), 'short');
    assert.equal(trackResolver.classifyTrackVariant('スタート! (Acoustic Ver.)'), 'alternate');
    assert.equal(trackResolver.classifyTrackVariant('Bonus Song', 'Off Vocal'), 'instrumental');

    const targetTracks = [
      { number: 1, title: 'Houkiboshi', titleJa: 'ホウキボシ' },
      { number: 2, title: 'Houkiboshi (Instrumental)', titleJa: 'ホウキボシ (Instrumental)' },
      { number: 3, title: 'Aoi Kioku (TV Size)' },
      { number: 4, title: 'Brand New Coupling' }
    ];
    const ownedTracks = [
      { number: 1, title: 'ホウキボシ' },
      { number: 2, title: 'Aoi Kioku' },
      { number: 3, title: 'Unrelated Song' }
    ];

    const cmp = trackResolver.compareTrackLists(targetTracks, ownedTracks);
    assert.equal(cmp.total, 4);
    assert.equal(cmp.exactCount, 1);   // Full vocal Houkiboshi <-> ホウキボシ
    assert.equal(cmp.variantCount, 2); // Instrumental Houkiboshi vs full vocal, TV Size Aoi Kioku vs full vocal
    assert.equal(cmp.matches[0].matchType, 'exact');
    assert.equal(cmp.matches[1].matchType, 'variant');
    assert.equal(cmp.matches[2].matchType, 'variant');
    assert.equal(cmp.matches[3].matchType, 'none');
  });

  it('exposes DiskCrate.db and DiskCrate.trackResolver alongside legacy CDHunt alias in browser context', () => {
    const sandbox = {};
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    for (const file of ['js/storage.js', 'js/db.js', 'js/cover-resolver.js', 'js/track-resolver.js']) {
      vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, file), 'utf8'), sandbox);
    }
    assert.equal(sandbox.window.DiskCrate, sandbox.window.CDHunt);
    assert.equal(typeof sandbox.window.DiskCrate.db.getTrackCache, 'function');
    assert.equal(typeof sandbox.window.DiskCrate.trackResolver.compareTrackLists, 'function');
    assert.equal(sandbox.window.CDHunt.db, sandbox.window.DiskCrate.db);
    assert.equal(sandbox.window.CDHunt.trackResolver, sandbox.window.DiskCrate.trackResolver);
  });

  it('covers lookupReleaseCandidates barcode, catno, text search, iTunes fallback, and parser edge cases', async () => {
    const queue = { schedule(fn) { return fn(); } };

    // Barcode lookup on MusicBrainz
    const barcodeCands = await trackResolver.lookupReleaseCandidates('4547366611397', {
      queue,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('query=barcode%3A4547366611397')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                releases: [
                  { id: '11111111-1111-4111-8111-111111111111', title: 'slash', barcode: '4547366611397', 'artist-credit': [{ name: 'yama' }], 'label-info': [{ 'catalog-number': 'SRCL-12539' }] }
                ]
              };
            }
          };
        }
        if (u.includes('11111111-1111-4111-8111-111111111111')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '11111111-1111-4111-8111-111111111111',
                title: 'slash',
                'artist-credit': [{ name: 'yama' }],
                'label-info': [{ 'catalog-number': 'SRCL-12539' }],
                media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'slash', length: 210000 }] }]
              };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { results: [] }; } };
      }
    });
    assert.equal(barcodeCands.length, 1);
    assert.equal(barcodeCands[0].catNo, 'SRCL-12539');
    assert.equal(barcodeCands[0].tracks.length, 1);

    // Text lookup -> empty MB -> iTunes album + track fallback
    const itunesCands = await trackResolver.lookupReleaseCandidates('Sol-fa AKFG', {
      queue,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('musicbrainz.org')) {
          return { ok: true, status: 200, async json() { return { releases: [] }; } };
        }
        if (u.includes('itunes.apple.com/search')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { results: [{ collectionId: 999, artistName: 'ASIAN KUNG-FU GENERATION', collectionName: 'Sol-fa', trackCount: 12 }] };
            }
          };
        }
        if (u.includes('itunes.apple.com/lookup?id=999')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                results: [
                  { wrapperType: 'collection', artistName: 'ASIAN KUNG-FU GENERATION', collectionName: 'Sol-fa' },
                  { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: 'Rewrite', trackTimeMillis: 225000 }
                ]
              };
            }
          };
        }
        return { ok: false, status: 404 };
      }
    });
    assert.equal(itunesCands.length, 1);
    assert.equal(itunesCands[0].trackSource, 'itunes');
    assert.equal(itunesCands[0].tracks[0].title, 'Rewrite');

    assert.deepEqual(await trackResolver.lookupReleaseCandidates('   '), []);
    assert.deepEqual(trackResolver.parseTracklistText(''), []);
    assert.deepEqual(trackResolver.normalizeTracksList('bad'), []);

    // Catalog number with tilde ('~') fallback query on MusicBrainz -> iTunes empty fallback
    const seenQueries = [];
    const tildeEmpty = await trackResolver.lookupReleaseCandidates('SRCL-12539~40', {
      queue,
      fetchImpl: async (url) => {
        seenQueries.push(String(url));
        return { ok: true, status: 200, async json() { return { releases: [], results: [] }; } };
      }
    });
    assert.deepEqual(tildeEmpty, []);
    assert.ok(seenQueries.some((u) => u.includes('catno%3ASRCL-12539~40')));
    assert.ok(seenQueries.some((u) => u.includes('catno%3ASRCL-12539&')));

    // tryMusicBrainzTracks direct MBID lookup path
    const directRes = await trackResolver.tryMusicBrainzTracks(
      { artist: 'yama', title: 'slash', regCatNo: 'SRCL-12539', barcode: '4547366611397', mbid: '11111111-1111-4111-8111-111111111111' },
      {
        queue,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {
              id: '11111111-1111-4111-8111-111111111111',
              title: 'slash',
              'artist-credit': [{ name: 'yama' }],
              'label-info': [{ 'catalog-number': 'SRCL-12539' }],
              media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Direct MBID Track', length: 180000 }] }]
            };
          }
        })
      }
    );
    assert.equal(directRes.trackSource, 'musicbrainz');
    assert.equal(directRes.sourceDetail, 'SRCL-12539');

    // tryMusicBrainzTracks multi-candidate scoring + non-matching label fallback path
    const searchSortRes = await trackResolver.tryMusicBrainzTracks(
      { artist: 'yama', title: 'slash', regCatNo: 'SRCL-12539' },
      {
        queue,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('query=catno%3ASRCL-12539')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  releases: [
                    { id: '22222222-2222-4222-8222-222222222222', status: 'Bootleg', 'label-info': [{ 'catalog-number': 'ALT-999' }] },
                    { id: '33333333-3333-4333-8333-333333333333', status: 'Official', country: 'JP', media: [{}], 'label-info': [{ 'catalog-number': 'SRCL-12539' }] }
                  ]
                };
              }
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '33333333-3333-4333-8333-333333333333',
                title: 'slash',
                'label-info': [{ 'catalog-number': 'ALT-JP-01' }],
                media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Sorted Candidate Track', length: 200000 }] }]
              };
            }
          };
        }
      }
    );
    assert.equal(searchSortRes.trackSource, 'musicbrainz');
    assert.equal(searchSortRes.sourceDetail, 'ALT-JP-01');
  });

  it('covers track-resolver & cover-resolver standalone VM fallbacks, edge branches, and negative HTTP paths', async () => {
    const coverPath = path.join(ROOT_DIR, 'js', 'cover-resolver.js');
    const trackPath = path.join(ROOT_DIR, 'js', 'track-resolver.js');

    // 1) Standalone VM load of track-resolver WITHOUT coverResolver + legacy window.CDHunt alias -> hits fallback normalizeForMatch (23-31) & classifyItunesEdition (36-47)
    const sbNoCover = { window: null, self: null, globalThis: null, CDHunt: { config: {} }, URL, setTimeout };
    sbNoCover.window = sbNoCover;
    sbNoCover.self = sbNoCover;
    sbNoCover.globalThis = sbNoCover;
    vm.runInNewContext(fs.readFileSync(trackPath, 'utf8'), sbNoCover, { filename: trackPath });
    const trStandalone = sbNoCover.DiskCrate.trackResolver;
    assert.equal(trStandalone.deriveTrackReleaseKey({ artistJa: 'ヤマ', titleJa: 'スラッシュ' }), 'item:ヤマ|スラッシュ');
    assert.equal(trStandalone.deriveTrackReleaseKey(null), '');
    assert.equal(trStandalone.deriveTrackReleaseKey({}), '');
    assert.equal(trStandalone.deriveTrackReleaseKey({ barcode: '123' }), '');
    assert.equal(trStandalone.deriveTrackReleaseKey({ regCatNo: 'NONE', id: 'id-only' }), 'item:|id only');
    assert.equal(trStandalone.deriveTrackReleaseKey({ mbEditions: [{ catno: 'ED-001' }] }), 'catno:ED-001');

    // Exercise fallback classifyItunesEdition inside tryItunesTracks without coverResolver
    const sbItunes = await trStandalone.tryItunesTracks(
      { artist: 'yama', title: 'slash', digitalOnly: false, artistJa: 'ヤマ', titleJa: 'スラッシュ', requiredGroups: [[], [' ', 'yama']] },
      {
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/search')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  results: [
                    null,
                    { collectionId: 101, artistName: 'yama', collectionName: 'slash (Limited Edition)' },
                    { collectionId: 102, artistName: 'yama', collectionName: 'slash (Anime Edition)' },
                    { collectionId: 103, artistName: 'yama', collectionName: 'slash (Regular)' },
                    { collectionId: 104, artistName: 'yama', collectionName: 'slash' },
                    { collectionId: 105, artistName: 'yama', collectionName: 'slash (Deluxe)' },
                    { collectionId: 106, artistName: 'yama', collectionName: 'slash (Special Edition)' }
                  ]
                };
              }
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                results: [
                  { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: 'slash', artistName: 'Guest Artist', trackTimeMillis: 210000 }
                ]
              };
            }
          };
        }
      }
    );
    assert.equal(sbItunes.trackSource, 'itunes');
    assert.equal(sbItunes.tracks[0].artist, 'Guest Artist');

    // Digital fallback song-only & direct tryItunesTracks guards
    assert.equal((await trStandalone.tryItunesTracks(null, { fetchImpl: async () => ({}) })).tracks.length, 0);
    assert.equal((await trStandalone.tryItunesTracks({ title: '' }, { fetchImpl: async () => ({}) })).tracks.length, 0);
    const digSongOnly = await trStandalone.tryItunesTracks(
      { artist: 'Solo', title: 'SingleSong', digitalOnly: true, itunesQuery: 'Solo SingleSong' },
      {
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/search')) {
            return { ok: true, status: 200, async json() { return { results: [{ trackName: 'SingleSong', artistName: 'Solo', trackTimeMillis: 150000 }] }; } };
          }
          return { ok: false, status: 404 };
        }
      }
    );
    assert.equal(digSongOnly.tracks[0].mediaType, 'Digital');
    assert.equal(digSongOnly.tracks[0].durationMs, 150000);

    // 2) Normalization, formatting, parsing, comparison edge cases on trackResolver
    assert.equal(trackResolver.formatDurationMs(null), '');
    assert.equal(trackResolver.formatDurationMs(-5), '');
    assert.equal(trackResolver.formatDurationMs(3661000), '1:01:01');
    const normList = trackResolver.normalizeTracksList([
      null,
      { title: '   ' },
      { disc: 0, mediaType: 'Blu-ray', number: 'bad', title: 'BD Concert', titleJa: 'コンサート', artist: 'Live Act', durationMs: -1, notes: 'Short Ver.' },
      { disc: 2, mediaType: 'DVD', number: 1, title: 'Making', durationMs: 65000 },
      { disc: 3, mediaType: 'Digital', number: 1, title: 'Dig Track' }
    ]);
    assert.equal(normList.length, 3);
    assert.equal(normList[0].mediaType, 'BD');
    assert.equal(normList[0].number, 1);
    assert.equal(normList[1].mediaType, 'DVD');
    assert.equal(normList[2].mediaType, 'Digital');

    assert.equal(trackResolver.resolveEffectiveTracks(null).tracks.length, 0);
    assert.equal(trackResolver.resolveEffectiveTracks({ id: 'x', mbid: 'uuid-1' }).mbid, 'uuid-1');
    const manRes = trackResolver.resolveEffectiveTracks(
      { id: 'x', regCatNo: 'Z-1' },
      { manualRecord: { tracks: [{ number: 1, title: 'Manual Track' }] }, cacheRecord: { mbid: 'cache-mbid' } }
    );
    assert.equal(manRes.sourceDetail, 'Custom');
    assert.equal(manRes.mbid, 'cache-mbid');
    const catFallback = trackResolver.resolveEffectiveTracks({ id: 'x', tracks: [{ number: 1, title: 'Cat Track' }] });
    assert.equal(catFallback.sourceDetail, 'Catalog');
    const cacheObj = trackResolver.resolveEffectiveTracks(
      { id: 'x', regCatNo: 'Z-1' },
      { cacheRecord: { tracks: [{ number: 1, title: 'Cached Track' }] } }
    );
    assert.equal(cacheObj.trackSource, 'musicbrainz');

    // Explicit source modes + Cassette fallback mediaType + defaultMbQueue config branches
    const queue = { schedule(fn) { return fn(); } };
    sbNoCover.CDHunt.config.mbTrackMinIntervalMs = 0;
    assert.equal((await trStandalone.fetchTracksForItem({ artist: 'A', title: 'B', regCatNo: 'X-1', digitalOnly: false }, { source: 'musicbrainz', fetchImpl: async () => ({ ok: false, status: 500 }) })).tracks.length, 0);
    delete sbNoCover.CDHunt.config.mbTrackMinIntervalMs;
    assert.equal(trackResolver.normalizeTracksList([{ number: 1, title: 'Tape', mediaType: 'Cassette' }])[0].mediaType, 'CD');
    assert.equal((await trackResolver.fetchTracksForItem({ artist: 'A', title: 'B' }, { source: 'itunes', fetchImpl: async () => ({ ok: false, status: 500 }) })).tracks.length, 0);

    // Rate-limited queue exercising default sleepFn & dynamic minIntervalMs function
    let nowTick = 0;
    const dynQueue = trackResolver.createRateLimitedQueue({
      minIntervalMs: () => 5,
      nowFn: () => nowTick++
    });
    assert.equal(await dynQueue.schedule(() => 'first'), 'first');
    assert.equal(await dynQueue.schedule(() => 'second'), 'second');

    // parseTracklistText & formatTracklistForEdit (tabbed, disc headers, bare durations, blank/dash lines)
    assert.equal(trackResolver.formatTracklistForEdit([]), '');
    const parsedMulti = trackResolver.parseTracklistText([
      '',
      '[CD]:',
      '1\tOpening\tGuest\t3:05',
      '2. Middle - 4:10',
      '[Blu-ray]',
      'Disc 2 - DVD:',
      'Bonus 1:02:03',
      '----'
    ].join('\n'));
    assert.ok(parsedMulti.length >= 3);
    assert.equal(parsedMulti[0].artist, 'Guest');
    assert.equal(parsedMulti[1].durationMs, 250000);
    const formattedOut = trackResolver.formatTracklistForEdit(parsedMulti);
    assert.ok(formattedOut.includes('Disc 2'));
    assert.ok(formattedOut.includes('\tGuest\t'));

    // Variant classification & comparison (instrumental/short/alternate/CJK compact/titleJa)
    assert.equal(trackResolver.classifyTrackVariant('Theme (Off Vocal)'), 'instrumental');
    assert.equal(trackResolver.classifyTrackVariant('Theme - TV Size'), 'short');
    assert.equal(trackResolver.classifyTrackVariant('Theme', 'Acoustic'), 'alternate');
    assert.equal(trackResolver.normalizeTrackTitle('Theme - Off Vocal -').base, 'theme');
    assert.equal(trackResolver.normalizeTrackTitle('Theme [Short Size]').base, 'theme');
    const cmp = trackResolver.compareTrackLists(
      [{ number: 1, title: 'ア イ ウ', titleJa: 'ア イ ウ' }, { number: 2, title: 'Song (TV Size)' }, { number: 3, title: '' }],
      [{ number: 1, title: 'アイウ', titleJa: 'アイウ' }, { number: 2, title: 'Song', titleJa: 'ソング' }]
    );
    assert.equal(cmp.matches[0].matchType, 'exact');
    assert.equal(cmp.matches[1].matchType, 'variant');

    // fetchTracksForItem & tryMusicBrainzTracks & lookupReleaseCandidates HTTP error/non-ok/empty branches
    assert.equal((await trackResolver.fetchTracksForItem(null)).tracks.length, 0);
    assert.equal((await trackResolver.tryMusicBrainzTracks(null, { fetchImpl: async () => ({}) })).tracks.length, 0);
    const emptyMbRes = await trackResolver.fetchTracksForItem(
      { artist: 'A', title: 'B', digitalOnly: false, regCatNo: ' ', mbEditions: [{ catno: 'BAD-1' }], mbid: '99999999-9999-4999-8999-999999999999' },
      {
        source: 'auto',
        queue,
        fetchImpl: async (u) => {
          if (String(u).includes('99999999-9999-4999-8999-999999999999')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return { media: [null, { tracks: [null, { title: '', recording: {} }, { position: 0, number: 'x', recording: { title: 'RecTitle', 'artist-credit': [{ artist: { name: 'Side' }, joinphrase: '' }] } }] }] };
              }
            };
          }
          return { ok: false, status: 500 };
        }
      }
    );
    assert.equal(emptyMbRes.tracks[0].title, 'RecTitle');

    const failMbSearch = await trackResolver.tryMusicBrainzTracks(
      { artist: '日本語', title: '曲名', requiredGroups: [['日本語']], regCatNo: 'N/A', barcode: '4547366000099' },
      {
        queue,
        fetchImpl: async () => ({ ok: true, status: 200, async json() { return { releases: [null, { id: '44444444-4444-4444-8444-444444444444' }] }; } })
      }
    );
    assert.equal(failMbSearch.tracks.length, 0);

    // lookupReleaseCandidates malformed JSON / throw / duplicate IDs / iTunes error branches
    const errCands = await trackResolver.lookupReleaseCandidates('text query', {
      queue,
      fetchImpl: async (u) => {
        if (String(u).includes('musicbrainz.org/ws/2/release/?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { releases: [null, { id: '55555555-5555-4555-8555-555555555555', title: '東京' }, { id: '55555555-5555-4555-8555-555555555555' }] };
            }
          };
        }
        if (String(u).includes('55555555-5555-4555-8555-555555555555')) {
          throw new Error('detail fetch fail');
        }
        return { ok: false, status: 503 };
      }
    });
    assert.equal(errCands.length, 1);
    assert.equal(errCands[0].titleJa, '東京');

    const itunesErrCands = await trackResolver.lookupReleaseCandidates('unknown artist', {
      queue,
      fetchImpl: async (u) => {
        if (String(u).includes('musicbrainz.org')) throw new Error('mb down');
        if (String(u).includes('itunes.apple.com/search')) {
          return { ok: true, status: 200, async json() { return { results: [null, { collectionId: 777, collectionName: 'Album X' }] }; } };
        }
        throw new Error('lookup down');
      }
    });
    assert.equal(itunesErrCands.length, 1);
    assert.equal(itunesErrCands[0].artist, 'Unknown Artist');

    // 3) Cover-resolver VM test covering Image failures, buildJacketSearchQuery, tryMusicBrainzCovers, tryItunesCovers
    const coverSb = {
      window: null,
      self: null,
      globalThis: null,
      CDHunt: {},
      setTimeout,
      clearTimeout,
      Image: class {
        set src(v) {
          if (String(v).includes('good')) {
            this.naturalWidth = 600;
            this.naturalHeight = 600;
            setTimeout(() => { if (this.onload) this.onload(); }, 0);
          } else {
            this.naturalWidth = 0;
            this.naturalHeight = 0;
            setTimeout(() => { if (this.onerror) this.onerror(); }, 0);
          }
        }
      },
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('musicbrainz.org') && u.includes('ERR')) return { ok: false, status: 500 };
        if (u.includes('musicbrainz.org')) {
          return { ok: true, status: 200, async json() { return { releases: [{ id: 'bad-id' }, { id: 'good-rel' }] }; } };
        }
        if (u.includes('itunes.apple.com') && u.includes('FAIL')) return { ok: false, status: 502 };
        if (u.includes('itunes.apple.com') && u.includes('FallbackTerm')) {
          return { ok: true, status: 200, async json() { return { results: [{ trackName: '邦題', artworkUrl100: 'https://img.example/good-100x100bb.jpg' }] }; } };
        }
        return { ok: true, status: 200, async json() { return { results: [] }; } };
      }
    };
    coverSb.window = coverSb;
    coverSb.self = coverSb;
    coverSb.globalThis = coverSb;
    vm.runInNewContext(fs.readFileSync(coverPath, 'utf8'), coverSb, { filename: coverPath });
    const cov = coverSb.DiskCrate.coverResolver;

    assert.equal(cov.buildJacketSearchQuery(null), '通常盤 CD');
    assert.equal(cov.buildJacketSearchQuery({ digitalOnly: true }), 'ジャケット');
    assert.ok(cov.buildJacketSearchQuery({ artist: 'A (feat. B)', titleJa: 'タイトル', digitalOnly: true }).includes('ジャケット'));
    sbNoCover.CDHunt.config.mbTrackMinIntervalMs = -1;
    try { await trStandalone.tryMusicBrainzTracks({ regCatNo: 'ERR-1' }, { fetchImpl: async () => ({}) }); } catch (e) {}
    try { await trStandalone.tryMusicBrainzTracks({ regCatNo: 'ERR-1' }, { queue: { schedule() { return Promise.reject(new Error('qfail')); } }, fetchImpl: async () => ({}) }); } catch (e) {}
    assert.equal(cov.buildJacketSearchQuery({ artist: 'A', title: 'T', regCatNo: 'N/A' }), 'A T 通常盤 CD');
    assert.equal(cov.classifyItunesEdition('T (Standard)', false).score, 120);
    assert.equal(cov.classifyItunesEdition('T (Special Edition)', false).score, 80);
    assert.equal(cov.classifyItunesEdition('T', true).label, '配信 Digital');

    const mbCovers = await cov.tryMusicBrainzCovers({ regCatNo: 'BAD', mbEditions: [{ catno: 'ERR' }, { catno: 'OK-1', label: '通常盤' }] });
    assert.equal(mbCovers.length, 1);

    const itCovers = await cov.tryItunesCovers({
      artist: 'A',
      artistJa: 'アーティスト',
      title: 'Title',
      titleJa: 'FallbackTerm',
      itunesQuery: 'A Title',
      digitalOnly: false,
      requiredGroups: [[], [' ', '邦題']]
    });
    assert.equal(itCovers.length, 1);
    assert.equal((await cov.tryItunesCovers({ itunesQuery: 'FAIL', digitalOnly: false })).length, 0);
  });

  it('sweeps remaining branch edge cases in track-resolver.js and cover-resolver.js', async () => {
    const cov = require('../js/cover-resolver.js');
    const tr = require('../js/track-resolver.js');
    const vm = require('node:vm');
    const fs = require('node:fs');
    const path = require('node:path');

    // --- 1) js/cover-resolver.js remaining branches ---
    assert.equal(
      (await cov.tryMusicBrainzCovers({ regCatNo: 'C-1', title: 'T', artist: 'A' }, async () => ({
        ok: true,
        async json() { return { releases: 'not-array' }; }
      }))).length,
      0
    );
    assert.equal(
      (await cov.tryItunesCovers(
        { artist: '', title: '', itunesQuery: '', digitalOnly: false, requiredGroups: null },
        async () => ({ ok: true, async json() { return { results: 'not-array' }; } })
      )).length,
      0
    );
    assert.equal(
      (await cov.tryItunesCovers(
        { artist: 'Act (Alias)', title: 'Title', itunesQuery: '', digitalOnly: false, requiredGroups: [] },
        async () => ({ ok: true, async json() { return { results: 'bad' }; } })
      )).length,
      0
    );

    // Build item hitting duplicate/blank fallback terms & >2 fallback terms
    const qDup = cov.buildJacketSearchQuery({ artist: 'A', title: 'T (A)', titleJa: 'T (B)', regCatNo: '' });
    assert.ok(qDup.length > 0);

    // --- 2) js/track-resolver.js: classifyItunesEdition, parseTracklistText, normalizeTrackTitle, compareTrackLists ---
    assert.deepEqual(cov.classifyItunesEdition(null, true), { isRegular: true, label: '配信 Digital', score: 100 });
    assert.equal(cov.classifyItunesEdition(null, false).isRegular, true);
    assert.equal(tr.classifyTrackVariant('Song (Instrumental)'), 'instrumental');
    assert.equal(tr.classifyTrackVariant('Song (TV Size)'), 'short');
    assert.equal(tr.classifyTrackVariant('Song (Remix)'), 'alternate');
    assert.equal(tr.normalizeTrackTitle('Title (Chorus) [Instrumental] -TV Size-').base, tr.normalizeTrackTitle('Title (Chorus)').base);
    assert.equal(tr.classifyTrackVariant('Title (Live Version)'), 'alternate');
    assert.equal(tr.compareTrackLists([], []).exactCount, 0);

    const parsedBlank = tr.parseTracklistText('\n  ---  \n01. Alpha (01:02:03)\n02. Beta (99:99)\n');
    assert.equal(parsedBlank.length, 3);
    assert.equal(parsedBlank[1].durationMs, (3600 + 120 + 3) * 1000);
    assert.equal(parsedBlank[2].durationMs, undefined);

    const normEmptyTracks = tr.normalizeTracksList([
      { number: 1, title: 'Dvd Track', mediaType: 'DVD-Video' },
      { number: 2, title: 'Web Track', mediaType: 'Web Stream' },
      { number: 3, title: 'Unknown', mediaType: null }
    ]);
    assert.equal(normEmptyTracks[0].mediaType, 'DVD');
    assert.equal(normEmptyTracks[1].mediaType, 'Digital');
    assert.equal(normEmptyTracks[2].mediaType, 'CD');

    // --- 3) tryMusicBrainzTracks edge branches ---
    const fastQueue = { schedule: (fn) => fn() };
    const mbEdgeTracks = await tr.tryMusicBrainzTracks(
      { id: 'mb-e', artist: '', title: 'T', regCatNo: 'MB-1' },
      {
        queue: fastQueue,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('?query=')) {
            return {
              ok: true,
              async json() {
                return {
                  releases: [
                    { id: 'rel-null-full', 'label-info': [{ 'catalog-number': 'MB-1' }] },
                    { id: 'rel-good', 'label-info': [{ 'catalog-number': '' }] }
                  ]
                };
              }
            };
          }
          if (u.includes('rel-null-full')) {
            return { ok: false };
          }
          return {
            ok: true,
            async json() {
              return {
                title: '',
                'artist-credit': [null, { artist: { name: 'Act' } }],
                'label-info': [{ 'catalog-number': '' }],
                media: [
                  { format: 'DVD', tracks: 'bad' },
                  { format: 'Digital Media', tracks: [{ position: 1, title: 'T1' }] }
                ]
              };
            }
          };
        }
      }
    );
    assert.equal(mbEdgeTracks.trackSource, 'musicbrainz');
    assert.equal(mbEdgeTracks.mbid, 'rel-good');

    // VM default opts check on tryMusicBrainzTracks without fetch
    const trPath = path.join(__dirname, '..', 'js', 'track-resolver.js');
    const trVm = { URL, URLSearchParams, Map, Set, Object, Array, String, Number, Math, Date, JSON, RegExp, Error, Promise };
    trVm.window = trVm;
    trVm.globalThis = trVm;
    vm.runInNewContext(fs.readFileSync(trPath, 'utf8'), trVm, { filename: trPath });
    assert.equal((await trVm.DiskCrate.trackResolver.tryMusicBrainzTracks({ id: 'x', title: 'T', regCatNo: 'C-1' })).tracks.length, 0);

    // --- 4) tryItunesTracks edge branches (CJK compact, US storefront, throwing fetch, digitalOnly bestSongMatch) ---
    const itCjk = await tr.tryItunesTracks(
      {
        id: 'it-cjk',
        artist: '',
        artistJa: '歌手 名',
        title: '',
        titleJa: '曲 タイトル',
        digitalOnly: true,
        requiredGroups: [[], [' ', '曲タイトル']]
      },
      {
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('country=jp')) {
            return { ok: true, async json() { return { results: 'non-array' }; } };
          }
          if (u.includes('/search?')) {
            return {
              ok: true,
              async json() {
                return {
                  results: [
                    { wrapperType: 'track', trackName: 'Fail', collectionName: 'Other', artistName: 'Other' },
                    { wrapperType: 'track', kind: 'song', trackName: '曲タイトル', collectionName: '', artistName: '歌手名' }
                  ]
                };
              }
            };
          }
          throw new Error('lookup failed');
        }
      }
    );
    assert.equal(itCjk.trackSource, 'itunes');
    assert.equal(itCjk.tracks[0].mediaType, 'Digital');

    const itNoSongs = await tr.tryItunesTracks(
      { id: 'it-empty', artist: 'A', title: 'T', digitalOnly: false },
      {
        fetchImpl: async () => ({
          ok: true,
          async json() { return { results: [{ wrapperType: 'collection', collectionId: 1, collectionName: 'T', artistName: 'A' }] }; }
        })
      }
    );
    assert.equal(itNoSongs.tracks.length, 0);

    // --- 5) lookupReleaseCandidates edge branches ---
    assert.deepEqual(await tr.lookupReleaseCandidates('   '), []);
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      assert.deepEqual(await tr.lookupReleaseCandidates('query without fetch'), []);
    } finally {
      globalThis.fetch = origFetch;
    }

    // MB !res.ok + non-array releases fallback to iTunes non-array/CJK/catNo/throwing lookup
    const itFallbackCands = await tr.lookupReleaseCandidates('CAT-123~4', {
      queue: fastQueue,
      maxCandidates: 2,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('musicbrainz.org')) {
          return { ok: true, async json() { return { releases: 'not-array' }; } };
        }
        if (u.includes('/search?')) {
          return {
            ok: true,
            async json() {
              return {
                results: [
                  null,
                  { collectionId: 10, collectionName: '日本語アルバム', artistName: '日本語歌手', artworkUrl100: 'https://mzstatic.example/100x100bb.jpg' }
                ]
              };
            }
          };
        }
        throw new Error('lookup err');
      }
    });
    assert.equal(itFallbackCands.length, 1);
    assert.equal(itFallbackCands[0].catNo, 'CAT-123~4');
    assert.equal(itFallbackCands[0].artistJa, '日本語歌手');
    assert.equal(itFallbackCands[0].titleJa, '日本語アルバム');

    // MB candidates with missing title, CJK artist-credit, disambiguation, media formats, and iTunes non-array results
    const mbFallbackCands = await tr.lookupReleaseCandidates('自由検索', {
      queue: fastQueue,
      maxCandidates: 2,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('?query=')) {
          return {
            ok: true,
            async json() {
              return {
                releases: [
                  null,
                  { id: 'dup-id', 'artist-credit': [{ name: '日本語アーティスト' }], disambiguation: 'Deluxe', media: [{ format: 'SACD' }], 'label-info': [{ 'catalog-number': 'SB-1' }] },
                  { id: 'dup-id' },
                  { id: 'rel-no-title', 'artist-credit': [] }
                ]
              };
            }
          };
        }
        return { ok: false };
      }
    });
    assert.equal(mbFallbackCands.length, 2);
    assert.equal(mbFallbackCands[0].editionLabel, 'Deluxe');
    assert.equal(mbFallbackCands[1].title, 'Untitled Release');

    // iTunes throwing completely & !res.ok on search
    const mbBadHttp = await tr.lookupReleaseCandidates('text', {
      queue: fastQueue,
      fetchImpl: async (url) => {
        if (String(url).includes('musicbrainz.org')) return { ok: false };
        return { ok: true, async json() { return { results: 'non-array' }; } };
      }
    });
    assert.deepEqual(mbBadHttp, []);
  });

  it('covers remaining track-resolver iTunes/lookup and cover-resolver tryItunesCovers fallback branches', async () => {
    const fastQueue = { schedule: (fn) => fn() };

    // tryItunesTracks: requiredGroups: [] + CJK compact match + empty collectionName + digitalOnly song fallback + throwing search
    const cjkHit = await trackResolver.tryItunesTracks(
      { artist: 'アーティスト', title: '日本語タイトル', requiredGroups: [] },
      {
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/search?')) {
            if (u.includes('country=us')) throw new Error('network boom');
            return {
              ok: true,
              async json() {
                return {
                  results: [
                    { collectionId: 888, artistName: 'アーティスト', collectionName: '', trackName: '日本語 タイトル' }
                  ]
                };
              }
            };
          }
          if (u.includes('/lookup?id=888')) {
            return {
              ok: true,
              async json() {
                return {
                  results: [
                    { wrapperType: 'collection', collectionName: '' },
                    { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: '日本語タイトル Track', trackTimeMillis: 120000 }
                  ]
                };
              }
            };
          }
          return { ok: false };
        }
      }
    );
    assert.equal(cjkHit.trackSource, 'itunes');
    assert.equal(cjkHit.sourceDetail, 'iTunes JP');

    // tryItunesTracks digitalOnly bestSongMatch fallback with empty collectionName & non-finite duration
    const digitalSong = await trackResolver.tryItunesTracks(
      { artist: 'yama', title: 'slash', requiredGroups: [], digitalOnly: true },
      {
        fetchImpl: async (url) => {
          if (String(url).includes('/search?')) {
            return {
              ok: true,
              async json() {
                return { results: [{ trackName: 'slash', collectionName: '', artistName: 'yama' }] };
              }
            };
          }
          return { ok: false };
        }
      }
    );
    assert.equal(digitalSong.trackSource, 'itunes');
    assert.equal(digitalSong.sourceDetail, 'iTunes JP');

    // lookupReleaseCandidates: maxCandidates: 0, MB rel missing .id, non-catNo iTunes fallback with empty artistName, throwing search
    assert.deepEqual(await trackResolver.lookupReleaseCandidates('yama slash', { maxCandidates: 0, queue: fastQueue, fetchImpl: async () => ({ ok: false }) }), []);

    const mbMissingIdRes = await trackResolver.lookupReleaseCandidates('ABCD-1234', {
      queue: fastQueue,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('musicbrainz.org/ws/2/release/?query=')) {
          return { ok: true, async json() { return { releases: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Rel' }] }; } };
        }
        if (u.includes('musicbrainz.org/ws/2/release/22222222-2222-4222-8222-222222222222')) {
          return { ok: true, async json() { return { title: 'Missing Id' }; } };
        }
        if (u.includes('itunes.apple.com/search')) throw new Error('itunes err');
        return { ok: false };
      }
    });
    assert.equal(mbMissingIdRes.length, 1);
    assert.equal(mbMissingIdRes[0].mbid, '22222222-2222-4222-8222-222222222222');
    assert.equal(mbMissingIdRes[0].title, 'Missing Id');

    const textItunesEmptyArtist = await trackResolver.lookupReleaseCandidates('yama slash', {
      queue: fastQueue,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('musicbrainz.org')) return { ok: true, async json() { return { releases: [] }; } };
        if (u.includes('itunes.apple.com/search')) {
          return {
            ok: true,
            async json() {
              return { results: [{ collectionId: 777, artistName: '', collectionName: 'Slash EP', trackCount: 2 }] };
            }
          };
        }
        if (u.includes('itunes.apple.com/lookup?id=777')) {
          return {
            ok: true,
            async json() {
              return {
                results: [
                  { wrapperType: 'collection', artistName: '', collectionName: 'Slash EP' },
                  { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: 'slash', trackTimeMillis: 190000 }
                ]
              };
            }
          };
        }
        return { ok: false };
      }
    });
    assert.equal(textItunesEmptyArtist.length, 1);
    assert.equal(textItunesEmptyArtist[0].artist, 'Unknown Artist');

    // js/cover-resolver.js tryItunesCovers fallbackTerms branches (titleJa, cleanArtist replace L324, artistJa+baseTitle L326)
    const coverPath = path.join(ROOT_DIR, 'js', 'cover-resolver.js');
    const coverCode = fs.readFileSync(coverPath, 'utf8');
    const seenTerms = [];
    const coverBox = {
      setTimeout,
      clearTimeout,
      Image: class MockImg {
        set src(_v) {
          this.naturalWidth = 300;
          this.naturalHeight = 300;
          setTimeout(() => { if (this.onload) this.onload(); }, 0);
        }
      },
      fetch: async (url) => {
        const u = decodeURIComponent(String(url));
        seenTerms.push(u);
        if (u.includes('titleJaOnly')) {
          return {
            ok: true,
            async json() {
              return {
                results: [{
                  artistName: 'Kenshi Yonezu',
                  collectionName: 'Iris Out',
                  artworkUrl100: 'https://covers.example.test/100x100bb.jpg'
                }]
              };
            }
          };
        }
        return { ok: true, async json() { return { results: [] }; } };
      }
    };
    coverBox.window = coverBox;
    coverBox.self = coverBox;
    coverBox.globalThis = coverBox;
    vm.runInNewContext(coverCode, coverBox, { filename: coverPath });

    const coverRes = await coverBox.DiskCrate.coverResolver.tryItunesCovers({
      itunesQuery: 'titleJaOnly',
      artist: 'Kenshi Yonezu feat. Guest',
      artistJa: '米津玄師',
      title: '"IRIS OUT"',
      titleJa: 'titleJaOnly',
      requiredGroups: []
    });
    assert.equal(coverRes.length, 1);

    const noHitCover = await coverBox.DiskCrate.coverResolver.tryItunesCovers({
      itunesQuery: 'NoMatch Album',
      artist: 'NoMatch feat. Guest',
      artistJa: '別名義',
      title: 'Album',
      titleJa: 'アルバム名',
      requiredGroups: ['MustHaveMissingGroup']
    });
    assert.equal(noHitCover.length, 0);
    const baseFallbackCover = await coverBox.DiskCrate.coverResolver.tryItunesCovers({
      itunesQuery: 'DifferentQuery',
      artist: 'NoMatch (Note)',
      artistJa: '別名義2',
      title: '"Quoted Title"',
      requiredGroups: ['MustHaveMissingGroup']
    });
    assert.equal(baseFallbackCover.length, 0);
    assert.ok(seenTerms.some((t) => t.includes('別名義')));
    assert.ok(seenTerms.some((t) => t.includes('別名義2 Quoted Title')));
    assert.ok(seenTerms.some((t) => t.includes('アルバム名')));
  });

  it('covers remaining track-resolver standalone VM, MB/iTunes edge branches, and cover-resolver fallback branches', async () => {
    const fastQueue = { schedule: (fn) => fn() };

    // 1) Standalone track-resolver.js VM without cover-resolver.js loaded + window.CDHunt.config
    const trPath = path.join(ROOT_DIR, 'js', 'track-resolver.js');
    const trCode = fs.readFileSync(trPath, 'utf8');
    const trWin = { CDHunt: { config: { mbTrackMinIntervalMs: 5 } }, setTimeout, clearTimeout, Date, Math, Array, Object, String, Number, Set, RegExp, encodeURIComponent };
    trWin.window = trWin;
    trWin.globalThis = trWin;
    vm.runInNewContext(trCode, trWin, { filename: trPath });
    const standaloneTr = trWin.DiskCrate.trackResolver;
    const standaloneDigital = await standaloneTr.tryItunesTracks(
      { artist: 'Art', title: 'Song', digitalOnly: true, requiredGroups: [] },
      { fetchImpl: async () => ({ ok: true, async json() { return { results: [{ collectionId: 1, artistName: 'Art', collectionName: null, trackName: 'Song' }] }; } }) }
    );
    assert.equal(standaloneDigital.tracks.length, 1);
    const standalonePhys = await standaloneTr.tryItunesTracks(
      { artist: 'Art', title: 'Song', digitalOnly: false, requiredGroups: [] },
      { fetchImpl: async () => ({ ok: true, async json() { return { results: [{ collectionId: 2, artistName: 'Art', collectionName: null, trackName: 'Song' }] }; } }) }
    );
    assert.equal(standalonePhys.tracks.length, 0);

    // 2) normalizeTrackTitle / compareTrackLists / parseTracklistText / parseDurationToken edges
    assert.equal(trackResolver.normalizeTrackTitle(null).base, '');
    assert.equal(trackResolver.normalizeTrackTitle('Song [Instrumental]').base, 'song');
    assert.equal(trackResolver.normalizeTrackTitle('Song （TV Size）').base, 'song');
    assert.equal(trackResolver.normalizeTrackTitle('Song - Keep Me').base, 'song keep me');
    assert.equal(trackResolver.parseTracklistText('---\n   ').length, 1);
    const cmpEmpty = trackResolver.compareTrackLists([{ title: null }], [{ title: '' }]);
    assert.equal(cmpEmpty.matches.length, 0);

    // 3) tryMusicBrainzTracks: artist-credit [null, { artist: { name } }], item without artist, fullRel without format/label/title
    const mbEdge = await trackResolver.tryMusicBrainzTracks(
      { id: 'x', barcode: '4547366611397' },
      {
        queue: fastQueue,
        fetchImpl: async (u) => {
          if (String(u).includes('?query=')) {
            return {
              ok: true,
              async json() {
                return {
                  releases: [{ id: '33333333-3333-4333-8333-333333333333' }]
                };
              }
            };
          }
          return {
            ok: true,
            async json() {
              return {
                id: '33333333-3333-4333-8333-333333333333',
                'label-info': [{}],
                media: [{
                  position: 1,
                  tracks: [{ position: 1, title: 'NoFormat', length: 1000, 'artist-credit': [null, { artist: { name: 'Alt' } }] }]
                }]
              };
            }
          };
        }
      }
    );
    assert.equal(mbEdge.trackSource, 'musicbrainz');

    // 4) tryItunesTracks: omitted opts (using globalThis.fetch), CJK requiredGroups compact match, lookup results non-array, digitalOnly track without trackNumber, US-only hit, lookup throws
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s.includes('/search?')) {
          if (s.includes('country=jp')) return { ok: true, async json() { return { results: [] }; } };
          return {
            ok: true,
            async json() {
              return {
                results: [
                  { collectionId: 404, trackName: null, artistName: null, collectionName: '日本語コレクション' }
                ]
              };
            }
          };
        }
        return { ok: true, async json() { return { results: [{ wrapperType: 'track', discNumber: 1, trackName: '日本語ソング' }] }; } };
      };
      const omOpts = await trackResolver.tryItunesTracks({
        artist: 'Artist',
        artistJa: '日本語コレクション',
        title: 'Title',
        titleJa: '日本語',
        requiredGroups: [['日本 語']],
        digitalOnly: true
      });
      assert.equal(omOpts.trackSource, 'itunes');
      assert.equal(omOpts.tracks[0].mediaType, 'Digital');
      assert.equal(omOpts.tracks[0].number, 1);
    } finally {
      globalThis.fetch = prevFetch;
    }

    const badLookupRes = await trackResolver.tryItunesTracks(
      { artist: 'yama', title: 'slash', requiredGroups: [] },
      {
        fetchImpl: async (u) => {
          if (String(u).includes('/search?')) {
            return { ok: true, async json() { return { results: [{ collectionId: 505, artistName: 'yama', collectionName: 'slash' }] }; } };
          }
          return { ok: true, async json() { return { results: 'not-array' }; } };
        }
      }
    );
    assert.equal(badLookupRes.tracks.length, 0);

    const throwLookupRes = await trackResolver.tryItunesTracks(
      { artist: 'yama', title: 'slash', requiredGroups: [] },
      {
        fetchImpl: async (u) => {
          if (String(u).includes('/search?')) {
            return { ok: true, async json() { return { results: [{ collectionId: 506, artistName: 'yama', collectionName: 'slash' }] }; } };
          }
          throw new Error('lookup err');
        }
      }
    );
    assert.equal(throwLookupRes.tracks.length, 0);

    // 5) lookupReleaseCandidates(null) & CJK collectionName in iTunes
    assert.deepEqual(await trackResolver.lookupReleaseCandidates(null), []);
    const cjkLookup = await trackResolver.lookupReleaseCandidates('アーティスト アルバム', {
      queue: fastQueue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org')) return { ok: true, async json() { return { releases: [] }; } };
        if (s.includes('/search?')) {
          return { ok: true, async json() { return { results: [{ collectionId: 606, artistName: 'アーティスト', collectionName: '日本語アルバム' }] }; } };
        }
        return {
          ok: true,
          async json() {
            return {
              results: [
                { wrapperType: 'collection', artistName: 'アーティスト', collectionName: '日本語アルバム' },
                { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: '曲1' }
              ]
            };
          }
        };
      }
    });
    assert.equal(cjkLookup[0].titleJa, '日本語アルバム');

    // 6) cover-resolver.js tryItunesCovers: requiredGroups: 'not-array', data.results: null, duplicate fallback terms, missing artist & title
    const coverPath = path.join(ROOT_DIR, 'js', 'cover-resolver.js');
    const coverCode = fs.readFileSync(coverPath, 'utf8');
    const coverBox = {
      setTimeout,
      clearTimeout,
      fetch: async () => ({ ok: true, async json() { return { results: null }; } })
    };
    coverBox.window = coverBox;
    coverBox.self = coverBox;
    coverBox.globalThis = coverBox;
    vm.runInNewContext(coverCode, coverBox, { filename: coverPath });
    const covRes = await coverBox.DiskCrate.coverResolver.tryItunesCovers({
      itunesQuery: 'SameTerm',
      artistJa: 'SameTerm',
      titleJa: 'SameTerm',
      requiredGroups: 'not-array'
    });
    assert.equal(covRes.length, 0);

    // 7) lookupReleaseCandidates: +labels detail fetch, Pseudo-Release deduplication, summary label-info fallback, and 503/429 retries
    const mbCalls = [];
    let busyCount = 0;
    const romanCands = await trackResolver.lookupReleaseCandidates('4988002526055', {
      queue: fastQueue,
      respectRetryAfter: true,
      retryDelayMs: 0,
      sleepFn: async () => {},
      fetchImpl: async (u) => {
        const s = String(u);
        mbCalls.push(s);
        if (s.includes('query=barcode%3A4988002526055') && busyCount === 0) {
          busyCount++;
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'retry-after': '1' })
          };
        }
        if (s.includes('query=barcode%3A4988002526055')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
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
                    'label-info': [{ 'catalog-number': 'VICL-36363' }, { 'catalog-number': '[none]' }]
                  }
                ]
              };
            }
          };
        }
        if (s.includes('/ws/2/release/0ec12de8-78a6-4ea1-b5a5-b5749692cae1') && s.includes('+labels')) {
          if (busyCount === 1) {
            busyCount++;
            return { ok: false, status: 429, headers: new Headers({ 'retry-after': '2' }) };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                id: '0ec12de8-78a6-4ea1-b5a5-b5749692cae1',
                title: 'romanesque',
                media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'romanesque', length: 280000 }] }]
              };
            }
          };
        }
        throw new Error('Unexpected URL (Pseudo-Release should be skipped & +labels required): ' + s);
      }
    });
    assert.equal(romanCands.length, 1);
    assert.equal(romanCands[0].catNo, 'VICL-36363');
    assert.deepEqual(romanCands[0].catNos, ['VICL-36363']);
    assert.equal(romanCands[0].tracks[0].title, 'romanesque');
    assert.equal(mbCalls.some((u) => u.includes('+labels')), true);
    assert.equal(mbCalls.some((u) => u.includes('1db160ab-daa7-4a29-8031-599c4441920f')), false);

    // Exhausted 503 retries returns [] cleanly using default setTimeout sleeper
    const exhausted503 = await trackResolver.lookupReleaseCandidates('4988002526055', {
      queue: fastQueue,
      retryDelayMs: 1,
      fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers({ 'retry-after': 'invalid' }) })
    });
    assert.deepEqual(exhausted503, []);
  });

  it('broadens lookupReleaseCandidates for slash-suffixed JP, spaced/hyphenated Western, doujin catnos, and US iTunes fallback', async () => {
    const queue = { schedule(fn) { return fn(); } };

    // 1) Slash suffix ("AKCY-58074/B") -> quotes catno:"AKCY-58074/B" then falls back to catno:AKCY-58074
    const seenSlash = [];
    const slashRes = await trackResolver.lookupReleaseCandidates('AKCY-58074/B', {
      queue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org/ws/2/release/?query=')) {
          seenSlash.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
          if (seenSlash.length === 1) return { ok: true, status: 200, async json() { return { releases: [] }; } };
          return {
            ok: true,
            status: 200,
            async json() {
              return { releases: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Start!', 'artist-credit': [{ name: 'Rico Sasaki' }] }] };
            }
          };
        }
        return { ok: false, status: 404 };
      }
    });
    assert.equal(seenSlash[0], 'catno:"AKCY-58074/B"');
    assert.equal(seenSlash[1], 'catno:AKCY-58074');
    assert.equal(slashRes.length, 1);

    // 2) Spaced Western ("CDP 7 46447 2") -> quotes catno:"CDP 7 46447 2", compact fallback catno:CDP7464472, then US iTunes fallback
    const seenWest = [];
    const itCountries = [];
    const westRes = await trackResolver.lookupReleaseCandidates('CDP 7 46447 2', {
      queue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org/ws/2/release/?query=')) {
          seenWest.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
          return { ok: true, status: 200, async json() { return { releases: [] }; } };
        }
        if (s.includes('itunes.apple.com/search')) {
          const c = s.includes('country=us') ? 'us' : 'jp';
          itCountries.push(c);
          return {
            ok: true,
            status: 200,
            async json() {
              return { results: c === 'us' ? [{ collectionId: 888, collectionName: 'Western Album', artistName: 'Act', artworkUrl100: 'https://img/100x100bb.jpg' }] : [] };
            }
          };
        }
        return { ok: false, status: 404 };
      }
    });
    assert.equal(seenWest[0], 'catno:"CDP 7 46447 2"');
    assert.equal(seenWest[1], 'catno:CDP7464472');
    assert.deepEqual(itCountries, ['jp', 'us']);
    assert.equal(westRes[0].catNo, 'CDP 7 46447 2');

    // 3) Western numeric ("07599-24200-2") stays catno, never barcode:07599242002; forced codeType handles doujin/valid GS1 digits
    const seenNum = [];
    await trackResolver.lookupReleaseCandidates('07599-24200-2', {
      queue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org/ws/2/release/?query=')) {
          seenNum.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
        }
        return { ok: true, status: 200, async json() { return { releases: [] }; } };
      }
    });
    assert.equal(seenNum[0], 'catno:07599-24200-2');

    const seenValidSepBc = [];
    await trackResolver.lookupReleaseCandidates('4547-36661-139-7', {
      queue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org')) seenValidSepBc.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
        return { ok: true, status: 200, async json() { return { releases: [] }; } };
      }
    });
    assert.equal(seenValidSepBc[0], 'barcode:4547366611397');

    const seenForced = [];
    await trackResolver.lookupReleaseCandidates('STCD0012', {
      queue,
      codeType: 'catno',
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org')) seenForced.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
        return { ok: false, status: 500 };
      }
    });
    assert.equal(seenForced[0], 'catno:STCD0012');

    const seenM3 = [];
    await trackResolver.lookupReleaseCandidates('M3-2024', {
      queue,
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('musicbrainz.org')) seenM3.push(decodeURIComponent(s.split('query=')[1].split('&')[0]));
        return { ok: false, status: 500 };
      }
    });
    assert.equal(seenM3[0], 'catno:M3-2024');
  });
});

describe('Phase 3c External Release Lookup (MBID, iTunes ID, Spotify oEmbed, External Ref)', () => {
  it('resolves direct MusicBrainz release UUIDs and handles invalid/failing responses', async () => {
    const queue = trackResolver.createRateLimitedQueue(0);
    assert.deepEqual(await trackResolver.lookupReleaseByMbid(null), []);
    assert.deepEqual(await trackResolver.lookupReleaseByMbid('not-a-uuid'), []);
    assert.deepEqual(await trackResolver.lookupReleaseByMbid('11111111-1111-4111-8111-111111111111', { fetchImpl: null, queue }), []);

    const errHttp = await trackResolver.lookupReleaseByMbid('11111111-1111-4111-8111-111111111111', {
      queue,
      fetchImpl: async () => ({ ok: false, status: 404 })
    });
    assert.deepEqual(errHttp, []);

    const missingId = await trackResolver.lookupReleaseByMbid('11111111-1111-4111-8111-111111111111', {
      queue,
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    });
    assert.deepEqual(missingId, []);

    const threw = await trackResolver.lookupReleaseByMbid('11111111-1111-4111-8111-111111111111', {
      queue,
      fetchImpl: async () => { throw new Error('network'); }
    });
    assert.deepEqual(threw, []);

    const cjkRes = await trackResolver.lookupReleaseByMbid('22222222-2222-4222-8222-222222222222', {
      queue,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          id: '22222222-2222-4222-8222-222222222222',
          title: '蒼の旋律',
          barcode: '4988002-526055',
          disambiguation: '初回生産限定盤',
          'artist-credit': [{ name: '藍井エイル' }],
          'label-info': [{ 'catalog-number': 'VVCL-2656' }],
          media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Track 1', length: 200000 }] }]
        })
      })
    });
    assert.equal(cjkRes.length, 1);
    assert.equal(cjkRes[0].artistJa, '藍井エイル');
    assert.equal(cjkRes[0].titleJa, '蒼の旋律');
    assert.equal(cjkRes[0].catNo, 'VVCL-2656');
    assert.equal(cjkRes[0].barcode, '4988002526055');
    assert.equal(cjkRes[0].trackSource, 'musicbrainz');
    assert.ok(cjkRes[0].coverUrl.includes('22222222-2222-4222-8222-222222222222'));

    const minMbRes = await trackResolver.lookupReleaseByMbid('22222222-2222-4222-8222-222222222223', {
      queue,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          id: '22222222-2222-4222-8222-222222222223',
          title: 'ASCII Album',
          'artist-credit': [{ name: 'ASCII Artist' }],
          'label-info': [{ 'catalog-number': '[none]' }, null],
          media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: '' }] }]
        })
      })
    });
    assert.equal(minMbRes[0].artist, 'ASCII Artist');
    assert.equal(minMbRes[0].artistJa, '');
    assert.equal(minMbRes[0].titleJa, '');
    assert.equal(minMbRes[0].catNo, '');
    assert.equal(minMbRes[0].trackSource, null);

    const emptyMbRes = await trackResolver.lookupReleaseByMbid('22222222-2222-4222-8222-222222222224', {
      queue,
      fetchImpl: async () => ({ ok: true, json: async () => ({ id: '22222222-2222-4222-8222-222222222224' }) })
    });
    assert.equal(emptyMbRes[0].artist, 'Unknown Artist');
    assert.equal(emptyMbRes[0].title, 'Untitled Release');
  });

  it('resolves iTunes collection IDs and delegates external reference kinds cleanly', async () => {
    const queue = trackResolver.createRateLimitedQueue(0);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId(null), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('abc'), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345', { fetchImpl: null }), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345', { fetchImpl: async () => ({ ok: false, status: 500 }) }), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345', { fetchImpl: async () => ({ ok: true, json: async () => ({ results: null }) }) }), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345', { fetchImpl: async () => ({ ok: true, json: async () => ({ results: [null, { wrapperType: 'artist' }] }) }) }), []);
    assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345', { fetchImpl: async () => { throw new Error('boom'); } }), []);

    const minIt = await trackResolver.lookupReleaseByItunesId('888', {
      country: '',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          results: [
            { wrapperType: 'collection', collectionId: 888, collectionName: 'Min Album', artworkUrl100: 'https://img/plain.jpg' },
            { wrapperType: 'track', discNumber: 1, trackNumber: 1, trackName: '' },
            { wrapperType: 'track', discNumber: 1, trackNumber: 2, trackName: 'Bonus' }
          ]
        })
      })
    });
    assert.equal(minIt[0].artist, 'Unknown Artist');
    assert.equal(minIt[0].artistJa, '');
    assert.equal(minIt[0].titleJa, '');
    assert.equal(minIt[0].coverUrl, 'https://img/plain.jpg');
    assert.equal(minIt[0].tracks.length, 1);

    const emptyItName = await trackResolver.lookupReleaseByItunesId('889', {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ results: [{ wrapperType: 'collection', collectionId: 889 }] })
      })
    });
    assert.deepEqual(emptyItName, []);

    const itRes = await trackResolver.lookupReleaseByItunesId('999888777', {
      country: 'jp',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          results: [
            { wrapperType: 'collection', collectionId: 999888777, collectionName: 'MAGICAL DESTROYER', artistName: '愛美', artworkUrl100: 'https://img/100x100bb.jpg' },
            { wrapperType: 'track', trackNumber: 1, trackName: 'MAGICAL DESTROYER', trackTimeMillis: 195000 }
          ]
        })
      })
    });
    assert.equal(itRes.length, 1);
    assert.equal(itRes[0].coverUrl, 'https://img/600x600bb.jpg');
    assert.equal(itRes[0].tracks.length, 1);
    assert.equal(itRes[0].trackSource, 'itunes');

    // lookupExternalReleaseReference across all kinds
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference(null), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'empty' }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'opaque-url' }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'unknown-kind' }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/abc' }, { fetchImpl: null }), []);

    const seenUrls = [];
    const fetchAll = async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.includes('open.spotify.com/oembed')) {
        if (s.includes('fail')) return { ok: false, status: 404 };
        if (s.includes('throw')) throw new Error('oembed fail');
        if (s.includes('empty')) return { ok: true, json: async () => ({}) };
        return { ok: true, json: async () => ({ title: 'SCOPE - EP' }) };
      }
      if (s.includes('musicbrainz.org/ws/2/release/33333333')) {
        return { ok: true, json: async () => ({ id: '33333333-3333-4333-8333-333333333333', title: 'MB Direct', 'artist-credit': [{ name: 'Act' }], media: [] }) };
      }
      if (s.includes('itunes.apple.com/lookup')) {
        return { ok: true, json: async () => ({ results: [{ wrapperType: 'collection', collectionId: 555, collectionName: 'IT Album', artistName: 'IT Act' }] }) };
      }
      if (s.includes('musicbrainz.org/ws/2/release/?query=')) {
        return { ok: true, json: async () => ({ releases: [{ id: '44444444-4444-4444-8444-444444444444', title: 'Matched Title', 'artist-credit': [{ name: 'Act' }], 'label-info': [{ 'catalog-number': 'VVCL-2656' }] }] }) };
      }
      if (s.includes('musicbrainz.org/ws/2/release/44444444')) {
        return { ok: true, json: async () => ({ id: '44444444-4444-4444-8444-444444444444', title: 'Matched Title', 'artist-credit': [{ name: 'Act' }], media: [] }) };
      }
      return { ok: false, status: 404 };
    };

    const mbRef = await trackResolver.lookupExternalReleaseReference({ kind: 'mbid', mbid: '33333333-3333-4333-8333-333333333333' }, { queue, fetchImpl: fetchAll });
    assert.equal(mbRef[0].title, 'MB Direct');

    const itRef = await trackResolver.lookupExternalReleaseReference({ kind: 'itunes', itunesId: '555' }, { queue, fetchImpl: fetchAll });
    assert.equal(itRef[0].title, 'IT Album');

    const spRef = await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/ok' }, { queue, fetchImpl: fetchAll });
    assert.equal(spRef[0].title, 'Matched Title');
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/fail' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/throw' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/empty' }, { queue, fetchImpl: fetchAll }), []);

    const bcRef = await trackResolver.lookupExternalReleaseReference({ kind: 'barcode', code: '4988002526055' }, { queue, fetchImpl: fetchAll });
    assert.equal(bcRef[0].title, 'Matched Title');

    const catRef = await trackResolver.lookupExternalReleaseReference({ kind: 'catno', code: 'VVCL-2656' }, { queue, fetchImpl: fetchAll });
    assert.equal(catRef[0].title, 'Matched Title');

    const txtRef = await trackResolver.lookupExternalReleaseReference({ kind: 'text', query: 'Aimer SCOPE' }, { queue, fetchImpl: fetchAll });
    assert.equal(txtRef[0].title, 'Matched Title');

    const spAuthorRef = await trackResolver.lookupExternalReleaseReference(
      { kind: 'spotify', url: 'https://open.spotify.com/album/authorOnly' },
      {
        queue,
        fetchImpl: async (u) => {
          if (String(u).includes('open.spotify.com/oembed')) {
            return { ok: true, json: async () => ({ title: 'SCOPE', author_name: 'Aimer' }) };
          }
          return fetchAll(u);
        }
      }
    );
    assert.equal(spAuthorRef[0].title, 'Matched Title');
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'mbid' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'itunes' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'barcode' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'catno' }, { queue, fetchImpl: fetchAll }), []);
    assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'text' }, { queue, fetchImpl: fetchAll }), []);

    // Extra branch coverage: missing retry-after header, Pseudo barcode dedup, JP Promotion scoring, sparse media, omitted opts & parseTracklistText
    let promoAttempt = 0;
    const dedupRes = await trackResolver.lookupReleaseCandidates('4988002526055', {
      queue,
      respectRetryAfter: true,
      retryDelayMs: 0,
      sleepFn: async () => {},
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes('/ws/2/release/?query=') && promoAttempt === 0) {
          promoAttempt++;
          return { ok: false, status: 503 };
        }
        if (s.includes('/ws/2/release/?query=')) {
          return {
            ok: true,
            json: async () => ({
              releases: [
                { id: 'aaaa0000-0000-4000-8000-000000000001', title: 'OffUS', status: 'Official', country: 'US', barcode: '4988002526055', 'artist-credit': [{ name: 'A' }] },
                { id: 'aaaa0000-0000-4000-8000-000000000002', title: 'PseudoDup', status: 'Pseudo-Release', country: 'JP', barcode: '4988002526055', 'artist-credit': [{ name: 'A' }] },
                { id: 'aaaa0000-0000-4000-8000-000000000003', title: 'PromoJP', status: 'Promotion', country: 'JP', barcode: '4988002526056', 'artist-credit': [{ name: 'A' }] }
              ]
            })
          };
        }
        return {
          ok: true,
          json: async () => ({
            id: s.split('/release/')[1].split('?')[0],
            title: 'Detailed',
            media: [null, { format: '' }, { format: 'CD', tracks: [{ position: 1, title: 'T1' }] }]
          })
        };
      }
    });
    assert.equal(dedupRes.some((r) => r.mbid === 'aaaa0000-0000-4000-8000-000000000002'), false);
    assert.equal(dedupRes.length, 2);

    const origGlobalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    try {
      assert.deepEqual(await trackResolver.lookupReleaseByMbid('11111111-1111-4111-8111-111111111111'), []);
      assert.deepEqual(await trackResolver.lookupReleaseByItunesId('12345'), []);
      assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'itunes', itunesId: '555', country: 'us' }), []);
      assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'spotify', url: 'https://open.spotify.com/album/ok' }), []);
      assert.deepEqual(await trackResolver.lookupExternalReleaseReference({ kind: 'catno', code: 'VVCL-2656' }), []);
    } finally {
      globalThis.fetch = origGlobalFetch;
    }

    const parsedLong = trackResolver.parseTracklistText('Disc 2\n1. Long Jam 1:02:03\nCD:\n2. Song [Live Version]\n3. Song（Acoustic）');
    assert.equal(parsedLong.length, 3);
    assert.equal(parsedLong[0].disc, 2);
    assert.equal(parsedLong[0].durationMs, 3723000);
    const cmpVar = trackResolver.compareTrackLists(
      [{ title: '' }, { title: 'Song [Live Version]' }, { title: 'Track', titleJa: '青 空' }],
      [{ title: 'Song（Acoustic）' }, { title: 'Song [Live Version]' }, { title: 'Other', titleJa: '青空' }]
    );
    assert.equal(cmpVar.exactCount, 2);
    assert.equal(cmpVar.variantCount, 0);
    const cmpOnlyVar = trackResolver.compareTrackLists(
      [{ title: 'Song [Live Version]' }],
      [{ title: 'Song (Instrumental)' }]
    );
    assert.equal(cmpOnlyVar.variantCount, 1);
  });
});
