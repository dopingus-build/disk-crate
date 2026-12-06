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

describe('Full-stack cloud sync system tests — Hunt, Sheets, Share & Covers', () => {
  it('completes OAuth login, two-device sync round trip, newer-baseline uncheck, and visibilitychange keepalive flush', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    // Device A opens app unauthenticated -> clicks Sign in -> completes OAuth -> reloads with #auth_token
    const deviceAInit = await bootSystemClient(sys, {
      search: `?syncApi=${encodeURIComponent(sys.workerBaseUrl)}`
    });
    await deviceAInit.clickElement('githubAuthBtn');
    assert.equal(deviceAInit.locationNavigations.length, 1);
    const aliceHash = await sys.completeOAuthRedirect(deviceAInit.locationNavigations[0], 'code_alice');

    const deviceA = await bootSystemClient(sys, {
      search: `?syncApi=${encodeURIComponent(sys.workerBaseUrl)}`,
      hash: aliceHash,
      syncDebounceMs: 15
    });
    assert.equal(deviceA.locationObj.hash, '');
    assert.ok(deviceA.elements.get('syncStatusPill').textContent.includes('@alice'));
    assert.ok(deviceA.elements.get('catalogPresetsList').innerHTML.includes('Alice Sample Catalog'));

    // Load discovered catalog preset, mutate checklist + viewMode + note + custom cover
    deviceA.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await deviceA.settle(60);
    deviceA.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await deviceA.clickElement('viewModeBtn');
    await deviceA.clickElement('dismissNoteBtn');
    deviceA.triggerDocumentClick('open-lb', { 'data-lb-idx': '0' });
    await deviceA.clickElement('lbToggleCustomBtn');
    deviceA.elements.get('customCoverInput').value = 'https://custom.example/a-reg.jpg';
    deviceA.elements.get('customCoverLabel').value = '通常盤 Custom';
    await deviceA.clickElement('saveCustomCoverBtn');
    await deviceA.settle(80);

    // Inspect SQLite directly: zero GitHub token leaked, Device A state stored cleanly
    const rowsAfterA = sys.db.queryRaw('SELECT github_id, github_login, state_json FROM user_state');
    assert.equal(rowsAfterA.length, 1);
    assert.equal(rowsAfterA[0].github_id, '1001');
    assert.equal(rowsAfterA[0].github_login, 'alice');
    assert.equal(rowsAfterA[0].state_json.includes('gho_sys_alice'), false);
    const savedDoc = JSON.parse(rowsAfterA[0].state_json);
    assert.equal(savedDoc.catalogs[sys.samplePrefix].checklist['sample-01'], true);
    assert.equal(savedDoc.catalogs[sys.samplePrefix].customCovers['sample-01'].variants[0].url, 'https://custom.example/a-reg.jpg');
    assert.equal(savedDoc.catalogs[sys.samplePrefix].viewMode, 'single');
    assert.equal(savedDoc.catalogs[sys.samplePrefix].noteDismissed, true);

    // Device B (fresh browser) completes real OAuth -> pulls SQLite -> zero redundant startup PUTs
    const deviceBInit = await bootSystemClient(sys, {
      search: `?syncApi=${encodeURIComponent(sys.workerBaseUrl)}`
    });
    await deviceBInit.clickElement('githubAuthBtn');
    const aliceHashB = await sys.completeOAuthRedirect(deviceBInit.locationNavigations[0], 'code_alice');

    const deviceB = await bootSystemClient(sys, {
      search: `?syncApi=${encodeURIComponent(sys.workerBaseUrl)}`,
      hash: aliceHashB,
      syncDebounceMs: 5000
    });
    assert.equal(deviceB.requestLog.filter((r) => r.method === 'PUT').length, 0);
    assert.equal(deviceB.localStorage.getItem('cd_hunt_catalog_url_v1'), sys.sampleCatalogUrl);
    assert.equal(deviceB.elements.get('progressBadge').textContent, '1 / 1');
    assert.equal(deviceB.elements.get('viewModeLabel').textContent, 'Grid View');
    assert.equal(deviceB.elements.get('digitalNoteBanner').classList.contains('hidden'), true);
    const cacheB = JSON.parse(deviceB.localStorage.getItem(`${sys.samplePrefix}_cover_cache_v6`));
    assert.equal(cacheB['sample-01'].variants[0].url, 'https://custom.example/a-reg.jpg');

    // Device B explicitly unchecks sample-01, marks dig-01, returns to grid, and flushes via visibilitychange keepalive
    deviceB.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    deviceB.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    await deviceB.clickElement('viewModeBtn');
    await deviceB.triggerVisibilityChange('hidden');
    await deviceB.settle(60);

    const putLogsB = deviceB.requestLog.filter((r) => r.method === 'PUT');
    assert.equal(putLogsB.length, 1);
    assert.equal(putLogsB[0].keepalive, true);
    assert.equal(putLogsB[0].status, 200);

    // Device A reloads with its existing localStorage -> newer Device B baseline unchecks sample-01
    const deviceAReloaded = await bootSystemClient(sys, {
      initialStorage: deviceA.localStorage.snapshot(),
      syncDebounceMs: 20
    });
    const checklistAAfter = JSON.parse(deviceAReloaded.localStorage.getItem(`${sys.samplePrefix}_checklist_v2`));
    assert.equal(Boolean(checklistAAfter['sample-01']), false);
    assert.equal(checklistAAfter['dig-01'], true);
    assert.equal(deviceAReloaded.elements.get('viewModeLabel').textContent, '1-Col View');
  });

  it('backfills offline local progress to empty cloud and union-merges unbaselined first-time login', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    // Part A: Alice works offline first (no token), then logs in to empty SQLite -> automatic backfill PUT
    const aliceOffline = await bootSystemClient(sys, {
      search: ''
    });
    aliceOffline.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await aliceOffline.settle(50);
    aliceOffline.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await aliceOffline.clickElement('githubAuthBtn');
    const aliceHash = await sys.completeOAuthRedirect(aliceOffline.locationNavigations[0], 'code_alice');

    const aliceSignedIn = await bootSystemClient(sys, {
      initialStorage: aliceOffline.localStorage.snapshot(),
      hash: aliceHash,
      syncDebounceMs: 15
    });
    await aliceSignedIn.settle(70);

    const aliceRows = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(aliceRows.length, 1);
    assert.equal(JSON.parse(aliceRows[0].state_json).catalogs[sys.samplePrefix].checklist['sample-01'], true);

    // Part B: Bob already has dig-01 in SQLite; Device C works offline with sample-01 + custom cover then logs in
    const bobHash1 = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_bob'
    );
    const bobCloudDevice = await bootSystemClient(sys, {
      hash: bobHash1,
      syncDebounceMs: 15
    });
    bobCloudDevice.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await bobCloudDevice.settle(50);
    bobCloudDevice.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    await bobCloudDevice.settle(80);
    const bobInitialRows = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
    assert.equal(bobInitialRows.length, 1);
    assert.equal(JSON.parse(bobInitialRows[0].state_json).catalogs[sys.samplePrefix].checklist['dig-01'], true);

    // Offline Device C adds sample-01 + custom cover without any sync baseline
    const bobOfflineDevice = await bootSystemClient(sys);
    bobOfflineDevice.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await bobOfflineDevice.settle(50);
    bobOfflineDevice.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    bobOfflineDevice.triggerDocumentClick('open-lb', { 'data-lb-idx': '0' });
    await bobOfflineDevice.clickElement('lbToggleCustomBtn');
    bobOfflineDevice.elements.get('customCoverInput').value = 'https://custom.example/union.jpg';
    bobOfflineDevice.elements.get('customCoverLabel').value = 'Union Custom';
    await bobOfflineDevice.clickElement('saveCustomCoverBtn');

    const bobHash2 = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_bob'
    );
    const bobMerged = await bootSystemClient(sys, {
      initialStorage: bobOfflineDevice.localStorage.snapshot(),
      hash: bobHash2,
      syncDebounceMs: 15
    });
    await bobMerged.settle(80);

    const mergedChecklist = JSON.parse(bobMerged.localStorage.getItem(`${sys.samplePrefix}_checklist_v2`));
    assert.deepEqual(mergedChecklist, { 'dig-01': true, 'sample-01': true });
    const bobRows = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
    const storedBob = JSON.parse(bobRows[0].state_json).catalogs[sys.samplePrefix];
    assert.deepEqual(storedBob.checklist, { 'dig-01': true, 'sample-01': true });
    assert.equal(storedBob.customCovers['sample-01'].variants[0].url, 'https://custom.example/union.jpg');
  });

  it('enforces real Worker 429 rate limits, 503 pause short-circuit, 413 payload limits, and 403 origin blocking', async (t) => {
    // 1) Real SQLite 429 hourly rate limit
    const sys429 = await startFullSystem({ USER_HOURLY_WRITE_LIMIT: '1' });
    t.after(() => sys429.close());
    const hash429 = await sys429.completeOAuthRedirect(
      `${sys429.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const app429 = await bootSystemClient(sys429, { hash: hash429, syncDebounceMs: 10 });
    app429.triggerDocumentClick('load-preset', { 'data-preset-url': sys429.sampleCatalogUrl });
    await app429.settle(60); // load triggers 1st PUT (allowed, hour_writes -> 1)
    assert.ok(app429.elements.get('syncStatusPill').textContent.includes('Synced'));
    app429.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app429.settle(60); // 2nd PUT hits SQLite hour_writes limit -> 429
    assert.ok(app429.elements.get('syncStatusPill').textContent.includes('Rate limited'));

    // 2) Real SQLite 503 daily write limit + client short-circuit
    const sys503 = await startFullSystem({ DAILY_WRITE_LIMIT: '1' });
    t.after(() => sys503.close());
    const hash503 = await sys503.completeOAuthRedirect(
      `${sys503.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const app503 = await bootSystemClient(sys503, { hash: hash503, syncDebounceMs: 10 });
    app503.triggerDocumentClick('load-preset', { 'data-preset-url': sys503.sampleCatalogUrl });
    await app503.settle(60); // 1st write succeeds (write_count -> 1)
    app503.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app503.settle(60); // 2nd write triggers 503 Paused
    assert.ok(app503.elements.get('syncStatusPill').textContent.includes('Paused until 00:00 UTC'));
    const putsAtPause = app503.requestLog.filter((r) => r.method === 'PUT').length;
    app503.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    await app503.settle(50);
    assert.equal(app503.requestLog.filter((r) => r.method === 'PUT').length, putsAtPause);

    // 3) Real Worker 413 Payload Too Large + 403 Bad Origin
    const sys413 = await startFullSystem({ MAX_PAYLOAD_BYTES: '180' });
    t.after(() => sys413.close());
    const hash413 = await sys413.completeOAuthRedirect(
      `${sys413.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const app413 = await bootSystemClient(sys413, { hash: hash413, syncDebounceMs: 10 });
    app413.triggerDocumentClick('load-preset', { 'data-preset-url': sys413.sampleCatalogUrl });
    await app413.settle(60);
    assert.ok(app413.elements.get('syncStatusPill').textContent.includes('Too large for cloud'));

    const appEvilOrigin = await bootSystemClient(sys413, {
      origin: 'https://evil.example',
      hash: hash413,
      syncDebounceMs: 10
    });
    assert.equal(appEvilOrigin.requestLog.some((r) => r.url.endsWith('/api/state') && r.status === 403), true);
    assert.ok(appEvilOrigin.elements.get('syncStatusPill').textContent.includes('Offline'));
  });

  it('conserves real SQLite daily_usage write_count across cover resolution and rapid toggles', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    class MockVerifiedImage {
      set src(val) {
        this._src = val;
        setTimeout(() => {
          this.naturalWidth = 500;
          this.naturalHeight = 500;
          if (typeof this.onload === 'function') this.onload();
        }, 1);
      }
    }

    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const app = await bootSystemClient(sys, {
      hash,
      syncDebounceMs: 50,
      imageImpl: MockVerifiedImage,
      initialStorage: {
        cd_hunt_catalog_url_v1: sys.sampleCatalogUrl
      },
      coverMocks: async (url) => {
        if (url.includes('musicbrainz.org/ws/2/release/')) {
          return new Response(JSON.stringify({ releases: [{ id: 'sys-mb-1', status: 'Official' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.includes('coverartarchive.org/release/sys-mb-1')) {
          return new Response(JSON.stringify({ images: [{ front: true, thumbnails: { '500': 'https://img.example/sys-mb.jpg' } }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    // Clear startup activeCatalogUrl backfill from clean baseline, then check writes
    await app.settle(90);
    const baselineWrites = sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count;

    // Background cover auto-resolution adds 0 SQLite writes
    await app.triggerIntersection('sample-01');
    await app.settle(80);
    const cached = JSON.parse(app.localStorage.getItem(`${sys.samplePrefix}_cover_cache_v6`));
    assert.ok(cached && cached['sample-01'] && cached['sample-01'].variants.length > 0);
    assert.equal(sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count, baselineWrites);

    // 5 rapid synchronous checklist toggles coalesce into exactly 1 SQLite write
    for (let i = 0; i < 5; i++) {
      app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    }
    await app.settle(100);
    assert.equal(sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count, baselineWrites + 1);
  });

  it('serves live semi-private /api/share link for AI/LLM agents and syncs Got it? back to Google Sheets via Service Account', async (t) => {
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

    const sheetRows = [
      ['CD Hunt Checklist'],
      ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number', 'Filing', 'Price', 'Priority', 'Recommended Shops'],
      ['FALSE', 'Games', 'Capcom', 'Breath of Fire III OST', 'CPCA-1004', 'Look under ブ', '¥3000', 'High', 'Mandarake']
    ];
    const batchUpdates = [];

    const googleMockServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.sys-sheet-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/sheetSys99/values/A1:I500') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ values: sheetRows }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/sheetSys99/values:batchUpdate') {
        const updatePayload = JSON.parse(bodyStr);
        batchUpdates.push(updatePayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUpdatedCells: updatePayload.data.length }));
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
        client_email: 'cd-hunt-sync@sys.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: `${googleMockUrl}/oauth/token`
      })
    });
    t.after(() => sys.close());

    const sheetCsvText = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Games,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,¥3000,High,Mandarake'
    ].join('\n');

    const sheetCatalogUrl = 'https://docs.google.com/spreadsheets/d/sheetSys99/edit';
    const sheetCsvExportUrl = 'https://docs.google.com/spreadsheets/d/sheetSys99/export?format=csv';
    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const app = await bootSystemClient(sys, {
      hash,
      syncDebounceMs: 10,
      initialStorage: {
        cd_hunt_catalog_url_v1: sheetCsvExportUrl
      },
      coverMocks: async (url) => {
        if (url === sheetCsvExportUrl || url === sheetCatalogUrl) {
          return new Response(sheetCsvText, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    });

    // Click #copyAgentLinkBtn -> copies live share link
    assert.equal(app.elements.get('copyAgentLinkBtn').classList.contains('hidden'), false);
    await app.clickElement('copyAgentLinkBtn');
    const copiedShareMdUrl = app.copiedTexts.find((t) => t.includes('/api/share/'));
    assert.ok(copiedShareMdUrl && copiedShareMdUrl.endsWith('?format=markdown'));

    // Toggle CPCA-1004 acquired -> pushes sheetSync to Worker -> Google Sheet batchUpdate sets A3 = TRUE
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    await app.settle(120);

    assert.equal(batchUpdates.length, 1);
    assert.deepEqual(batchUpdates[0].data, [{ range: 'A3', values: [['TRUE']] }]);

    // External AI/LLM agent reads the semi-private share link without GitHub credentials
    const agentRes = await fetch(copiedShareMdUrl, { headers: { Origin: 'https://agent.example' } });
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.headers.get('access-control-allow-origin'), '*');
    const agentMd = await agentRes.text();
    assert.ok(agentMd.includes('# Disk Crate Live Status (@alice)'));
    assert.ok(agentMd.includes('`sheet-cpca-1004`'));

    // JSON variant also works cleanly and strips transient/cover data
    const agentJsonUrl = copiedShareMdUrl.replace('?format=markdown', '');
    const agentJson = await (await fetch(agentJsonUrl)).json();
    assert.equal(agentJson.ok, true);
    assert.equal(agentJson.user.login, 'alice');
    assert.equal(agentJson.activeCatalogUrl, sheetCsvExportUrl);
    const catalogKeys = Object.keys(agentJson.catalogs);
    assert.equal(catalogKeys.length, 1);
    assert.deepEqual(agentJson.catalogs[catalogKeys[0]].checklist, { 'sheet-cpca-1004': true });
  });

  it('syncs hybrid JSON + meta.googleSheetUrl (#gid=42) across two devices and stays resilient when Sheets API returns 403', async (t) => {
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

    let forceSheetsForbidden = false;
    const batchUpdates = [];
    const sheetRows = [
      ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number', 'Filing', 'Price', 'Priority', 'Recommended Shops'],
      ['TRUE', 'J-Rock', 'Asian Kung-Fu Generation', 'Sol-fa', 'KSCL-737', 'Look under ア', '¥500', 'Medium', 'Book Off'],
      ['FALSE', 'Game OST', 'Keiichi Okabe', 'NieR:Automata OST', 'SQEX-10589~91', 'Look under ナ', '¥2,500', 'High', 'Mandarake']
    ];

    const googleMockServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.hybrid-token', expires_in: 3600 }));
        return;
      }
      if (forceSheetsForbidden) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'The caller does not have permission' } }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/hybridSys42') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            sheets: [
              { properties: { sheetId: 0, title: 'Default' } },
              { properties: { sheetId: 42, title: 'Osaka 2026' } }
            ]
          })
        );
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/hybridSys42/values/' + encodeURIComponent("'Osaka 2026'!A1:I500")) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ values: sheetRows }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/hybridSys42/values:batchUpdate') {
        const updatePayload = JSON.parse(bodyStr);
        batchUpdates.push(updatePayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUpdatedCells: updatePayload.data.length }));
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
        client_email: 'cd-hunt-hybrid@sys.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: `${googleMockUrl}/oauth/token`
      })
    });
    t.after(() => sys.close());

    const hybridJsonUrl = `${sys.metadataBaseUrl}/alice/cd-metadata/main/hybrid.json`;
    const sheetOverlayUrl = 'https://docs.google.com/spreadsheets/d/hybridSys42/export?format=csv&gid=42';
    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'TRUE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off',
      'FALSE,Game OST,Keiichi Okabe,NieR:Automata OST,SQEX-10589~91,Look under ナ,"¥2,500",High,Mandarake'
    ].join('\n');

    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const deviceA = await bootSystemClient(sys, {
      hash,
      search: '?catalog=' + encodeURIComponent(hybridJsonUrl),
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetOverlayUrl) {
          return new Response(sheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    // Device A merged 1 curated item + 1 new Sheet row (2/2), seeded KSCL-737 (TRUE in Sheet)
    assert.equal(deviceA.elements.get('progressBadge').textContent, '1 / 2');
    assert.ok(deviceA.elements.get('albumGrid').innerHTML.includes('NieR:Automata OST'));
    await deviceA.clickElement('viewModeBtn');
    assert.ok(deviceA.elements.get('albumGrid').innerHTML.includes('Priority: High'));
    assert.ok(deviceA.elements.get('albumGrid').innerHTML.includes('Mandarake'));

    // Toggle newly merged Sheet row SQEX-10589~91 -> pushes to SQLite AND batch-updates 'Osaka 2026'!A3 -> TRUE
    deviceA.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-sqex-10589-91' });
    await deviceA.settle(120);
    assert.equal(deviceA.elements.get('progressBadge').textContent, '2 / 2');
    assert.equal(batchUpdates.length, 1);
    assert.deepEqual(batchUpdates[0].data, [{ range: "'Osaka 2026'!A3", values: [['TRUE']] }]);

    // Device B (fresh sign-in, Sheet CSV unreachable offline) restores hybrid checklist from SQLite over base JSON,
    // unchecks sys-cur-akfg -> persists uncheck even if Sheets API returns 403
    const deviceB = await bootSystemClient(sys, {
      hash: await sys.completeOAuthRedirect(
        `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
        'code_alice'
      ),
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetOverlayUrl) throw new Error('Sheet CSV offline');
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    assert.equal(deviceB.elements.get('progressBadge').textContent, '1 / 1');

    forceSheetsForbidden = true;
    deviceB.triggerDocumentClick('toggle-acq', { 'data-id': 'sys-cur-akfg' });
    await deviceB.settle(120);
    assert.equal(deviceB.elements.get('progressBadge').textContent, '0 / 1');
    assert.ok(deviceB.elements.get('syncStatusPill').textContent.includes('Synced'));
    const dbRow = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    const storedChecklist = Object.values(JSON.parse(dbRow[0].state_json).catalogs)[0].checklist;
    assert.equal(storedChecklist['sys-cur-akfg'], undefined);
  });

  it('discovers Service Account bot email signed-out, loads standalone Google Sheet via UI, caches offline, and imports local .csv', async (t) => {
    const botEmail = 'cd-hunt-bot-ui@sys.iam.gserviceaccount.com';
    const sys = await startFullSystem({
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: botEmail,
        private_key: '-----BEGIN PRIVATE KEY-----\nMII=\n-----END PRIVATE KEY-----'
      })
    });
    t.after(() => sys.close());

    const sheetEditUrl = 'https://docs.google.com/spreadsheets/d/standaloneSys1/edit';
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/standaloneSys1/export?format=csv';
    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'TRUE,Games,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,¥3000,High,Mandarake',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
    ].join('\n');

    // 1) Signed-out client fetches real Worker /api/status -> renders #sheetSyncBotBanner & copies bot email
    const signedOutClient = await bootSystemClient(sys, {
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetCsvUrl) {
          return new Response(sheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    await signedOutClient.settle(60);
    assert.equal(signedOutClient.elements.get('sheetSyncBotBanner').classList.contains('hidden'), false);
    assert.ok(signedOutClient.elements.get('sheetSyncBotText').textContent.includes(botEmail));
    await signedOutClient.clickElement('copySheetBotEmailBtn');
    assert.ok(signedOutClient.copiedTexts.includes(botEmail));

    // 2) Submit standalone Google Sheet URL via Catalog Loader UI -> uncheck CPCA-1004 -> persist localStorage
    signedOutClient.setInput('catalogUrlInput', sheetEditUrl);
    await signedOutClient.clickElement('loadCatalogUrlBtn');
    assert.equal(signedOutClient.elements.get('progressBadge').textContent, '1 / 2');
    signedOutClient.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    assert.equal(signedOutClient.elements.get('progressBadge').textContent, '0 / 2');

    // 3) Reload offline with Sheet fetch throwing -> restores offline CSV cache & preserves explicit uncheck
    const offlineSnapshot = signedOutClient.localStorage.snapshot();
    const offlineClient = await bootSystemClient(sys, {
      initialStorage: offlineSnapshot,
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetCsvUrl) throw new Error('Network offline');
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    assert.equal(offlineClient.elements.get('toast').textContent, 'Loaded cached Google Sheet (offline)');
    assert.equal(offlineClient.elements.get('progressBadge').textContent, '0 / 2');
    assert.ok(offlineClient.elements.get('albumGrid').innerHTML.includes('Sol-fa'));

    // 4) Upload local .csv file directly without network
    await offlineClient.selectLocalFile('my-list.csv', sheetCsv);
    assert.equal(offlineClient.elements.get('toast').textContent, 'Loaded local CSV: my-list.csv');
    assert.equal(offlineClient.elements.get('progressBadge').textContent, '1 / 2');
  });

  it('auto-deduplicates duplicate Google Sheet rows end-to-end across UI, SQLite, multi-row Sheet write-back, /api/share, and offline cache', async (t) => {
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

    const sheetRows = [
      ['Got it?', 'Aisle / Category', 'Artist / Franchise', 'Title / Release Details', 'Catalog Number', 'Filing Location & Shelf Search Advice', 'Target Used Price', 'Priority', 'Recommended Shops'],
      ['FALSE', 'Game OST', 'Capcom (カプコン)', 'Breath of Fire III OST', 'CPCA-1004', 'Look under ブ', '¥3,000', '', ''],
      ['TRUE', 'Game OST', 'Capcom', 'Breath of Fire III Original Soundtrack', 'CPCA-1004', 'Look under ブ', '¥3,500', 'High', 'Mandarake Grandchaos'],
      ['FALSE', 'J-Rock', 'Asian Kung-Fu Generation', 'Sol-fa', 'KSCL-737', 'Look under ア', '¥500', 'Medium', 'Book Off'],
      ['FALSE', 'Digital-Only', 'Hanatan', '"gradation"', 'N/A (Digital Only)', 'Digital only', '', '', 'iTunes JP'],
      ['TRUE', 'Digital-Only', 'Hanatan (花たん)', 'gradation (Digital Single)', 'N/A (Digital Only)', 'Digital only', '', 'Low', 'Mora']
    ];
    const batchUpdates = [];

    const googleMockServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.dup-sys-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/dupSys01/values/A1:I500') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ values: sheetRows }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/dupSys01/values:batchUpdate') {
        const updatePayload = JSON.parse(bodyStr);
        batchUpdates.push(updatePayload);
        for (const item of updatePayload.data || []) {
          const m = String(item.range || '').match(/A(\d+)$/);
          if (m) {
            const rowIdx = Number(m[1]) - 1;
            if (sheetRows[rowIdx]) {
              sheetRows[rowIdx][0] = String(item.values[0][0]);
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUpdatedCells: (updatePayload.data || []).length }));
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
        client_email: 'cd-hunt-dup@sys.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: `${googleMockUrl}/oauth/token`
      })
    });
    t.after(() => sys.close());

    const dupSheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Game OST,Capcom (カプコン),Breath of Fire III OST,CPCA-1004,Look under ブ,"¥3,000",,',
      'TRUE,Game OST,Capcom,Breath of Fire III Original Soundtrack,CPCA-1004,Look under ブ,"¥3,500",High,Mandarake Grandchaos',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off',
      'FALSE,Digital-Only,Hanatan,"""gradation""",N/A (Digital Only),Digital only,,,iTunes JP',
      'TRUE,Digital-Only,Hanatan (花たん),gradation (Digital Single),N/A (Digital Only),Digital only,,Low,Mora'
    ].join('\n');

    const sheetEditUrl = 'https://docs.google.com/spreadsheets/d/dupSys01/edit';
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/dupSys01/export?format=csv';
    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );

    const client = await bootSystemClient(sys, {
      hash,
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetCsvUrl) {
          return new Response(dupSheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    // Load duplicate Sheet via UI -> collapses 5 rows into 2 physical + 1 digital card, shows merge warning toast
    client.setInput('catalogUrlInput', sheetEditUrl);
    await client.clickElement('loadCatalogUrlBtn');
    assert.equal(client.elements.get('progressBadge').textContent, '1 / 2');
    const loadToast = client.elements.get('toast').textContent;
    assert.ok(loadToast.includes('Merged 2 duplicate rows'));
    assert.ok(loadToast.includes('CPCA-1004'));

    await client.clickElement('viewModeBtn');
    const gridHtml = client.elements.get('albumGrid').innerHTML;
    assert.ok(gridHtml.includes('Priority: High'));
    assert.ok(gridHtml.includes('Mandarake Grandchaos'));

    // Initial debounced load push reconciles inconsistent duplicate Sheet Row 2 (A2) to TRUE
    await client.settle(120);
    assert.equal(sheetRows[1][0], 'TRUE');
    assert.equal(sheetRows[2][0], 'TRUE');

    // Uncheck deduplicated CPCA-1004 -> batchUpdate flips BOTH duplicate rows (A2 & A3) to FALSE
    const updatesBeforeUncheck = batchUpdates.length;
    client.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    await client.settle(120);
    assert.equal(client.elements.get('progressBadge').textContent, '0 / 2');
    assert.equal(batchUpdates.length, updatesBeforeUncheck + 1);
    assert.deepEqual(batchUpdates[batchUpdates.length - 1].data, [
      { range: 'A2', values: [['FALSE']] },
      { range: 'A3', values: [['FALSE']] }
    ]);
    assert.equal(sheetRows[1][0], 'FALSE');
    assert.equal(sheetRows[2][0], 'FALSE');

    // Re-check deduplicated CPCA-1004 -> batchUpdate flips BOTH duplicate rows (A2 & A3) back to TRUE
    const updatesBeforeRecheck = batchUpdates.length;
    client.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    await client.settle(120);
    assert.equal(client.elements.get('progressBadge').textContent, '1 / 2');
    assert.equal(batchUpdates.length, updatesBeforeRecheck + 1);
    assert.deepEqual(batchUpdates[batchUpdates.length - 1].data, [
      { range: 'A2', values: [['TRUE']] },
      { range: 'A3', values: [['TRUE']] }
    ]);

    // /api/share JSON & Markdown expose only single canonical ID (no -2 duplicate IDs)
    await client.clickElement('copyAgentLinkBtn');
    const shareMdUrl = client.copiedTexts.find((txt) => txt.includes('/api/share/'));
    assert.ok(shareMdUrl);
    const mdText = await (await fetch(shareMdUrl)).text();
    assert.ok(mdText.includes('`sheet-cpca-1004`'));
    assert.equal(mdText.includes('sheet-cpca-1004-2'), false);
    const shareJson = await (await fetch(shareMdUrl.replace('?format=markdown', ''))).json();
    const shareCatalog = Object.values(shareJson.catalogs)[0];
    assert.equal(shareCatalog.checklist['sheet-cpca-1004'], true);
    assert.equal(shareCatalog.checklist['sheet-cpca-1004-2'], undefined);

    // Uncheck CPCA-1004 again and confirm SQLite + offline cached CSV reload preserve both uncheck & combined toast
    client.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    await client.settle(120);
    assert.deepEqual(batchUpdates[batchUpdates.length - 1].data, [
      { range: 'A2', values: [['FALSE']] },
      { range: 'A3', values: [['FALSE']] }
    ]);
    const dbRow = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(dbRow[0].state_json.includes('sheet-cpca-1004-2'), false);
    const storedChecklist = Object.values(JSON.parse(dbRow[0].state_json).catalogs)[0].checklist;
    assert.equal(Boolean(storedChecklist['sheet-cpca-1004']), false);

    const offlineClient = await bootSystemClient(sys, {
      initialStorage: client.localStorage.snapshot(),
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === sheetCsvUrl) throw new Error('Network offline');
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    const offlineToast = offlineClient.elements.get('toast').textContent;
    assert.ok(offlineToast.includes('Loaded cached Google Sheet (offline)'));
    assert.ok(offlineToast.includes('Merged 2 duplicate rows'));
    assert.equal(offlineClient.elements.get('progressBadge').textContent, '0 / 2');
  });

  it('syncs Backup & Restore modal imports (filtering out non-custom covers) to SQLite and restores across devices', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceA = await bootSystemClient(sys, {
      hash: hashA,
      syncDebounceMs: 10
    });
    deviceA.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await deviceA.settle(80);

    await deviceA.clickElement('backupBtn');
    assert.equal(deviceA.elements.get('backupModal').classList.contains('open'), true);
    const exportedJson = JSON.parse(deviceA.elements.get('backupTextarea').value);
    assert.deepEqual(exportedJson.checklist, {});

    deviceA.elements.get('backupTextarea').value = JSON.stringify({
      checklist: { 'sample-01': true, 'dig-01': true },
      viewMode: 'single',
      covers: {
        'sample-01': {
          selectedIndex: 1,
          variants: [
            { url: 'https://coverartarchive.org/release/x/front-500.jpg', label: '通常盤 Regular', source: 'musicbrainz', isRegular: true },
            { url: 'https://custom.example/restored-jacket.jpg', label: 'Custom Jacket', source: 'custom', isRegular: false }
          ]
        }
      }
    });
    await deviceA.clickElement('importBackupBtn');
    await deviceA.settle(100);

    assert.equal(deviceA.elements.get('progressBadge').textContent, '1 / 1');
    assert.equal(deviceA.elements.get('viewModeLabel').textContent, 'Grid View');

    const rowsA = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(rowsA.length, 1);
    const cloudCatalogA = JSON.parse(rowsA[0].state_json).catalogs[sys.samplePrefix];
    assert.deepEqual(cloudCatalogA.checklist, { 'sample-01': true, 'dig-01': true });
    assert.equal(cloudCatalogA.viewMode, 'single');
    assert.equal(cloudCatalogA.customCovers['sample-01'].variants.length, 1);
    assert.equal(cloudCatalogA.customCovers['sample-01'].variants[0].url, 'https://custom.example/restored-jacket.jpg');

    // Fresh Device B signs in and automatically restores imported checklist, viewMode, and custom cover
    const hashB = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceB = await bootSystemClient(sys, {
      hash: hashB,
      syncDebounceMs: 10
    });
    assert.equal(deviceB.elements.get('progressBadge').textContent, '1 / 1');
    assert.equal(deviceB.elements.get('viewModeLabel').textContent, 'Grid View');
    assert.ok(deviceB.elements.get('albumGrid').innerHTML.includes('https://custom.example/restored-jacket.jpg'));
  });

  it('syncs digital banner dismiss/restore, keeps signed-out edits local until re-sign-in merge, and recovers from mid-session 401 session expiry', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceA = await bootSystemClient(sys, {
      hash: hashA,
      syncDebounceMs: 10
    });
    deviceA.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await deviceA.settle(80);
    deviceA.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await deviceA.clickElement('dismissNoteBtn');
    await deviceA.settle(100);

    // Device B sees dismissed digital banner synced via SQLite, then restores it
    const hashB = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceB = await bootSystemClient(sys, {
      hash: hashB,
      syncDebounceMs: 10
    });
    assert.equal(deviceB.elements.get('digitalNoteBanner').classList.contains('hidden'), true);
    assert.equal(deviceB.elements.get('compactCountBar').classList.contains('hidden'), false);
    await deviceB.clickElement('restoreNoteBtn');
    await deviceB.settle(100);

    // Device A reloads with its old snapshot -> receives newer restored note state from SQLite
    const deviceAReloaded = await bootSystemClient(sys, {
      initialStorage: deviceA.localStorage.snapshot(),
      syncDebounceMs: 10
    });
    assert.equal(deviceAReloaded.elements.get('digitalNoteBanner').classList.contains('hidden'), false);
    assert.equal(deviceAReloaded.elements.get('compactCountBar').classList.contains('hidden'), true);

    // Sign out keeps local progress and blocks cloud PUTs until signing back in
    await deviceAReloaded.clickElement('githubSignOutBtn');
    assert.equal(deviceAReloaded.elements.get('copyAgentLinkBtn').classList.contains('hidden'), true);
    assert.equal(deviceAReloaded.elements.get('githubSignOutBtn').classList.contains('hidden'), true);
    assert.equal(deviceAReloaded.elements.get('githubAuthBtn').classList.contains('hidden'), false);
    assert.equal(deviceAReloaded.elements.get('progressBadge').textContent, '1 / 1');
    assert.equal(deviceAReloaded.localStorage.getItem('cd_hunt_sync_token_v1'), null);

    const putsWhileSignedIn = deviceAReloaded.requestLog.filter((r) => r.method === 'PUT').length;
    deviceAReloaded.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    await deviceAReloaded.settle(80);
    assert.equal(deviceAReloaded.requestLog.filter((r) => r.method === 'PUT').length, putsWhileSignedIn);

    // Re-sign-in backfills local signed-out dig-01 edit to SQLite
    await deviceAReloaded.clickElement('githubAuthBtn');
    assert.equal(deviceAReloaded.locationNavigations.length, 1);
    const reAuthHash = await sys.completeOAuthRedirect(deviceAReloaded.locationNavigations[0], 'code_alice');
    const deviceAReAuth = await bootSystemClient(sys, {
      initialStorage: deviceAReloaded.localStorage.snapshot(),
      hash: reAuthHash,
      syncDebounceMs: 10
    });
    await deviceAReAuth.settle(100);

    const dbRowsReAuth = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.deepEqual(
      JSON.parse(dbRowsReAuth[0].state_json).catalogs[sys.samplePrefix].checklist,
      { 'sample-01': true, 'dig-01': true }
    );

    // Mid-session JWT secret rotation triggers 401 -> clears session gracefully while keeping local edit
    sys.workerEnv.JWT_SECRET = 'rotated-secret-invalidates-active-session-jwt';
    deviceAReAuth.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await deviceAReAuth.settle(100);

    assert.equal(deviceAReAuth.requestLog.some((r) => r.method === 'PUT' && r.status === 401), true);
    assert.ok(deviceAReAuth.elements.get('syncStatusPill').textContent.includes('Session expired'));
    assert.ok(deviceAReAuth.elements.get('toast').textContent.includes('GitHub sync session expired'));
    assert.equal(deviceAReAuth.elements.get('copyAgentLinkBtn').classList.contains('hidden'), true);
    assert.equal(deviceAReAuth.localStorage.getItem('cd_hunt_sync_token_v1'), null);
    assert.equal(deviceAReAuth.elements.get('progressBadge').textContent, '0 / 1');
  });

  it('isolates multiple catalogs (JSON preset, standalone Google Sheet, and local file) across cloud sync and /api/share', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const multiSheetEditUrl = 'https://docs.google.com/spreadsheets/d/multiCatSheet1/edit';
    const multiSheetCsvUrl = 'https://docs.google.com/spreadsheets/d/multiCatSheet1/export?format=csv';
    const multiSheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Games,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,¥3000,High,Mandarake',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
    ].join('\n');

    const hashA = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceA = await bootSystemClient(sys, {
      hash: hashA,
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === multiSheetCsvUrl) {
          return new Response(multiSheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    // Catalog 1: JSON preset with sample-01 checked
    deviceA.triggerDocumentClick('load-preset', { 'data-preset-url': sys.sampleCatalogUrl });
    await deviceA.settle(80);
    deviceA.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await deviceA.settle(100);

    // Switch to Catalog 2: standalone Google Sheet with sheet-cpca-1004 checked
    await deviceA.clickElement('openCatalogLoaderBtn');
    deviceA.setInput('catalogUrlInput', multiSheetEditUrl);
    await deviceA.clickElement('loadCatalogUrlBtn');
    assert.equal(deviceA.elements.get('progressBadge').textContent, '0 / 2');
    deviceA.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    await deviceA.settle(120);

    const dbRows = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    const storedState = JSON.parse(dbRows[0].state_json);
    assert.equal(storedState.activeCatalogUrl, multiSheetCsvUrl);
    assert.equal(Object.keys(storedState.catalogs).length, 2);

    // /api/share Markdown surfaces both isolated catalogs cleanly
    await deviceA.clickElement('copyAgentLinkBtn');
    const shareMdUrl = deviceA.copiedTexts.find((txt) => txt.includes('/api/share/'));
    assert.ok(shareMdUrl);
    const shareMd = await (await fetch(shareMdUrl)).text();
    assert.ok(shareMd.includes('`sample-01`'));
    assert.ok(shareMd.includes('`sheet-cpca-1004`'));

    // Fresh Device B boots straight into active Catalog 2 (1 / 2), then switches back to Catalog 1 (1 / 1)
    const hashB = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const deviceB = await bootSystemClient(sys, {
      hash: hashB,
      syncDebounceMs: 10,
      coverMocks: async (url) => {
        if (url === multiSheetCsvUrl) {
          return new Response(multiSheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    assert.equal(deviceB.elements.get('progressBadge').textContent, '1 / 2');

    await deviceB.clickElement('openCatalogLoaderBtn');
    deviceB.setInput('catalogUrlInput', sys.sampleCatalogUrl);
    await deviceB.clickElement('loadCatalogUrlBtn');
    assert.equal(deviceB.elements.get('progressBadge').textContent, '1 / 1');

    // Loading a local file clears active remote URL & hides Share Link while leaving both cloud catalogs intact in SQLite
    await deviceB.selectLocalFile('offline-local.json', sys.sampleCatalog);
    assert.equal(deviceB.localStorage.getItem('cd_hunt_catalog_url_v1'), null);
    await deviceB.clickElement('openCatalogLoaderBtn');
    assert.equal(deviceB.elements.get('copyShareLinkBtn').classList.contains('hidden'), true);

    const dbRowsAfterLocal = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(Object.keys(JSON.parse(dbRowsAfterLocal[0].state_json).catalogs).length, 2);
  });

  it('resolves real-world Google Sheet covers (MusicBrainz range fallback & normalized iTunes fallback) with zero SQLite writes and syncs fullwidth-tilde write-back', async (t) => {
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

    const sheetRows = [
      ['Got it?', 'Aisle / Category', 'Artist / Franchise', 'Title / Release Details', 'Catalog Number', 'Filing Location & Shelf Search Advice', 'Target Used Price', 'Priority', 'Recommended Shops'],
      ['FALSE', 'Anime', 'Shiyui (シユイ)', '"ホロウ" (Hollow) (Demon Lord 2099 OP)', 'AICL-4670～4671', 'Look under シ', '¥2,400', 'Medium', 'Animate'],
      ['FALSE', 'Seiyuu', 'Rico Sasaki (佐々木李子)', 'スタート! (Start!) (Artist Editions ONLY for Track 4 "フレンドパスワード" — Skip AKCY-58073)', 'AKCY-58075 (Artist CD+Photobook)', 'Look under サ', '¥1,200', 'High', 'Animate']
    ];
    const batchUpdates = [];

    const googleMockServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.real-cover-sys', expires_in: 3600 }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/realCoverSys1/values/A1:I500') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ values: sheetRows }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/realCoverSys1/values:batchUpdate') {
        const updatePayload = JSON.parse(bodyStr);
        batchUpdates.push(updatePayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUpdatedCells: (updatePayload.data || []).length }));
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
        client_email: 'cd-hunt-covers@sys.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: `${googleMockUrl}/oauth/token`
      })
    });
    t.after(() => sys.close());

    class MockVerifiedImage {
      set src(val) {
        this._src = val;
        setTimeout(() => {
          this.naturalWidth = 600;
          this.naturalHeight = 600;
          if (typeof this.onload === 'function') this.onload();
        }, 1);
      }
    }

    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Anime,Shiyui (シユイ),"""ホロウ"" (Hollow) (Demon Lord 2099 OP)",AICL-4670～4671,Look under シ,"¥2,400",Medium,Animate',
      'FALSE,Seiyuu,Rico Sasaki (佐々木李子),"スタート! (Start!) (Artist Editions ONLY for Track 4 ""フレンドパスワード"" — Skip AKCY-58073)",AKCY-58075 (Artist CD+Photobook),Look under サ,"¥1,200",High,Animate'
    ].join('\n');
    const sheetEditUrl = 'https://docs.google.com/spreadsheets/d/realCoverSys1/edit';
    const sheetCsvUrl = 'https://docs.google.com/spreadsheets/d/realCoverSys1/export?format=csv';

    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const client = await bootSystemClient(sys, {
      hash,
      syncDebounceMs: 10,
      imageImpl: MockVerifiedImage,
      coverMocks: async (url) => {
        if (url === sheetCsvUrl) {
          return new Response(sheetCsv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
        }
        if (url.includes('musicbrainz.org')) {
          if (url.includes('catno:AICL-4670~4671')) {
            return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (url.includes('catno:AICL-4670')) {
            return new Response(JSON.stringify({ releases: [{ id: 'mb-hollow-sys' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('itunes.apple.com')) {
          if (url.includes(encodeURIComponent('佐々木李子 スタート!'))) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    trackName: 'スタート!',
                    collectionName: 'スタート! - Single',
                    artistName: '佐々木 李子',
                    artworkUrl100: 'https://img.example/rico/100x100bb.jpg'
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ releases: [], results: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    client.setInput('catalogUrlInput', sheetEditUrl);
    await client.clickElement('loadCatalogUrlBtn');
    await client.settle(120);
    const baselineWrites = sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count;

    await client.triggerIntersection('sheet-aicl-4670-4671');
    await client.triggerIntersection('sheet-akcy-58075');
    await client.settle(120);

    assert.ok(client.elements.get('art-slot-sheet-aicl-4670-4671').innerHTML.includes('https://coverartarchive.org/release/mb-hollow-sys/front-500'));
    assert.ok(client.elements.get('art-slot-sheet-akcy-58075').innerHTML.includes('https://img.example/rico/600x600bb.jpg'));
    assert.equal(sys.db.queryRaw('SELECT write_count FROM daily_usage')[0].write_count, baselineWrites);

    client.triggerDocumentClick('open-lb', { 'data-lb-idx': '1' });
    const ricoHref = decodeURIComponent(client.elements.get('lbGoogleSearchLink').href);
    assert.ok(ricoHref.includes('AKCY-58075 Rico Sasaki スタート! 通常盤 CD'));
    assert.equal(ricoHref.includes('AKCY-58073'), false);

    const beforeToggle = batchUpdates.length;
    client.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-aicl-4670-4671' });
    await client.settle(120);
    assert.equal(batchUpdates.length, beforeToggle + 1);
    assert.deepEqual(batchUpdates[batchUpdates.length - 1].data, [{ range: 'A2', values: [['TRUE']] }]);
  });

  it('auto-flushes offline Hunt checklist edits to SQLite when window online event fires', async (t) => {
    const sys = await startFullSystem();
    t.after(() => sys.close());

    const hash = await sys.completeOAuthRedirect(
      `${sys.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://dopingus-build.github.io/disk-crate/')}`,
      'code_alice'
    );
    const offlineRef = { offline: false };
    const device = await bootSystemClient(sys, {
      hash,
      search: '?catalog=' + encodeURIComponent(sys.sampleCatalogUrl),
      offlineRef,
      syncDebounceMs: 15
    });
    await device.settle(80);

    assert.equal(device.elements.get('offlineBadge').classList.contains('hidden'), true);
    assert.ok(device.elements.get('syncStatusPill').textContent.includes('Synced'));
    const rowsBefore = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    for (const row of rowsBefore) {
      const parsedBefore = JSON.parse(row.state_json);
      for (const cat of Object.values(parsedBefore.catalogs || {})) {
        assert.notEqual(cat && cat.checklist && cat.checklist['sample-01'], true);
      }
    }

    await device.setOnlineState(false);
    assert.equal(device.elements.get('offlineBadge').classList.contains('hidden'), false);

    device.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await device.settle(100);
    assert.ok(device.elements.get('syncStatusPill').textContent.includes('Offline — saved locally'));

    const rowsOffline = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    for (const row of rowsOffline) {
      const parsedOffline = JSON.parse(row.state_json);
      for (const cat of Object.values(parsedOffline.catalogs || {})) {
        assert.notEqual(cat && cat.checklist && cat.checklist['sample-01'], true);
      }
    }

    await device.setOnlineState(true);
    await device.settle(120);
    assert.equal(device.elements.get('offlineBadge').classList.contains('hidden'), true);
    assert.ok(device.elements.get('syncStatusPill').textContent.includes('Synced'));

    const rowsAfter = sys.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(rowsAfter.length, 1);
    const parsedAfter = JSON.parse(rowsAfter[0].state_json);
    assert.equal(
      Object.values(parsedAfter.catalogs || {}).some((cat) => cat && cat.checklist && cat.checklist['sample-01'] === true),
      true
    );
  });
});
