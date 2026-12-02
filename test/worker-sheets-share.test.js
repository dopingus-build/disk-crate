'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  workerFetch, signToken, verifyToken, validateSyncPayload,
  getAllowedOrigins, getUtcDateString, getNextUtcMidnightIso, getHourWindow,
  extractRawSheetGid, DEFAULT_ORIGIN, DEFAULT_REDIRECT, TEST_JWT_SECRET,
  createMockD1, makeEnv, makeValidPayload
} = require('./helpers/worker-harness.js');

describe('Semi-private read-only share endpoint (/api/share) and Google Service Account write-back', () => {
  it('validates optional sheetSync fields cleanly in validateSyncPayload', () => {
    const valid = validateSyncPayload({
      schemaVersion: 1,
      catalogs: {},
      sheetSync: {
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/abc123/edit',
        checklistByCatNo: { 'CPCA-1004': true }
      }
    });
    assert.equal(valid.valid, true);
    assert.equal(validateSyncPayload({ schemaVersion: 1, catalogs: {}, sheetSync: 'bad' }).valid, false);
    assert.equal(
      validateSyncPayload({ schemaVersion: 1, catalogs: {}, sheetSync: { googleSheetUrl: 123, checklistByCatNo: {} } }).valid,
      false
    );
    assert.equal(
      validateSyncPayload({ schemaVersion: 1, catalogs: {}, sheetSync: { googleSheetUrl: 'https://x', checklistByCatNo: [] } }).valid,
      false
    );
  });

  it('mints read_share tokens in /api/state, serves /api/share JSON & Markdown across any Origin, and strips covers/tokens', async () => {
    const env = makeEnv();
    const sessionJwt = await signToken({ purpose: 'session', sub: '12345', login: 'dopingus' }, TEST_JWT_SECRET, 3600);

    const payload = {
      schemaVersion: 1,
      updatedAt: 1700000000000,
      activeCatalogUrl: 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json',
      catalogs: {
        cd_hunt_osaka_0123abcd: {
          updatedAt: 1700000000000,
          checklist: { 'bof3-ost': true, 'slash-op': false },
          customCovers: { 'bof3-ost': { variants: [{ url: 'https://cover.example/a.jpg' }], selectedIndex: 0 } },
          viewMode: 'single'
        }
      }
    };

    const putRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }),
      env
    );
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.ok(putJson.shareToken);
    assert.equal(putJson.shareUrl, 'https://sync.example/api/share/' + putJson.shareToken);

    const getRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
      }),
      env
    );
    const getJson = await getRes.json();
    assert.ok(getJson.shareToken);
    assert.ok(getJson.shareUrl.startsWith('https://sync.example/api/share/'));

    // Public OPTIONS preflight on /api/share accepts any Origin (e.g. external AI/LLM agent)
    const preflight = await workerFetch(
      new Request('https://sync.example/api/share/' + getJson.shareToken, {
        method: 'OPTIONS',
        headers: { Origin: 'https://agent.example' }
      }),
      env
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    // Method not allowed on /api/share
    const postShare = await workerFetch(
      new Request('https://sync.example/api/share/' + getJson.shareToken, {
        method: 'POST',
        headers: { Origin: 'https://agent.example' }
      }),
      env
    );
    assert.equal(postShare.status, 405);

    // Valid GET /api/share/<token> JSON from external origin strips customCovers
    const shareJsonRes = await workerFetch(
      new Request(getJson.shareUrl, {
        headers: { Origin: 'https://agent.example' }
      }),
      env
    );
    assert.equal(shareJsonRes.status, 200);
    assert.equal(shareJsonRes.headers.get('access-control-allow-origin'), '*');
    const shareJson = await shareJsonRes.json();
    assert.deepEqual(shareJson.user, { login: 'dopingus' });
    assert.equal(shareJson.activeCatalogUrl, payload.activeCatalogUrl);
    assert.deepEqual(shareJson.catalogs.cd_hunt_osaka_0123abcd.checklist, { 'bof3-ost': true, 'slash-op': false });
    assert.equal(shareJson.catalogs.cd_hunt_osaka_0123abcd.customCovers, undefined);

    // Valid GET /api/share?token=<token>&format=markdown returns readable Markdown checklist
    const shareMdRes = await workerFetch(
      new Request('https://sync.example/api/share?token=' + encodeURIComponent(getJson.shareToken) + '&format=markdown'),
      env
    );
    assert.equal(shareMdRes.status, 200);
    assert.ok(shareMdRes.headers.get('content-type').includes('text/markdown'));
    const mdText = await shareMdRes.text();
    assert.ok(mdText.includes('# Disk Crate Live Status (@dopingus)'));
    assert.ok(mdText.includes('`bof3-ost`'));
    assert.equal(mdText.includes('slash-op'), false);

    // Rejects missing, tampered, and wrong-purpose (session) JWTs with 401
    assert.equal((await workerFetch(new Request('https://sync.example/api/share/bad-token'), env)).status, 401);
    assert.equal((await workerFetch(new Request('https://sync.example/api/share/' + sessionJwt), env)).status, 401);
  });

  it('signs RS256 Google OAuth assertions and batch-updates Column A of Google Sheets when GOOGLE_SERVICE_ACCOUNT_JSON is set', async () => {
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
    const pkcs8Buf = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    const pkcs8B64 = Buffer.from(pkcs8Buf).toString('base64');
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;

    const saJson = JSON.stringify({
      client_email: 'cd-hunt-bot@demo-project.iam.gserviceaccount.com',
      private_key: pem,
      token_uri: 'https://oauth.google.mock/token'
    });

    const sheetWrites = [];
    let capturedAssertion = null;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://oauth.google.mock/token') {
        const params = new URLSearchParams(String(init.body || ''));
        capturedAssertion = params.get('assertion');
        return new Response(JSON.stringify({ access_token: 'ya29.mock-sheet-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (u === 'https://sheets.google.mock/v4/spreadsheets/sheetXYZ123/values/A1:I500') {
        assert.equal(init.headers.Authorization, 'Bearer ya29.mock-sheet-token');
        return new Response(
          JSON.stringify({
            values: [
              ['CD Hunt Title'],
              ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number'],
              ['FALSE', 'Game', 'Capcom', 'Breath of Fire III OST', 'CPCA-1004'],
              ['TRUE', 'Anime', 'yama', 'slash', 'SRCL-12539 (通常盤)'],
              ['FALSE', 'Anime', 'Shiyui', 'Hollow', 'AICL-4670～4671'],
              ['FALSE', 'Seiyuu', 'Rico Sasaki', 'Start! (Skip AKCY-58073)', 'AKCY-58075 (Photobook)'],
              ['FALSE', 'J-Rock', 'AKFG', 'Sol-fa', 'KSCL-737']
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u === 'https://sheets.google.mock/v4/spreadsheets/sheetXYZ123/values:batchUpdate') {
        sheetWrites.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ totalUpdatedCells: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error('Unexpected Google API fetch: ' + u);
    };

    try {
      const env = makeEnv({
        GOOGLE_SERVICE_ACCOUNT_JSON: saJson,
        GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock'
      });

      const statusRes = await workerFetch(
        new Request('https://sync.example/api/status', { headers: { Origin: DEFAULT_ORIGIN } }),
        env
      );
      const statusJson = await statusRes.json();
      assert.deepEqual(statusJson.sheetSync, {
        configured: true,
        serviceAccountEmail: 'cd-hunt-bot@demo-project.iam.gserviceaccount.com',
        ownedSecondTab: true,
        huntAppend: true
      });

      const sessionJwt = await signToken({ purpose: 'session', sub: '12345', login: 'dopingus' }, TEST_JWT_SECRET, 3600);
      const putRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 1700000000000,
            activeCatalogUrl: 'https://docs.google.com/spreadsheets/d/sheetXYZ123/export?format=csv',
            catalogs: {
              cd_hunt_sheet_00112233: {
                updatedAt: 1700000000000,
                checklist: { 'sheet-cpca-1004': true },
                viewMode: 'grid'
              }
            },
            sheetSync: {
              googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetXYZ123/edit',
              checklistByCatNo: {
                'CPCA-1004': true,
                'SRCL-12539': false,
                'AICL-4670~4671': true,
                'AKCY-58075': false,
                'AKCY-58073': true,
                'KSCL-737': false
              }
            }
          })
        }),
        env
      );
      assert.equal(putRes.status, 200);
      const putBody = await putRes.json();
      assert.deepEqual(putBody.sheetSync, { ok: true, updatedRows: 3 });

      // Verify RS256 assertion signature against public key and ensure D1 stripped transient sheetSync
      assert.ok(capturedAssertion);
      const [h, p, s] = capturedAssertion.split('.');
      const verified = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        keyPair.publicKey,
        Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
        new TextEncoder().encode(h + '.' + p)
      );
      assert.equal(verified, true);
      const savedD1Json = JSON.parse(env.DB.userState.get('12345').state_json);
      assert.equal(savedD1Json.sheetSync, undefined);

      assert.equal(sheetWrites.length, 1);
      assert.equal(sheetWrites[0].valueInputOption, 'USER_ENTERED');
      assert.deepEqual(sheetWrites[0].data, [
        { range: 'A3', values: [['TRUE']] },
        { range: 'A4', values: [['FALSE']] },
        { range: 'A5', values: [['TRUE']] }
      ]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('resolves multi-tab gid titles when googleSheetUrl includes #gid=42 and scopes read/batchUpdate to that tab', async () => {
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
    const saJson = JSON.stringify({
      client_email: 'cd-hunt-bot@demo-project.iam.gserviceaccount.com',
      private_key: pem,
      token_uri: 'https://oauth.google.mock/token'
    });

    const requestedUrls = [];
    const sheetWrites = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u === 'https://oauth.google.mock/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.gid-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (u === 'https://sheets.google.mock/v4/spreadsheets/sheetMulti99?fields=sheets.properties(sheetId,title)') {
        return new Response(
          JSON.stringify({
            sheets: [
              { properties: { sheetId: 0, title: 'Default Tab' } },
              { properties: { sheetId: 42, title: 'Osaka Tab' } }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u === 'https://sheets.google.mock/v4/spreadsheets/sheetMulti99/values/' + encodeURIComponent("'Osaka Tab'!A1:I500")) {
        return new Response(
          JSON.stringify({
            values: [
              ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number'],
              ['FALSE', 'Game', 'Capcom', 'Breath of Fire III OST', 'CPCA-1004']
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u === 'https://sheets.google.mock/v4/spreadsheets/sheetMulti99/values:batchUpdate') {
        sheetWrites.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ totalUpdatedCells: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error('Unexpected fetch URL: ' + u);
    };

    try {
      const env = makeEnv({
        GOOGLE_SERVICE_ACCOUNT_JSON: saJson,
        GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock'
      });
      const sessionJwt = await signToken({ purpose: 'session', sub: '12345', login: 'dopingus' }, TEST_JWT_SECRET, 3600);
      const putRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 1700000000000,
            activeCatalogUrl: 'https://docs.google.com/spreadsheets/d/sheetMulti99/export?format=csv&gid=42',
            catalogs: {
              cd_hunt_sheet_00112233: {
                updatedAt: 1700000000000,
                checklist: { 'sheet-cpca-1004': true },
                viewMode: 'grid'
              }
            },
            sheetSync: {
              googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetMulti99/edit#gid=42',
              checklistByCatNo: { 'CPCA-1004': true }
            }
          })
        }),
        env
      );
      assert.equal(putRes.status, 200);
      const putBody = await putRes.json();
      assert.deepEqual(putBody.sheetSync, { ok: true, updatedRows: 1 });
      assert.ok(requestedUrls.includes('https://sheets.google.mock/v4/spreadsheets/sheetMulti99?fields=sheets.properties(sheetId,title)'));
      assert.deepEqual(sheetWrites[0].data, [{ range: "'Osaka Tab'!A2", values: [['TRUE']] }]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('validates collection batch payloads and rejects invalid auth/body/query states across /api/collection* endpoints', async () => {
    const { validateCollectionBatchPayload } = require('../worker/index.js');

    assert.equal(validateCollectionBatchPayload(null).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: 'bad' }).valid, false);
    assert.equal(
      validateCollectionBatchPayload({ items: new Array(101).fill({ id: 'a', clientUpdatedAt: 1, deletedAt: 1 }) }).valid,
      false
    );
    assert.equal(validateCollectionBatchPayload({ items: [null] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ id: 'bad id!', clientUpdatedAt: 1 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ id: 'ok-1', clientUpdatedAt: 0 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ id: 'ok-1', clientUpdatedAt: 1, deletedAt: -5 }] }).valid, false);

    const baseValid = { id: 'ok-1', artist: 'A', title: 'T', category: 'OST', catNo: 'C-1', clientUpdatedAt: 100 };
    assert.equal(validateCollectionBatchPayload({ items: [{ id: 'ok-1', clientUpdatedAt: 100 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, notes: 42 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, barcode: 123 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, barcode: '12' }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, mbid: 123 }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, mbid: 'not-uuid' }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, trackSource: 'invalid-src' }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, tracks: 'not-array' }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, tracks: [{ number: 1, title: '' }] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, customCovers: { variants: 'bad' } }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, customCovers: { variants: [{ url: '' }] } }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, selectedVariant: { url: '' } }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseValid, createdAt: -1 }] }).valid, false);
    assert.equal(
      validateCollectionBatchPayload({ items: [{ ...baseValid, notes: 'https://vgmdb.net/album/1' }] }).valid,
      false
    );

    const env = makeEnv();
    const sessionJwt = await signToken({ purpose: 'session', sub: '12345', login: 'alice' }, TEST_JWT_SECRET, 3600);
    const noDbEnv = makeEnv({ DB: null });

    // Unauthorized & missing DB guards across /api/collection*
    for (const [method, endpoint] of [
      ['GET', '/api/collection'],
      ['POST', '/api/collection/batch'],
      ['POST', '/api/collection/sheet-sync']
    ]) {
      const unauth = await workerFetch(new Request('https://sync.example' + endpoint, { method, headers: { Origin: DEFAULT_ORIGIN } }), env);
      assert.equal(unauth.status, 401);
      const noDb = await workerFetch(
        new Request('https://sync.example' + endpoint, {
          method,
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
        }),
        noDbEnv
      );
      assert.equal(noDb.status, 500);
    }

    // Invalid query/body errors
    const badLimit = await workerFetch(
      new Request('https://sync.example/api/collection?limit=0', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
      }),
      env
    );
    assert.equal(badLimit.status, 400);

    const badBatchJson = await workerFetch(
      new Request('https://sync.example/api/collection/batch', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: '{not json'
      }),
      env
    );
    assert.equal(badBatchJson.status, 400);

    const badBatchSchema = await workerFetch(
      new Request('https://sync.example/api/collection/batch', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({ items: [{ id: 'x', clientUpdatedAt: -1 }] })
      }),
      env
    );
    assert.equal(badBatchSchema.status, 400);

    const badSheetJson = await workerFetch(
      new Request('https://sync.example/api/collection/sheet-sync', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: '{bad'
      }),
      env
    );
    assert.equal(badSheetJson.status, 400);

    const badSheetUrl = await workerFetch(
      new Request('https://sync.example/api/collection/sheet-sync', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({ googleSheetUrl: 'https://example.com/not-a-sheet' })
      }),
      env
    );
    assert.equal(badSheetUrl.status, 400);
  });

  it('covers worker helpers, 405 routes, /api/share edge cases, non-batch D1 fallback, sheet-sync comparators, and Google API errors', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const {
      validateCollectionBatchPayload,
      extractSheetIdFromUrl,
      extractSheetGidFromUrl,
      parseGoogleServiceAccount
    } = require('../worker/index.js');

    // 1) Direct helper & default-argument branches
    const defaultTok = await signToken(null, TEST_JWT_SECRET);
    assert.ok(defaultTok.split('.').length === 3);
    assert.match(getUtcDateString(), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(getNextUtcMidnightIso(), /T00:00:00Z$/);
    assert.ok(getHourWindow() > 0);
    assert.equal(extractSheetIdFromUrl(null), null);
    assert.equal(extractSheetGidFromUrl(null), null);

    assert.equal(parseGoogleServiceAccount({ GOOGLE_SERVICE_ACCOUNT_JSON: '{bad' }), null);
    assert.equal(parseGoogleServiceAccount({ GOOGLE_SERVICE_ACCOUNT_JSON: { client_email: 123 } }), null);
    assert.deepEqual(
      parseGoogleServiceAccount({
        GOOGLE_SERVICE_ACCOUNT_JSON: { client_email: 'svc@test.iam.gserviceaccount.com', private_key: 'pem' }
      }),
      {
        clientEmail: 'svc@test.iam.gserviceaccount.com',
        privateKey: 'pem',
        tokenUri: 'https://oauth2.googleapis.com/token'
      }
    );

    const baseItem = { id: 'tr-1', artist: 'A', title: 'T', category: 'OST', catNo: 'C-1', clientUpdatedAt: 100 };
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [null] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [{ number: 0, title: 'T' }] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [{ number: 1, title: 'T', disc: 0 }] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [{ number: 1, title: 'T', mediaType: 'Tape' }] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [{ number: 1, title: 'T', durationMs: -1 }] }] }).valid, false);
    assert.equal(validateCollectionBatchPayload({ items: [{ ...baseItem, tracks: [{ number: 1, title: 'T', titleJa: 42 }] }] }).valid, false);

    // 2) Method Not Allowed (405), missing Origin allowed (!origin), invalid parsePositiveInt fallback
    const baseEnv = makeEnv({ DAILY_REQ_LIMIT: 'not-a-number' });
    const sessionJwt = await signToken({ purpose: 'session', sub: '555', login: 'bob' }, TEST_JWT_SECRET, 3600);
    const shareJwt = await signToken({ purpose: 'read_share', sub: '555', login: 'bob' }, TEST_JWT_SECRET, 3600);

    for (const [method, url] of [
      ['POST', 'https://sync.example/auth/login'],
      ['POST', 'https://sync.example/auth/callback'],
      ['POST', 'https://sync.example/api/status'],
      ['DELETE', 'https://sync.example/api/state'],
      ['POST', 'https://sync.example/api/collection'],
      ['GET', 'https://sync.example/api/collection/batch'],
      ['GET', 'https://sync.example/api/collection/sheet-sync'],
      ['POST', 'https://sync.example/api/share/tok']
    ]) {
      const res = await workerFetch(new Request(url, { method }), baseEnv);
      assert.equal(res.status, 405, `Expected 405 for ${method} ${url}`);
    }

    // 3) SQLite-backed D1 WITHOUT .batch() + /api/share edge cases + comparator tie-breakers
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'schema.sql'), 'utf8'));
    const noBatchDb = {
      prepare(sql) {
        const stmt = sqlite.prepare(sql);
        return {
          bind(...params) {
            return {
              async first() {
                const row = stmt.get(...params);
                return row === undefined ? null : row;
              },
              async all() {
                return { results: stmt.all(...params), success: true };
              },
              async run() {
                const info = stmt.run(...params);
                return { success: true, meta: { changes: Number(info.changes) || 0 } };
              }
            };
          }
        };
      }
    };

    try {
      const dbEnv = makeEnv({ DB: noBatchDb });

      // Invalid percent-encoded share token (L1856 catch -> 401) & missing token & missing DB (500)
      assert.equal((await workerFetch(new Request('https://sync.example/api/share/%E0%A4%A'), dbEnv)).status, 401);
      assert.equal((await workerFetch(new Request('https://sync.example/api/share'), dbEnv)).status, 401);
      assert.equal((await workerFetch(new Request('https://sync.example/api/share/' + shareJwt), makeEnv({ DB: null }))).status, 500);

      // Duplicate IDs within one batch (older overwrites skipped, newer kept) + non-batch sequential .run()
      const batchRes1 = await workerFetch(
        new Request('https://sync.example/api/collection/batch', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
          body: JSON.stringify({
            items: [
              { id: 'dup-id', artist: 'Artist', title: 'Alpha', category: 'Anime', catNo: 'ANM-1', clientUpdatedAt: 200 },
              { id: 'dup-id', artist: 'Artist', title: 'Stale', category: 'Anime', catNo: 'ANM-1', clientUpdatedAt: 100 },
              { id: 'dup-id', artist: 'Artist', title: 'Newest', category: 'Anime', catNo: 'ANM-1', clientUpdatedAt: 300 },
              {
                id: 'multi-1',
                artist: 'Artist',
                artistJa: 'アーティスト',
                title: 'Alpha',
                titleJa: 'アルファ',
                editionLabel: 'Limited',
                category: 'Anime',
                catNo: 'ANM-0',
                clientUpdatedAt: 350,
                tracks: [
                  { disc: 1, number: 1, title: 'Intro', durationMs: 1000, mediaType: 'CD' },
                  { disc: 2, number: 1, title: 'Encore', titleJa: 'アンコール', durationMs: 2000, mediaType: 'CD' }
                ]
              },
              {
                id: 'cmp-2',
                artist: 'Artist (アーティスト)',
                artistJa: 'アーティスト',
                title: 'Beta (ベータ)',
                titleJa: 'ベータ',
                category: 'Game',
                catNo: 'GM-2',
                clientUpdatedAt: 360
              },
              {
                id: 'cmp-3',
                artist: 'Artist',
                title: 'Alpha',
                category: 'Anime',
                catNo: 'ANM-2',
                clientUpdatedAt: 370
              }
            ]
          })
        }),
        dbEnv
      );
      assert.equal(batchRes1.status, 200);
      const batchJson1 = await batchRes1.json();
      assert.equal(batchJson1.accepted.length, 4);

      // Insert a user_state with invalid catalog prefix + acquired Hunt IDs, plus one corrupt JSON owned row for L537 catch
      sqlite.prepare(
        'INSERT INTO user_state (github_id, github_login, state_json, updated_at, hour_window, hour_writes) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        '555',
        'bob',
        JSON.stringify({
          schemaVersion: 1,
          catalogs: {
            'bad prefix!': { checklist: {} },
            cd_hunt_catalog_12345678: { updatedAt: 500, checklist: { 'h-1': true, 'h-2': false } }
          }
        }),
        500,
        getHourWindow(),
        1
      );
      sqlite.prepare(
        'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, NULL, ?)'
      ).run('555', 'corrupt-json-row', '{not-json', 400, 99);

      const shareMdRes = await workerFetch(
        new Request('https://sync.example/api/share/' + shareJwt + '?format=markdown&include=all'),
        dbEnv
      );
      assert.equal(shareMdRes.status, 200);
      const mdText = await shareMdRes.text();
      assert.match(mdText, /`h-1`/);
      assert.match(mdText, /D2-1\. Encore/);
      assert.match(mdText, /アーティスト/);

      const shareJsonColRes = await workerFetch(
        new Request('https://sync.example/api/share/' + shareJwt + '?include=collection'),
        dbEnv
      );
      assert.equal(shareJsonColRes.status, 200);
      assert.ok((await shareJsonColRes.json()).collection.count >= 4);

      // 4) Google Service Account error paths (bad PEM, OAuth !ok, OAuth missing token, invalid sheet url, empty checklist, clear !ok / write !ok)
      const prevFetch = globalThis.fetch;
      try {
        // Bad PEM (L663) & invalid sheet URL in PUT /api/state (L752) & empty checklist (L763)
        const badPemEnv = makeEnv({
          DB: noBatchDb,
          GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: 'bot@demo.iam.gserviceaccount.com',
            private_key: '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----',
            token_uri: 'https://oauth.google.mock/token'
          })
        });
        const badUrlSyncRes = await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({
              schemaVersion: 1,
              updatedAt: 1700000000000,
              catalogs: {},
              sheetSync: { googleSheetUrl: 'https://example.com/nope', checklistByCatNo: { 'C-1': true } }
            })
          }),
          badPemEnv
        );
        assert.equal(badUrlSyncRes.status, 200);

        const emptyListSyncRes = await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({
              schemaVersion: 1,
              updatedAt: 1700000000001,
              catalogs: {},
              sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit', checklistByCatNo: {} }
            })
          }),
          badPemEnv
        );
        assert.equal(emptyListSyncRes.status, 200);

        const keyPair = await crypto.subtle.generateKey(
          { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
          true,
          ['sign', 'verify']
        );
        const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
        const realPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
        const validSaEnv = makeEnv({
          DB: noBatchDb,
          GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock',
          GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: 'bot@demo.iam.gserviceaccount.com',
            private_key: realPem,
            token_uri: 'https://oauth.google.mock/token'
          })
        });

        // badPem fails at importPkcs8PrivateKey (caught gracefully in syncChecklistToGoogleSheet)
        globalThis.fetch = async () => new Response('unused', { status: 500 });
        const badPemSheetRes = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit' })
          }),
          badPemEnv
        );
        assert.equal(badPemSheetRes.status, 502);
        assert.equal((await badPemSheetRes.json()).ok, false);

        // OAuth HTTP 500 (L707)
        globalThis.fetch = async () => new Response('oauth down', { status: 500 });
        const oauthFailRes = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit' })
          }),
          validSaEnv
        );
        assert.equal(oauthFailRes.status, 502);
        const oauthFailBody = await oauthFailRes.json();
        assert.equal(oauthFailBody.ok, false);
        assert.match(String(oauthFailBody.reason || oauthFailBody.error || ''), /OAuth|500|failed/i);

        // OAuth 200 missing access_token (L711)
        globalThis.fetch = async () => new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 });
        const missingTokRes = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit' })
          }),
          validSaEnv
        );
        assert.equal(missingTokRes.status, 502);
        assert.equal((await missingTokRes.json()).ok, false);

        // Good OAuth + multi-tab gid + comparator sort + clear/batchUpdate write OK & !writeRes.ok (L845, L1534-1556, L1643-1675)
        let sheetWriteShouldFail = true;
        globalThis.fetch = async (u, init = {}) => {
          const urlStr = String(u);
          if (urlStr === 'https://oauth.google.mock/token') {
            return new Response(JSON.stringify({ access_token: 'ya29.tok' }), { status: 200 });
          }
          if (urlStr.includes('fields=sheets.properties')) {
            return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'OwnedTab' } }] }), { status: 200 });
          }
          if (urlStr.includes('/values/') && String(init.method || 'GET').toUpperCase() === 'GET') {
            const values = urlStr.includes('A1:I500')
              ? [['Got it?', 'Cat', 'Art', 'Title', 'CatNo'], ['FALSE', 'Anime', 'Artist', 'T', 'ANM-1']]
              : [['Catalog Number', 'Edition', 'Category']];
            return new Response(JSON.stringify({ values }), { status: 200 });
          }
          if (urlStr.includes('values:batchUpdate')) {
            return new Response('write err', { status: 500 });
          }
          if (urlStr.includes(':clear')) {
            return new Response('{}', { status: 200 });
          }
          if (sheetWriteShouldFail) {
            return new Response('put err', { status: 502 });
          }
          return new Response(JSON.stringify({ updatedRows: 5 }), { status: 200 });
        };

        // Hunt PUT /api/state where values:batchUpdate returns !writeRes.ok (L845)
        const stateWriteFail = await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({
              schemaVersion: 1,
              updatedAt: 1700000000002,
              catalogs: {},
              sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit', checklistByCatNo: { 'ANM-1': true } }
            })
          }),
          validSaEnv
        );
        assert.equal(stateWriteFail.status, 200);

        // Collection sheet-sync with gid=77 (clear ok, PUT !ok -> error caught), then PUT ok (exercises full buildOwnedSheetRowsForWorker)
        const colWriteFail = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit#gid=77' })
          }),
          validSaEnv
        );
        assert.equal(colWriteFail.status, 502);
        assert.equal((await colWriteFail.json()).ok, false);

        sheetWriteShouldFail = false;
        const colWriteOk = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit#gid=77' })
          }),
          validSaEnv
        );
        assert.equal((await colWriteOk.json()).ok, true);
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      sqlite.close();
    }
  });
});
