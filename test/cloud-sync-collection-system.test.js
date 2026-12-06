'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const {
  ROOT_DIR, SAMPLE_CATALOG_PATH, listenServer, closeServer,
  startFullSystem, bootSystemClient, makeDeviceIdb
} = require('./helpers/system-harness.js');

describe('Full-stack cloud sync system tests — Collection, LWW, Owned Sheets & Scanner Isolation', () => {
  it('isolates Hunt track_cache & manual_tracks from SQLite user_state while syncing Owned Collection tracks incrementally via /api/collection/batch', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const aliceHash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const backing = { stores: new Map() };
    const sampleUrl = 'https://raw.githubusercontent.com/alice/cd-metadata/main/sample.json';
    const client = await bootSystemClient(sys, {
      hash: aliceHash,
      search: '?catalog=' + encodeURIComponent(sampleUrl),
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      coverMocks: async (url) => {
        if (url.includes('musicbrainz.org/ws/2/release/?query=catno%3AKSCL-737')) {
          return new Response(
            JSON.stringify({ releases: [{ id: '55555555-5555-4555-8555-555555555555', title: 'Sol-fa', status: 'Official', 'label-info': [{ 'catalog-number': 'KSCL-737' }] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('musicbrainz.org/ws/2/release/55555555-5555-4555-8555-555555555555')) {
          return new Response(
            JSON.stringify({
              id: '55555555-5555-4555-8555-555555555555',
              title: 'Sol-fa',
              'label-info': [{ 'catalog-number': 'KSCL-737' }],
              media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Hunt Only MB Track', length: 200000 }] }]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    await client.settle(80);
    const putBaseline = client.requestLog.filter((r) => r.method === 'PUT' && r.url.endsWith('/api/state')).length;
    const writesBaseline = sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count;
    const userStateBefore = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    const stateJsonBefore = userStateBefore[0] ? userStateBefore[0].state_json : null;

    // Fetch MusicBrainz tracks & save manual track override in Hunt mode -> strictly local IndexedDB, ZERO PUT /api/state
    await client.clickElement('openCrateFlipBtn');
    await client.clickElement('lbTracksToggleBtn');
    await client.settle(80);
    assert.ok(client.elements.get('lbTracksList').innerHTML.includes('Hunt Only MB Track'));

    await client.clickElement('lbEditTracksBtn');
    client.setInput('lbTrackEditorInput', '01. Strictly Local Hunt Override (3:21)');
    await client.clickElement('saveManualTracksBtn');
    await client.settle(80);

    assert.equal(client.requestLog.filter((r) => r.method === 'PUT' && r.url.endsWith('/api/state')).length, putBaseline);
    assert.equal(sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count, writesBaseline);
    const userStateAfterHuntTracks = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(userStateAfterHuntTracks[0] ? userStateAfterHuntTracks[0].state_json : null, stateJsonBefore);
    assert.equal(backing.stores.get('manual_tracks').rows.size, 1);

    // Switch to Collection mode and add an owned release with tracks -> syncs via POST /api/collection/batch into SQLite owned_releases without touching user_state
    await client.clickElement('modeCollectionBtn');
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Collection Artist');
    client.setInput('rfTitle', 'Collection Album');
    client.setInput('rfCatNo', 'COL-9001');
    client.setInput('rfCategory', 'Rock');
    client.setInput('rfTracksInput', '01. Synced Collection Track (4:05)');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);

    assert.equal(client.requestLog.filter((r) => r.method === 'PUT' && r.url.endsWith('/api/state')).length, putBaseline);
    assert.equal(client.requestLog.filter((r) => r.method === 'POST' && r.url.endsWith('/api/collection/batch')).length, 1);
    const userStateAfterCol = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(userStateAfterCol[0] ? userStateAfterCol[0].state_json : null, stateJsonBefore);

    const ownedRows = sys.db.queryRaw("SELECT release_id, data_json, sync_seq FROM owned_releases WHERE github_id = '1001'");
    assert.equal(ownedRows.length, 1);
    assert.equal(JSON.parse(ownedRows[0].data_json).tracks[0].title, 'Synced Collection Track');
  });

  it('converges two offline devices across delayed offline scans (older clientUpdatedAt), LWW conflicts, and tombstones via SQLite sync_seq', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const hashB = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const backingA = { stores: new Map() };
    const backingB = { stores: new Map() };
    const offlineRefA = { offline: false };
    const offlineRefB = { offline: false };

    // 1) Device A adds Release 1 and syncs (sync_seq = 1)
    const devA = await bootSystemClient(sys, {
      hash: hashA,
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backingA),
      offlineRef: offlineRefA
    });
    await devA.clickElement('addReleaseBtn');
    devA.setInput('rfArtist', 'Shared Artist');
    devA.setInput('rfTitle', 'Original Release 1');
    devA.setInput('rfCatNo', 'DEV-0001');
    devA.setInput('rfCategory', 'OST');
    await devA.clickElement('saveReleaseFormBtn');
    await devA.settle(120);

    // 2) Device B comes online in Collection mode and pulls Release 1 (lastSyncSeq = 1)
    const devB = await bootSystemClient(sys, {
      hash: hashB,
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backingB),
      offlineRef: offlineRefB
    });
    await devB.settle(100);
    assert.equal(devB.elements.get('progressBadge').textContent, '1 release · 0 tracks');

    // 3) Both devices go offline
    offlineRefA.offline = true;
    offlineRefB.offline = true;

    // Seed Device B offline mutations:
    // - Delayed scan (Release 2) with an OLDER clientUpdatedAt=1000
    // - Stale edit to Release 1 with an OLDER clientUpdatedAt=1200
    const dbModLocal = require('../js/db.js');
    const clientDbA = dbModLocal.createDbClient({ indexedDBImpl: makeDeviceIdb(backingA) });
    const clientDbB = dbModLocal.createDbClient({ indexedDBImpl: makeDeviceIdb(backingB) });
    const syncModLocal = require('../js/sync.js');

    const r1FromB = await clientDbB.getOwnedRelease('own-dev-0001');
    await clientDbB.putOwnedRelease({
      id: 'own-dev-0002',
      artist: 'Device B Offline Artist',
      title: 'Delayed Offline Scan Release 2',
      category: 'Rock',
      catNo: 'OFF-0002',
      createdAt: 1000,
      clientUpdatedAt: 1000,
      syncSeq: null,
      deletedAt: null,
      dirty: 1
    });
    await clientDbB.putOwnedRelease(
      Object.assign({}, r1FromB, {
        title: 'Stale Device B Title (Lost LWW)',
        clientUpdatedAt: 1200,
        dirty: 1
      })
    );

    // Device A offline mutations with NEWER clientUpdatedAt values:
    const r1FromA = await clientDbA.getOwnedRelease('own-dev-0001');
    await clientDbA.putOwnedRelease(
      Object.assign({}, r1FromA, {
        title: 'Winner Device A Title (Newer)',
        clientUpdatedAt: Date.now() + 10000,
        dirty: 1
      })
    );
    await clientDbA.putOwnedRelease({
      id: 'own-dev-0003',
      artist: 'Device A Temp',
      title: 'Release 3 To Soft-Delete',
      category: 'OST',
      catNo: 'TMP-0003',
      createdAt: Date.now() + 11000,
      clientUpdatedAt: Date.now() + 11000,
      syncSeq: null,
      deletedAt: null,
      dirty: 1
    });

    // 4) Device A reconnects first and syncs -> SQLite has R1 (Winner) & R3
    offlineRefA.offline = false;
    const tokA = devA.localStorage.getItem('cd_hunt_sync_token_v1');
    const syncResA1 = await syncModLocal.syncOwnedCollection(clientDbA, sys.workerBaseUrl, tokA, async (u, init) => {
      const headers = Object.assign({}, init && init.headers ? init.headers : {}, { Origin: 'https://dopingus-build.github.io' });
      return fetch(u, Object.assign({}, init, { headers }));
    });
    assert.equal(syncResA1.ok, true);
    assert.equal(syncResA1.pushedCount, 2);

    // 5) Device B reconnects -> pushes delayed R2 (t=1000 accepted with syncSeq=4!), LWW resolves R1 to Winner, and pulls R3
    offlineRefB.offline = false;
    const tokB = devB.localStorage.getItem('cd_hunt_sync_token_v1');
    const syncResB1 = await syncModLocal.syncOwnedCollection(clientDbB, sys.workerBaseUrl, tokB, async (u, init) => {
      const headers = Object.assign({}, init && init.headers ? init.headers : {}, { Origin: 'https://dopingus-build.github.io' });
      return fetch(u, Object.assign({}, init, { headers }));
    });
    assert.equal(syncResB1.ok, true);
    assert.equal(syncResB1.pushedCount, 1); // Delayed R2 (already saw R1 newer during pull, so R2 was pushed and got syncSeq=4!)
    assert.equal((await clientDbB.getOwnedRelease('own-dev-0001')).title, 'Winner Device A Title (Newer)');

    // 6) Device A soft-deletes R3 and syncs -> pulls Device B's delayed R2 (despite t=1000 < Device A's clock!) and removes R3 on Device B
    const r3OnA = await clientDbA.getOwnedRelease('own-dev-0003');
    const delTs = Date.now() + 20000;
    await clientDbA.putOwnedRelease(
      Object.assign({}, r3OnA, {
        deletedAt: delTs,
        clientUpdatedAt: delTs,
        dirty: 1
      })
    );
    const syncResA2 = await syncModLocal.syncOwnedCollection(clientDbA, sys.workerBaseUrl, tokA, async (u, init) => {
      const headers = Object.assign({}, init && init.headers ? init.headers : {}, { Origin: 'https://dopingus-build.github.io' });
      return fetch(u, Object.assign({}, init, { headers }));
    });
    assert.equal(syncResA2.ok, true);

    const syncResB2 = await syncModLocal.syncOwnedCollection(clientDbB, sys.workerBaseUrl, tokB, async (u, init) => {
      const headers = Object.assign({}, init && init.headers ? init.headers : {}, { Origin: 'https://dopingus-build.github.io' });
      return fetch(u, Object.assign({}, init, { headers }));
    });
    assert.equal(syncResB2.ok, true);

    // Both devices now have zero dirty items and identical active releases { own-dev-0001, own-dev-0002 }
    assert.equal((await clientDbA.getDirtyOwnedReleases()).length, 0);
    assert.equal((await clientDbB.getDirtyOwnedReleases()).length, 0);

    const activeA = (await clientDbA.getAllOwnedReleases()).map((r) => `${r.id}:${r.title}`).sort();
    const activeB = (await clientDbB.getAllOwnedReleases()).map((r) => `${r.id}:${r.title}`).sort();
    assert.deepEqual(activeA, [
      'own-dev-0001:Winner Device A Title (Newer)',
      'own-dev-0002:Delayed Offline Scan Release 2'
    ]);
    assert.deepEqual(activeB, activeA);
  });

  it('syncs Owned custom covers across devices via visibilitychange keepalive while stripping covers from /api/share?include=collection', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const hashB = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const backingA = { stores: new Map() };
    const backingB = { stores: new Map() };
    const devA = await bootSystemClient(sys, {
      hash: hashA,
      search: '?mode=collection',
      syncDebounceMs: 4000,
      indexedDBImpl: makeDeviceIdb(backingA)
    });

    await devA.clickElement('addReleaseBtn');
    devA.setInput('rfArtist', 'Cover Sync Artist');
    devA.setInput('rfTitle', 'Custom Jacket Release');
    devA.setInput('rfCatNo', 'COV-1001');
    devA.setInput('rfCategory', 'Game');
    await devA.clickElement('saveReleaseFormBtn');

    await devA.clickElement('openCrateFlipBtn');
    await devA.clickElement('lbToggleCustomBtn');
    devA.setInput('customCoverInput', 'https://custom.example/owned-jacket.jpg');
    devA.setInput('customCoverLabel', 'Custom Owned Obi');
    await devA.clickElement('saveCustomCoverBtn');
    await devA.clickElement('closeLightboxBtn');

    // Immediate visibilitychange('hidden') must flush via keepalive: true before 4s debounce
    await devA.triggerVisibilityChange('hidden');
    await devA.settle(80);

    const batchLogs = devA.requestLog.filter((r) => r.method === 'POST' && r.url.endsWith('/api/collection/batch'));
    assert.equal(batchLogs.length, 1);
    assert.equal(batchLogs[0].keepalive, true);
    assert.equal(batchLogs[0].status, 200);

    const sqlRows = sys.db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001' AND release_id = 'own-cov-1001'");
    assert.equal(sqlRows.length, 1);
    const parsedSql = JSON.parse(sqlRows[0].data_json);
    assert.equal(parsedSql.customCovers.variants[0].url, 'https://custom.example/owned-jacket.jpg');
    assert.equal(parsedSql.selectedVariant.url, 'https://custom.example/owned-jacket.jpg');

    // Agent Link copies &include=collection URL; /api/share strips customCovers & selectedVariant
    await devA.clickElement('copyAgentLinkBtn');
    const shareMdUrl = devA.copiedTexts.find((u) => u.includes('/api/share/'));
    assert.ok(shareMdUrl && shareMdUrl.endsWith('?format=markdown&include=collection'));

    const shareMdRes = await fetch(shareMdUrl, { headers: { Origin: 'https://agent.example' } });
    assert.equal(shareMdRes.status, 200);
    const shareMdText = await shareMdRes.text();
    assert.ok(shareMdText.includes('COV-1001'));
    assert.equal(shareMdText.includes('owned-jacket.jpg'), false);

    const shareJsonUrl = shareMdUrl.replace('?format=markdown&include=collection', '?include=collection');
    const shareJson = await (await fetch(shareJsonUrl, { headers: { Origin: 'https://agent.example' } })).json();
    assert.equal(shareJson.collection.count, 1);
    assert.equal(shareJson.collection.items[0].catNo, 'COV-1001');
    assert.equal(shareJson.collection.items[0].customCovers, undefined);
    assert.equal(shareJson.collection.items[0].selectedVariant, undefined);

    // Device B comes online and receives the custom cover cleanly
    const devB = await bootSystemClient(sys, {
      hash: hashB,
      search: '?mode=collection',
      syncDebounceMs: 20,
      indexedDBImpl: makeDeviceIdb(backingB)
    });
    await devB.settle(100);

    const dbModLocal = require('../js/db.js');
    const clientDbB = dbModLocal.createDbClient({ indexedDBImpl: makeDeviceIdb(backingB) });
    const devBCopy = await clientDbB.getOwnedRelease('own-cov-1001');
    assert.equal(devBCopy.customCovers.variants[0].url, 'https://custom.example/owned-jacket.jpg');
    assert.equal(devBCopy.selectedVariant.url, 'https://custom.example/owned-jacket.jpg');
  });

  it('preserves dirty Owned releases across 429 rate limits, 503 PAUSE_SYNC, and offline drops, then converges cleanly on recovery', async (t) => {
    const sys = await startFullSystem({ USER_HOURLY_WRITE_LIMIT: '1' });
    t.after(() => sys.close());

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const backing = { stores: new Map() };
    const offlineRef = { offline: false };
    const dbModLocal = require('../js/db.js');
    const clientDb = dbModLocal.createDbClient({ indexedDBImpl: makeDeviceIdb(backing) });

    let client = await bootSystemClient(sys, {
      hash: hashA,
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      offlineRef
    });

    // 1) Release 1 succeeds (consumes USER_HOURLY_WRITE_LIMIT = 1)
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Recovery Artist');
    client.setInput('rfTitle', 'Release 1');
    client.setInput('rfCatNo', 'REC-001');
    client.setInput('rfCategory', 'Rock');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 1);

    // 2) Release 2 hits 429 hourly cap -> stays dirty: 1 locally without loss
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Recovery Artist');
    client.setInput('rfTitle', 'Release 2');
    client.setInput('rfCatNo', 'REC-002');
    client.setInput('rfCategory', 'Rock');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);
    assert.ok(client.elements.get('syncStatusPill').textContent.includes('Rate limited — saved locally'));
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 1);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 1);

    // Raise cap & reboot/reload client -> flushes REC-002 cleanly
    sys.workerEnv.USER_HOURLY_WRITE_LIMIT = '20';
    client = await bootSystemClient(sys, {
      initialStorage: client.localStorage.snapshot(),
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      offlineRef
    });
    await client.settle(120);
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 2);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 0);

    // 3) PAUSE_SYNC -> 503 preserves REC-003 dirty locally -> unpause & reload converges
    sys.workerEnv.PAUSE_SYNC = 'true';
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Recovery Artist');
    client.setInput('rfTitle', 'Release 3');
    client.setInput('rfCatNo', 'REC-003');
    client.setInput('rfCategory', 'Rock');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);
    assert.ok(client.elements.get('syncStatusPill').textContent.includes('Paused until 00:00 UTC'));
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 2);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 1);

    sys.workerEnv.PAUSE_SYNC = 'false';
    client = await bootSystemClient(sys, {
      initialStorage: client.localStorage.snapshot(),
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      offlineRef
    });
    await client.settle(120);
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 3);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 0);

    // 4) Network drops offline -> preserves REC-004 dirty locally -> reconnect & reload converges
    offlineRef.offline = true;
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Recovery Artist');
    client.setInput('rfTitle', 'Release 4');
    client.setInput('rfCatNo', 'REC-004');
    client.setInput('rfCategory', 'Rock');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);
    assert.ok(client.elements.get('syncStatusPill').textContent.includes('Offline — saved locally'));
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 3);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 1);

    offlineRef.offline = false;
    client = await bootSystemClient(sys, {
      initialStorage: client.localStorage.snapshot(),
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      offlineRef
    });
    await client.settle(120);
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 4);
    assert.equal((await clientDb.getDirtyOwnedReleases()).length, 0);
  });

  it('executes full-stack Owned Google Sheet two-way sync (#pushOwnedSheetBtn -> SQLite -> Sheets API #gid= -> #importOwnedSheetBtn on Device B)', async (t) => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    );
    const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
    const saBotEmail = 'owned-sheet-sync@sys.iam.gserviceaccount.com';

    const clearCalls = [];
    let storedSheetRows = [];
    const googleMockServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.owned-sys-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/ownedSysSheet') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'My Owned CDs' } }] }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname.endsWith(':clear')) {
        clearCalls.push(decodeURIComponent(reqUrl.pathname));
        storedSheetRows = [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (req.method === 'PUT' && reqUrl.pathname.includes('/v4/spreadsheets/ownedSysSheet/values/')) {
        const body = JSON.parse(bodyStr);
        storedSheetRows = body.values || [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ updatedRows: Math.max(0, storedSheetRows.length - 1) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const googleMockUrl = await listenServer(googleMockServer);
    t.after(() => closeServer(googleMockServer));

    const sys = await startFullSystem({
      GOOGLE_OAUTH_TOKEN_URL: `${googleMockUrl}/oauth/token`,
      GOOGLE_SHEETS_API_BASE_URL: googleMockUrl,
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: saBotEmail,
        private_key: pem,
        token_uri: `${googleMockUrl}/oauth/token`
      })
    });
    t.after(() => sys.close());

    const aliceHash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const backingA = { stores: new Map() };
    const devA = await bootSystemClient(sys, {
      hash: aliceHash,
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backingA)
    });

    // Add 2 owned releases with full metadata on Device A
    await devA.clickElement('addReleaseBtn');
    devA.setInput('rfArtist', 'yama');
    devA.setInput('rfArtistJa', 'ヤマ');
    devA.setInput('rfTitle', 'slash');
    devA.setInput('rfCategory', 'Anime');
    devA.setInput('rfCatNo', 'SRCL-12539');
    devA.setInput('rfBarcode', '4547366611397');
    devA.setInput('rfPurchasePrice', '¥1,200');
    devA.setInput('rfPurchaseShop', 'Book Off, Shibuya');
    devA.setInput('rfPurchaseDate', '2026-11-28');
    devA.setInput('rfNotes', 'First press with obi');
    devA.setInput('rfTracksInput', '1. slash (3:30)');
    await devA.clickElement('saveReleaseFormBtn');

    await devA.clickElement('addReleaseBtn');
    devA.setInput('rfArtist', 'Capcom');
    devA.setInput('rfTitle', 'Breath of Fire III OST');
    devA.setInput('rfCategory', 'Game');
    devA.setInput('rfCatNo', 'CPCA-1004');
    devA.setInput('rfPurchasePrice', '¥3,000');
    devA.setInput('rfPurchaseShop', 'Mandarake');
    devA.setInput('rfNotes', 'Mint');
    await devA.clickElement('saveReleaseFormBtn');

    const ownedSheetUrl = 'https://docs.google.com/spreadsheets/d/ownedSysSheet/edit#gid=77';
    await devA.clickElement('collectionBackupBtn');
    await devA.settle(80);
    assert.equal(devA.elements.get('ownedSheetBotBanner').classList.contains('hidden'), false);
    assert.ok(devA.elements.get('ownedSheetBotBanner').textContent.includes(saBotEmail));

    devA.setInput('ownedSheetUrlInput', ownedSheetUrl);
    await devA.clickElement('pushOwnedSheetBtn');
    await devA.settle(120);

    assert.ok(devA.elements.get('toast').textContent.includes('Synced 2 owned row(s) to Google Sheet'));
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 2);
    assert.equal(clearCalls.length, 1);
    assert.ok(clearCalls[0].includes("'My Owned CDs'!A1:K5000"));
    assert.equal(storedSheetRows.length, 3);
    assert.equal(storedSheetRows[0].length, 11);

    function csvCell(v) {
      const s = String(v == null ? '' : v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    const serializedCsv = storedSheetRows.map((row) => row.map(csvCell).join(',')).join('\n');

    // Device B (signed-out, clean IndexedDB) imports the exact CSV written to the mock Google Sheet
    const backingB = { stores: new Map() };
    const dbModLocal = require('../js/db.js');
    const devBDb = dbModLocal.createDbClient({ indexedDBImpl: makeDeviceIdb(backingB) });
    const devB = await bootSystemClient(sys, {
      search: '?mode=collection',
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backingB),
      coverMocks: async (url) => {
        if (url === 'https://docs.google.com/spreadsheets/d/ownedSysSheet/export?format=csv&gid=77') {
          return new Response(serializedCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    await devB.clickElement('collectionBackupBtn');
    devB.setInput('ownedSheetUrlInput', ownedSheetUrl);
    await devB.clickElement('importOwnedSheetBtn');
    await devB.settle(80);
    assert.ok(devB.elements.get('toast').textContent.includes('Imported Owned Sheet: +2 added, 0 merged'));

    const devBItems = await devBDb.getAllOwnedReleases();
    assert.equal(devBItems.length, 2);
    const yamaB = devBItems.find((x) => x.catNo === 'SRCL-12539');
    assert.ok(yamaB);
    assert.equal(yamaB.artist, 'yama');
    assert.equal(yamaB.artistJa, 'ヤマ');
    assert.equal(yamaB.barcode, '4547366611397');
    assert.equal(yamaB.purchasePrice, '¥1,200');
    assert.equal(yamaB.purchaseShop, 'Book Off, Shibuya');
    assert.equal(yamaB.purchaseDate, '2026-11-28');
    assert.equal(yamaB.notes, 'First press with obi');

    // Re-importing same Sheet CSV is idempotent (0 added, 2 merged)
    await devB.clickElement('collectionBackupBtn');
    devB.setInput('ownedSheetUrlInput', ownedSheetUrl);
    await devB.clickElement('importOwnedSheetBtn');
    await devB.settle(80);
    assert.ok(devB.elements.get('toast').textContent.includes('Imported Owned Sheet: +0 added, 2 merged'));
  });

  it('isolates signed-in Phase 3a Scanner runtime, download, scan, and Wipe from cloud sync (/api/state & /api/collection) while syncing explicit Add-to-Collection saves', async (t) => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    const manifest = buildScannerManifest(wasmBytes);
    const scannerWorkerMod = require('../js/scanner-worker.js');

    const sys = await startFullSystem();
    t.after(() => sys.close());

    const aliceHash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const cacheBuckets = new Map();
    const cachesImpl = {
      async has(name) { return cacheBuckets.has(name); },
      async open(name) {
        if (!cacheBuckets.has(name)) cacheBuckets.set(name, new Map());
        const map = cacheBuckets.get(name);
        return {
          async put(k, res) {
            const key = typeof k === 'string' ? k : k.url;
            map.set(key, Buffer.from(await res.arrayBuffer()));
          },
          async match(k) {
            const key = typeof k === 'string' ? k : k.url;
            const buf = map.get(key);
            if (!buf) return undefined;
            return {
              ok: true,
              status: 200,
              async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
              async json() { return JSON.parse(buf.toString('utf8')); }
            };
          },
          async delete(k) { return map.delete(typeof k === 'string' ? k : k.url); }
        };
      },
      async delete(name) { return cacheBuckets.delete(name); }
    };

    class FakeScannerWorker {
      constructor() {
        this._core = scannerWorkerMod.createScannerWorkerCore();
        this.onmessage = null;
      }
      postMessage(msg) {
        Promise.resolve(this._core.handleMessage(msg)).then((reply) => {
          if (reply && typeof this.onmessage === 'function') this.onmessage({ data: reply });
        });
      }
      terminate() {}
    }

    const backing = { stores: new Map() };
    const sampleUrl = 'https://raw.githubusercontent.com/alice/cd-metadata/main/sample.json';
    const client = await bootSystemClient(sys, {
      hash: aliceHash,
      search: '?catalog=' + encodeURIComponent(sampleUrl),
      syncDebounceMs: 10,
      indexedDBImpl: makeDeviceIdb(backing),
      cachesImpl,
      workerCtor: FakeScannerWorker,
      extraNavigator: {
        mediaDevices: {
          async getUserMedia() {
            const tr = { getCapabilities() { return {}; }, stop() {} };
            return { getTracks: () => [tr], getVideoTracks: () => [tr] };
          }
        }
      },
      coverMocks: async (url) => {
        if (url.endsWith('scanner-assets/v1/manifest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('scanner-assets/v1/engine-shell.wasm')) {
          return new Response(wasmBytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
        }
        return new Response(JSON.stringify({ releases: [], images: [], results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    });

    // Seed 1 Owned release via UI & wait for initial cloud sync to settle completely
    await client.clickElement('modeCollectionBtn');
    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Iso Test Artist');
    client.setInput('rfTitle', 'Existing Owned');
    client.setInput('rfCategory', 'OST');
    client.setInput('rfCatNo', 'SC-OWN-1');
    client.setInput('rfBarcode', '4547366000111');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(140);
    assert.equal(sys.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 1);

    const workerReqCountBefore = client.requestLog.filter((r) => r.url.startsWith(sys.workerBaseUrl)).length;
    const dailyWritesBefore = sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count;

    // 1) Open Scanner (Gate) -> 0 WASM downloads, 0 Cache Storage
    await client.clickElement('openScannerBtn');
    assert.equal(client.elements.get('scannerGatePanel').classList.contains('hidden'), false);
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), false);

    // 2) Confirm download -> verifies WASM into Cache Storage & enters live viewfinder
    await client.clickElement('scannerConfirmDownloadBtn');
    await client.settle(60);
    assert.equal(client.elements.get('scannerViewfinderPanel').classList.contains('hidden'), false);
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), true);

    // 3) Manual Hunt match (KSCL-737) -> Open in Hunt switches back to Hunt & opens Crate Flip
    client.setInput('scannerManualInput', 'KSCL-737');
    await client.clickElement('scannerManualSubmitBtn');
    assert.ok(client.elements.get('scannerManualResult').innerHTML.includes('On Hunt List'));
    const jumpTarget = {
      closest: () => jumpTarget,
      getAttribute: (a) => (a === 'data-scanner-jump' ? 'hunt' : (a === 'data-target-id' ? 'sample-01' : null))
    };
    client.elements.get('scannerManualResult').dispatchEvent({ type: 'click', target: jumpTarget });
    await client.settle(60);
    assert.equal(client.elements.get('scannerModal').classList.contains('open'), false);
    assert.equal(client.elements.get('lightboxModal').classList.contains('open'), true);
    assert.ok(client.elements.get('lbCatalogText').textContent.includes('KSCL-737'));
    await client.clickElement('closeLightboxBtn');

    // 4) Wipe Scanner Engine & Cache while signed in (2-step arming + confirmation)
    await client.clickElement('openScannerBtn');
    await client.clickElement('scannerViewManagerBtn');
    await client.clickElement('scannerWipeBtn');
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), true);
    await client.clickElement('scannerWipeBtn');
    assert.equal(await cachesImpl.has('disk-crate-scanner-assets-v1'), false);

    // Assert ZERO Worker HTTP calls or SQLite writes during entire Scanner lifecycle & zero scanner state in SQLite
    assert.equal(
      client.requestLog.filter((r) => r.url.startsWith(sys.workerBaseUrl)).length,
      workerReqCountBefore,
      'Scanner open/download/lookup/wipe must send 0 requests to cloud Worker'
    );
    assert.equal(sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count, dailyWritesBefore);
    const allSqlState = JSON.stringify(sys.db.queryRaw('SELECT state_json FROM user_state')) +
      JSON.stringify(sys.db.queryRaw('SELECT data_json FROM owned_releases'));
    assert.equal(allSqlState.toLowerCase().includes('scanner'), false);

    // 5) Reopen Scanner from gate, scan unknown barcode -> + Add to Collection saves & syncs to SQLite
    await client.clickElement('closeScannerModalBtn');
    await client.clickElement('openScannerBtn');
    client.setInput('scannerManualInput', '4547366999999');
    await client.clickElement('scannerManualSubmitBtn');
    const addTarget = {
      closest: () => addTarget,
      getAttribute: (a) => (a === 'data-scanner-add' ? '4547366999999' : null)
    };
    client.elements.get('scannerManualResult').dispatchEvent({ type: 'click', target: addTarget });
    await client.settle(60);
    assert.equal(client.elements.get('releaseFormModal').classList.contains('open'), true);
    assert.equal(client.elements.get('rfBarcode').value, '4547366999999');

    client.setInput('rfArtist', 'Scanned New Artist');
    client.setInput('rfTitle', 'Scanned New Release');
    client.setInput('rfCatNo', 'SCN-ADD-99');
    client.setInput('rfCategory', 'Rock');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(140);

    const ownedSqlRows = sys.db.queryRaw("SELECT release_id, data_json FROM owned_releases WHERE github_id = '1001'");
    assert.equal(ownedSqlRows.length, 2);
    assert.equal(ownedSqlRows.some((r) => r.data_json.includes('4547366999999')), true);
  });

  it('syncs soft-delete tombstone to SQLite, resurrects to deleted_at NULL via Undo toast, and auto-flushes offline Collection edits on reconnect', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const aliceHash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const backing = { stores: new Map() };
    const offlineRef = { offline: false };
    const client = await bootSystemClient(sys, {
      hash: aliceHash,
      search: '?mode=collection',
      syncDebounceMs: 15,
      indexedDBImpl: makeDeviceIdb(backing),
      offlineRef
    });

    await client.clickElement('addReleaseBtn');
    client.setInput('rfArtist', 'Undo Sync Artist');
    client.setInput('rfTitle', 'Undo Sync Album');
    client.setInput('rfCatNo', 'UNDO-SYNC-1');
    client.setInput('rfCategory', 'OST');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);

    const rowsAfterAdd = sys.db.queryRaw(
      "SELECT release_id, data_json, deleted_at, sync_seq FROM owned_releases WHERE github_id = '1001'"
    );
    assert.equal(rowsAfterAdd.length, 1);
    assert.equal(rowsAfterAdd[0].deleted_at, null);
    const seqAfterAdd = Number(rowsAfterAdd[0].sync_seq);

    await client.clickElement('openCrateFlipBtn');
    await client.clickElement('lbDeleteReleaseBtn');
    await client.settle(120);

    assert.equal(client.elements.get('progressBadge').textContent, '0 releases · 0 tracks');
    assert.equal(client.elements.get('toastActionBtn').classList.contains('hidden'), false);
    assert.equal(client.elements.get('toastActionBtn').textContent, 'Undo');

    const rowsAfterDelete = sys.db.queryRaw(
      "SELECT release_id, data_json, deleted_at, sync_seq FROM owned_releases WHERE github_id = '1001'"
    );
    assert.equal(rowsAfterDelete.length, 1);
    assert.notEqual(rowsAfterDelete[0].deleted_at, null);
    const seqAfterDelete = Number(rowsAfterDelete[0].sync_seq);
    assert.ok(seqAfterDelete > seqAfterAdd, `Expected sync_seq (${seqAfterDelete}) > ${seqAfterAdd}`);

    await client.clickElement('toastActionBtn');
    await client.settle(120);

    assert.equal(client.elements.get('progressBadge').textContent, '1 release · 0 tracks');
    assert.ok(client.elements.get('toastMessage').textContent.includes('Restored'));
    const rowsAfterUndo = sys.db.queryRaw(
      "SELECT release_id, data_json, deleted_at, sync_seq FROM owned_releases WHERE github_id = '1001'"
    );
    assert.equal(rowsAfterUndo.length, 1);
    assert.equal(rowsAfterUndo[0].deleted_at, null);
    assert.ok(Number(rowsAfterUndo[0].sync_seq) > seqAfterDelete);
    assert.equal(JSON.parse(rowsAfterUndo[0].data_json).catNo, 'UNDO-SYNC-1');

    await client.setOnlineState(false);
    assert.equal(client.elements.get('offlineBadge').classList.contains('hidden'), false);

    await client.clickElement('openCrateFlipBtn');
    await client.clickElement('lbEditReleaseBtn');
    client.setInput('rfNotes', 'Edited offline in Osaka');
    await client.clickElement('saveReleaseFormBtn');
    await client.settle(120);

    assert.ok(client.elements.get('syncStatusPill').textContent.includes('Offline — saved locally'));
    const rowsWhileOffline = sys.db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001'");
    assert.equal(rowsWhileOffline[0].data_json.includes('Edited offline in Osaka'), false);

    await client.setOnlineState(true);
    await client.settle(140);
    assert.equal(client.elements.get('offlineBadge').classList.contains('hidden'), true);
    assert.ok(client.elements.get('syncStatusPill').textContent.includes('Synced'));

    const rowsAfterReconnect = sys.db.queryRaw(
      "SELECT data_json, deleted_at FROM owned_releases WHERE github_id = '1001'"
    );
    assert.equal(rowsAfterReconnect.length, 1);
    assert.equal(rowsAfterReconnect[0].deleted_at, null);
    assert.equal(rowsAfterReconnect[0].data_json.includes('Edited offline in Osaka'), true);
  });
});
