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

describe('Worker Branch Sweeps, Hunt Sheet Append & Owned 2nd Tab Auto-Sync', () => {
  it('sweeps remaining worker/index.js branch paths across queryAllRows, /api/share, /api/collection, and sheet-sync', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const { validateCollectionBatchPayload } = require('../worker/index.js');

    assert.ok(getAllowedOrigins({ ALLOWED_ORIGINS: '' }).length > 0);
    assert.equal(await verifyToken('', TEST_JWT_SECRET), null);
    assert.equal(
      validateCollectionBatchPayload({
        items: [{ id: 'p-1', artist: 'A', title: 'T', category: 'OST', catNo: 'P-1', clientUpdatedAt: 100, tracks: [{ number: 1, title: 'https://vgmdb.net/album/1' }] }]
      }).valid,
      false
    );

    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'schema.sql'), 'utf8'));
    const sqliteDb = {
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
      const env = makeEnv({ DB: sqliteDb });
      const freshJwt = await signToken({ purpose: 'session', sub: '999', login: 'fresh' }, TEST_JWT_SECRET, 3600);
      const freshGetCol = await workerFetch(
        new Request('https://sync.example/api/collection', { headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + freshJwt } }),
        env
      );
      assert.equal(freshGetCol.status, 200);
      assert.equal((await freshGetCol.json()).latestSeq, 0);

      // Corrupt user_state.state_json + empty collection + empty login & missing updatedAt/checklist
      sqlite.prepare(
        'INSERT INTO user_state (github_id, github_login, state_json, updated_at, hour_window, hour_writes) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('999', '', '{corrupt-state-json', 100, getHourWindow(), 1);

      const corruptShareTok = await signToken({ purpose: 'read_share', sub: '999', login: '' }, TEST_JWT_SECRET, 3600);
      const corruptShareMd = await workerFetch(
        new Request('https://sync.example/api/share/' + corruptShareTok + '?format=markdown&include=all'),
        env
      );
      assert.equal(corruptShareMd.status, 200);
      const corruptMdText = await corruptShareMd.text();
      assert.match(corruptMdText, /No synced owned releases yet/);

      sqlite.prepare(
        'INSERT INTO user_state (github_id, github_login, state_json, updated_at, hour_window, hour_writes) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('888', '', JSON.stringify({ catalogs: { cd_hunt_empty_00001111: { checklist: 'bad' } } }), 0, getHourWindow(), 1);
      const emptyChecklistTok = await signToken({ purpose: 'read_share', sub: '888', login: '' }, TEST_JWT_SECRET, 3600);
      const emptyChecklistMd = await workerFetch(
        new Request('https://sync.example/api/share/' + emptyChecklistTok + '?format=markdown'),
        env
      );
      assert.equal(emptyChecklistMd.status, 200);
      assert.match(await emptyChecklistMd.text(), /Acquired IDs.*_None_/);

      // queryAllRows variants: raw array, object w/o .results, and stmt without .all() returning single / null
      for (const variant of ['raw-array', 'empty-obj', 'first-row', 'first-null']) {
        const mockQueryDb = {
          prepare(sql) {
            const norm = sql.replace(/\s+/g, ' ').trim();
            return {
              bind() {
                if (norm.includes('FROM owned_releases')) {
                  if (variant === 'raw-array') return { async all() { return []; } };
                  if (variant === 'empty-obj') return { async all() { return {}; } };
                  if (variant === 'first-row') {
                    return {
                      async first() {
                        return { release_id: 'r-1', data_json: JSON.stringify({ id: 'r-1', artist: 'A', title: 'T', category: 'OST', catNo: 'C-1' }), client_updated_at: 10, deleted_at: null, sync_seq: 1 };
                      }
                    };
                  }
                  return { async first() { return null; } };
                }
                if (norm.startsWith('INSERT INTO daily_usage')) {
                  return { async run() { return { success: true }; } };
                }
                return { async first() { return null; }, async run() { return { success: true }; } };
              }
            };
          }
        };
        const qRes = await workerFetch(
          new Request('https://sync.example/api/collection', { headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + freshJwt } }),
          makeEnv({ DB: mockQueryDb })
        );
        assert.equal(qRes.status, 200);
      }

      // Sheet comparator with empty/tied fields + resolveSheetTabInfo { sheets: null } + Hunt sheetSync { values: [null, ['', '']] }
      sqlite.prepare(
        'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, NULL, ?)'
      ).run('777', 'cmp-empty-1', JSON.stringify({ id: 'cmp-empty-1', clientUpdatedAt: 10 }), 10, 1);
      sqlite.prepare(
        'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, NULL, ?)'
      ).run('777', 'cmp-tie-1', JSON.stringify({ id: 'cmp-tie-1', category: 'C', artist: 'AA', title: 'T', catNo: 'X-2', clientUpdatedAt: 15 }), 15, 2);
      sqlite.prepare(
        'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, NULL, ?)'
      ).run('777', 'cmp-tie-2', JSON.stringify({ id: 'cmp-tie-2', category: 'C', artist: 'AA', title: 'T', catNo: 'X-1', clientUpdatedAt: 20 }), 20, 3);
      sqlite.prepare(
        'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, NULL, ?)'
      ).run('777', 'cmp-art', JSON.stringify({ id: 'cmp-art', category: 'C', artist: 'BB', title: 'T', catNo: 'B-1', clientUpdatedAt: 25 }), 25, 4);

      const cmpJwt = await signToken({ purpose: 'session', sub: '777', login: 'cmpuser' }, TEST_JWT_SECRET, 3600);
      const keyPair = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify']
      );
      const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
      const realPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
      const prevFetch = globalThis.fetch;
      try {
        globalThis.fetch = async (u) => {
          const s = String(u);
          if (s === 'https://oauth.google.mock/token') return new Response(JSON.stringify({ access_token: 'ya29.ok' }), { status: 200 });
          if (s.includes('fields=sheets.properties')) return new Response(JSON.stringify({ sheets: null }), { status: 200 });
          if (s.includes('/values/A1:I500')) return new Response(JSON.stringify({ values: [null, ['', '']] }), { status: 200 });
          if (s.includes(':clear') || s.includes('/values/')) return new Response('{}', { status: 200 });
          return new Response('{}', { status: 200 });
        };
        const saEnv = makeEnv({
          DB: sqliteDb,
          GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock',
          GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: 'bot@demo.iam.gserviceaccount.com',
            private_key: realPem,
            token_uri: 'https://oauth.google.mock/token'
          })
        });

        const colSyncNoTab = await workerFetch(
          new Request('https://sync.example/api/collection/sheet-sync', {
            method: 'POST',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + cmpJwt },
            body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit#gid=77' })
          }),
          saEnv
        );
        assert.equal((await colSyncNoTab.json()).ok, true);

        const stateEmptySheetVals = await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + cmpJwt },
            body: JSON.stringify({
              schemaVersion: 1,
              updatedAt: 1700000000100,
              catalogs: {},
              sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit', checklistByCatNo: { 'C-1': true } }
            })
          }),
          saEnv
        );
        assert.equal(stateEmptySheetVals.status, 200);
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      sqlite.close();
    }
  });

  it('covers remaining worker/index.js default-base, null-column, comparator, and method/origin branches', async () => {
    const crypto = require('node:crypto');
    const {
      extractSheetIdFromUrl,
      extractSheetGidFromUrl,
      parseGoogleServiceAccount
    } = require('../worker/index.js');

    // Default arguments & invalid env limits
    assert.ok(getUtcDateString().length === 10);
    assert.ok(getNextUtcMidnightIso().endsWith('T00:00:00Z'));
    assert.ok((await signToken({}, TEST_JWT_SECRET)).split('.').length === 3);
    assert.ok(getAllowedOrigins({ ALLOWED_ORIGINS: ' , ' }).length > 0);
    assert.equal(extractSheetIdFromUrl(''), null);
    assert.equal(extractSheetGidFromUrl(''), null);
    assert.equal(parseGoogleServiceAccount(null), null);

    // /auth/login without redirect param + request without Origin and empty method
    const env0 = makeEnv({ DAILY_REQ_LIMIT: '0' });
    const loginNoRedirect = await workerFetch(new Request('https://sync.example/auth/login'), env0);
    assert.equal(loginNoRedirect.status, 302);
    const noMethodStatus = await workerFetch(
      { method: '', url: 'https://sync.example/api/status', headers: new Headers() },
      env0
    );
    assert.equal(noMethodStatus.status, 200);

    // DB: null usage fallback & non-object state checklist / empty catalogs
    const noDbStatus = await workerFetch(new Request('https://sync.example/api/status'), makeEnv({ DB: null }));
    assert.equal(noDbStatus.status, 200);

    const sessionJwt = await signToken({ purpose: 'session', sub: '888', login: 'zoe' }, TEST_JWT_SECRET, 3600);
    // D1 stub returning null numeric fields (req_count: null, client_updated_at: null, sync_seq: null, next_seq: null)
    const nullColDb = {
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
      prepare(sql) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM daily_usage')) return { req_count: null, write_count: null };
                if (sql.includes('FROM user_collection_sync')) return { next_seq: null };
                return null;
              },
              async all() {
                if (sql.includes('release_id')) {
                  return {
                    results: [{
                      release_id: 'r1',
                      data_json: JSON.stringify({ id: 'r1', artist: 'A', title: 'T', category: 'C', catNo: 'C-1' }),
                      client_updated_at: null,
                      deleted_at: null,
                      sync_seq: null
                    }],
                    success: true
                  };
                }
                return { results: [], success: true };
              },
              async run() { return { success: true, meta: { changes: 1 } }; }
            };
          }
        };
      }
    };
    const nullDbEnv = makeEnv({ DB: nullColDb });
    assert.equal((await workerFetch(new Request('https://sync.example/api/status'), nullDbEnv)).status, 200);
    const nullColGet = await workerFetch(
      new Request('https://sync.example/api/collection?since=0', { headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt } }),
      nullDbEnv
    );
    assert.equal(nullColGet.headers.get('Cache-Control'), 'no-store');
    assert.equal(nullColGet.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(nullColGet.headers.get('Referrer-Policy'), 'no-referrer');
    const nullColBody = await nullColGet.json();
    assert.equal(nullColBody.items[0].syncSeq, 0);
    assert.equal(nullColBody.items[0].clientUpdatedAt, 0);

    const nullBatchPost = await workerFetch(
      new Request('https://sync.example/api/collection/batch', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({ items: [{ id: 'b1', artist: 'A', title: 'T', category: 'C', catNo: 'B-1', clientUpdatedAt: 10 }] })
      }),
      nullDbEnv
    );
    assert.equal(nullBatchPost.status, 200);
    assert.equal(nullBatchPost.headers.get('Cache-Control'), 'no-store');
    assert.equal(nullBatchPost.headers.get('X-Content-Type-Options'), 'nosniff');

    // PUT /api/state with non-object checklist & empty catalogs
    const nonObjCheckPut = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({
          schemaVersion: 1,
          updatedAt: 100,
          catalogs: { cd_hunt_x_11223344: { updatedAt: 100, checklist: 'bad' } }
        })
      }),
      nullDbEnv
    );
    assert.equal(nonObjCheckPut.status, 400);

    const badSheetUrlType = await workerFetch(
      new Request('https://sync.example/api/collection/sheet-sync', {
        method: 'POST',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({ googleSheetUrl: 123 })
      }),
      nullDbEnv
    );
    assert.equal(badSheetUrlType.status, 400);
    assert.equal(badSheetUrlType.headers.get('Cache-Control'), 'no-store');
    assert.equal(badSheetUrlType.headers.get('X-Content-Type-Options'), 'nosniff');

    // OAuth callback with missing avatar_url and omitted APP_REDIRECT_URL + Sheets default API URL & write OK + comparator ties
    const keyPair = await crypto.webcrypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const pkcs8B64 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
    const prevFetch = globalThis.fetch;
    try {
      const stateTok = await signToken({ purpose: 'oauth_state' }, TEST_JWT_SECRET, 300);
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gh_tok' }), { status: 200 });
        }
        if (s.includes('api.github.com/user')) {
          return new Response(JSON.stringify({ id: 99, login: 'noavatar' }), { status: 200 });
        }
        if (s.includes('oauth.google.mock/token')) {
          return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        }
        if (s.includes('values:batchUpdate')) {
          return new Response(JSON.stringify({ totalUpdatedCells: 1 }), { status: 200 });
        }
        if (s.includes('/values/')) {
          const values = s.includes('A1:I500')
            ? [['Got it?', 'Cat', 'Art', 'Title', 'Cat'], ['FALSE', 'OST', 'Art', 'Ttl', 'C-1']]
            : [['Catalog Number', 'Edition', 'Category']];
          return new Response(JSON.stringify({ values }), { status: 200 });
        }
        if (s.includes(':clear')) {
          return new Response('{}', { status: 200 });
        }
        return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Tab0' } }], updatedRows: 2 }), { status: 200 });
      };

      const noRedirectEnv = makeEnv({
        APP_REDIRECT_URL: undefined,
        GOOGLE_SHEETS_API_BASE_URL: undefined,
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'bot@demo.iam.gserviceaccount.com',
          private_key: pem,
          token_uri: 'https://oauth.google.mock/token'
        })
      });
      const cbRes = await workerFetch(
        new Request(`https://sync.example/auth/callback?code=c1&state=${encodeURIComponent(stateTok)}`),
        noRedirectEnv
      );
      assert.equal(cbRes.status, 302);

      // PUT /api/state sheetSync with valid write OK (200) and empty catNo key ''
      const okSheetState = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 200,
            catalogs: {},
            sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit', checklistByCatNo: { '': true, 'C-1': true } }
          })
        }),
        noRedirectEnv
      );
      assert.equal(okSheetState.status, 200);

      // Owned sheet sync with tie-breaking artist / title / catNo & artistJa already in artist
      const tieDb = {
        prepare() {
          return {
            bind() {
              return {
                async first() { return null; },
                async all() {
                  return {
                    results: [
                      { release_id: 't1', data_json: JSON.stringify({ id: 't1', category: 'OST', artist: 'Band (バンド)', artistJa: 'バンド', title: 'Same', catNo: 'Z-2' }), client_updated_at: 1, deleted_at: null, sync_seq: 1 },
                      { release_id: 't2', data_json: JSON.stringify({ id: 't2', category: 'OST', artist: 'Band (バンド)', artistJa: 'バンド', title: 'Same', catNo: 'A-1' }), client_updated_at: 2, deleted_at: null, sync_seq: 2 },
                      { release_id: 't3', data_json: JSON.stringify({ id: 't3', category: 'OST', artist: 'Alpha', title: 'Beta', catNo: 'B-1' }), client_updated_at: 3, deleted_at: null, sync_seq: 3 }
                    ],
                    success: true
                  };
                },
                async run() { return { success: true, meta: { changes: 0 } }; }
              };
            }
          };
        }
      };
      const tieRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit' })
        }),
        Object.assign({}, noRedirectEnv, { DB: tieDb })
      );
      assert.equal(tieRes.status, 200);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('covers final worker/index.js empty Sheets values, batchUpdate errors, and sparse sort fields', async () => {
    const crypto = require('node:crypto');
    const noHdrRes = await workerFetch(new Request('https://sync.example/api/status'), makeEnv());
    assert.equal(noHdrRes.status, 200);

    const sparseJwt = await signToken({ purpose: 'session', sub: '901', login: 'sparse' }, TEST_JWT_SECRET, 3600);
    const keyPair = await crypto.webcrypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const pkcs8B64 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;

    const sparseDb = {
      prepare() {
        return {
          bind() {
            return {
              async first() { return null; },
              async all() {
                return {
                  results: [
                    { release_id: 's1', data_json: JSON.stringify({ id: 's1', category: 'OST' }), client_updated_at: 1, deleted_at: null, sync_seq: 1 },
                    { release_id: 's2', data_json: JSON.stringify({ id: 's2', category: 'OST', artist: 'B', title: 'T', catNo: 'C-2' }), client_updated_at: 2, deleted_at: null, sync_seq: 2 },
                    { release_id: 's3', data_json: JSON.stringify({ id: 's3', category: 'OST', artist: 'B', title: 'T', artistJa: 'ビー' }), client_updated_at: 3, deleted_at: null, sync_seq: 3 },
                    { release_id: 's4', data_json: JSON.stringify({ id: 's4', category: 'OST', artist: 'B' }), client_updated_at: 4, deleted_at: null, sync_seq: 4 }
                  ],
                  success: true
                };
              },
              async run() { return { success: true, meta: { changes: 0 } }; }
            };
          }
        };
      }
    };

    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s.includes('oauth.google.mock/token')) return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        if (s.includes('sheetFail') && s.includes('/values:batchUpdate')) return new Response('boom', { status: 500 });
        if (s.includes('sheetFail') && s.includes('/values/')) {
          return new Response(JSON.stringify({
            values: [
              ['Got it?', 'Cat', 'Artist', 'Title', 'Catalog Number'],
              ['FALSE', 'OST', 'Art', 'Tit', 'YY-9999~3'],
              ['FALSE', 'OST', 'Art', 'Tit', 'ZZ-9999 AB-1000~2']
            ]
          }), { status: 200 });
        }
        if (s.includes('/values/')) return new Response(JSON.stringify({}), { status: 200 }); // no .values -> L792
        return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'T' } }], updatedRows: 1 }), { status: 200 });
      };

      const env = makeEnv({
        DB: sparseDb,
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'bot@demo.iam.gserviceaccount.com',
          private_key: pem,
          token_uri: 'https://oauth.google.mock/token'
        })
      });

      // PUT /api/state with empty catalog entry missing checklist (L928) and sheetSync hitting {} values (L792)
      const putRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sparseJwt },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 100,
            catalogs: { cd_hunt_a_11223344: { updatedAt: 100 } },
            sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit', checklistByCatNo: { 'AB-1000': true } }
          })
        }),
        env
      );
      assert.equal(putRes.status, 200);

      // PUT /api/state triggering failing Google Sheets batchUpdate (L845)
      const failPutRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sparseJwt },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 101,
            catalogs: { cd_hunt_a_11223344: { updatedAt: 101 } },
            sheetSync: { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetFail/edit', checklistByCatNo: { 'AB-1000': true } }
          })
        }),
        env
      );
      assert.equal(failPutRes.status, 200);
      const failPutBody = await failPutRes.json();
      assert.equal(failPutBody.sheetSync.ok, false);
      assert.match(failPutBody.sheetSync.error, /batchUpdate failed \(HTTP 500\)/i);

      // Owned sheet sync sorting item missing artist/title/catNo vs item with artist/title/catNo (L1537, L1539, L1541, L1546)
      const colSyncRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sparseJwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetAbc/edit' })
        }),
        env
      );
      assert.equal(colSyncRes.status, 200);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('validates huntAdditions, appends Hunt items via /api/hunt/sheet-append, and merges _hunt_additions_v1 in sync.js', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const syncMod = require('../js/sync.js');
    const storageMod = require('../js/storage.js');

    // 1) validateSyncPayload huntAdditions branches
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: 'bad' } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: new Array(201).fill({ id: 'x', artist: 'A', title: 'T' }) } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [null] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: '', artist: 'A', title: 'T' }] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', filing: 'https://vgmdb.net/album/1' }] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', regCatNo: 'ABCD-1' }] } } })).valid,
      true
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', regCatNo: 123 }] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', addedAt: -5 }] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', tracks: [{ number: 0, title: '' }] }] } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_a_11223344: { updatedAt: 1, huntAdditions: [{ id: 'h-1', artist: 'A', title: 'T', addedAt: 10, tracks: [{ number: 1, title: 'S1' }] }] } } })).valid,
      true
    );

    // 2) sync.js _hunt_additions_v1 normalization, merge & storage helpers
    assert.deepEqual(syncMod.normalizeHuntAdditions('bad'), []);
    const dupNorm = syncMod.normalizeHuntAdditions([
      { id: 'h-1', artist: 'A', title: 'T', regCatNo: 'DUP-1', barcode: '4900000123456', category: ' ', filing: 'F1', priority: 'High', price: '¥500', kana: 'ア' },
      { id: 'h-2', artist: 'B', title: 'T2', regCatNo: 'DUP-1', barcode: '4900000999999' },
      { id: 'h-3', artist: 'C', title: 'T3', regCatNo: 'UNQ-3', barcode: '4900000123456' }
    ]);
    assert.equal(dupNorm.length, 1);
    assert.equal(dupNorm[0].category, 'Uncategorized');
    assert.equal(dupNorm[0].filing, 'F1');
    const mergedAdds = syncMod.mergeCatalogState(
      { updatedAt: 100, checklist: {}, huntAdditions: [{ id: 'h-local', artist: 'Art1', title: 'Title1', regCatNo: 'CAT-1', addedAt: 10 }] },
      { updatedAt: 200, checklist: {}, huntAdditions: [{ id: 'h-cloud', artist: 'Art2', title: 'Title2', regCatNo: 'CAT-2', addedAt: 20 }, { id: 'h-local', artist: 'Art1', title: 'Title1 New', regCatNo: 'CAT-1', addedAt: 30 }] }
    );
    assert.equal(mergedAdds.huntAdditions.length, 2);
    assert.equal(mergedAdds.huntAdditions.find((x) => x.id === 'h-local').title, 'Title1 New');

    const mem = new Map();
    let activeCatUrl = 'https://example.com/cat.json';
    const mockStorage = {
      safeGetItem: (k) => (mem.has(k) ? mem.get(k) : null),
      safeSetItem: (k, v) => mem.set(k, String(v)),
      safeRemoveItem: (k) => mem.delete(k),
      getActiveCatalogUrl: () => activeCatUrl,
      setActiveCatalogUrl: (u) => { activeCatUrl = u; }
    };
    const prefix = 'cd_hunt_test_01234567';
    const keys = storageMod.getStorageKeys(prefix);
    assert.ok(keys.huntAdditionsKey.endsWith('_hunt_additions_v1'));
    const emptyPayload = syncMod.buildLocalSyncPayload(mockStorage, null, prefix, {}, 100);
    assert.equal(emptyPayload.catalogs[prefix].huntAdditions, undefined);

    syncMod.markPrefixUpdated(mockStorage, prefix, 150);
    mockStorage.safeSetItem(keys.huntAdditionsKey, '{bad');
    const checklistOnlyPayload = syncMod.buildLocalSyncPayload(
      mockStorage,
      null,
      prefix,
      { acquiredMap: { a: true } },
      200
    );
    assert.equal(checklistOnlyPayload.catalogs[prefix].huntAdditions, undefined);
    mockStorage.safeRemoveItem(keys.huntAdditionsKey);

    syncMod.applySyncedStateToStorage(mockStorage, {
      schemaVersion: 1,
      updatedAt: 500,
      catalogs: {
        [prefix]: {
          updatedAt: 500,
          checklist: {},
          huntAdditions: [{ id: 'h-synced', artist: 'SyncArt', title: 'SyncTitle', regCatNo: 'SYN-1' }]
        }
      }
    });
    const populatedPayload = syncMod.buildLocalSyncPayload(mockStorage, null, prefix, {}, 600);
    assert.equal(populatedPayload.catalogs[prefix].huntAdditions.length, 1);
    assert.equal(populatedPayload.catalogs[prefix].huntAdditions[0].id, 'h-synced');

    // 3) POST /api/hunt/sheet-append worker branches backed by real SQLite schema
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'schema.sql'), 'utf8'));
    const sqliteDb = {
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

    const env = makeEnv({ DB: sqliteDb });
    const jwt = await signToken({ purpose: 'session', sub: '12345', login: 'alice' }, TEST_JWT_SECRET, 3600);
    const prevFetch = globalThis.fetch;

    try {
      const huntBadMethod = await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'GET', headers: { Origin: DEFAULT_ORIGIN } }), env);
      assert.equal(huntBadMethod.status, 405);
      assert.equal(huntBadMethod.headers.get('Cache-Control'), 'no-store');
      assert.equal(huntBadMethod.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN } }), env)).status, 401);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt } }), makeEnv({ DB: null }))).status, 500);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt } }), makeEnv({ DB: sqliteDb, PAUSE_SYNC: 'true' }))).status, 503);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: '{bad' }), env)).status, 400);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://bad.example/s', item: { artist: 'A', title: 'T' } }) }), env)).status, 400);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit', item: { artist: '', title: '' } }) }), env)).status, 400);
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit', item: { artist: 'A', title: 'T', filing: 'https://vgmdb.net/album/1' } }) }), env)).status, 400);

      // Unconfigured service account skips cleanly
      const unconfRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit',
            item: { artist: 'A', title: 'T', regCatNo: 'NEW-1' }
          })
        }),
        env
      );
      assert.equal(unconfRes.status, 200);
      assert.equal((await unconfRes.json()).reason, 'service_account_not_configured');

      const keyPair = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify']
      );
      const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
      const realPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;

      const appendedBodies = [];
      let forceAppendFail = false;
      let forceOAuthFail = false;
      globalThis.fetch = async (u, init = {}) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') {
          if (forceOAuthFail) return new Response('oauth err', { status: 500 });
          return new Response(JSON.stringify({ access_token: 'g_hunt_tok' }), { status: 200 });
        }
        if (s.includes('fields=sheets.properties')) {
          return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'HuntTab' } }] }), { status: 200 });
        }
        if (s.includes('/values/') && String(init.method || 'GET').toUpperCase() === 'GET') {
          return new Response(
            JSON.stringify({
              values: [
                ['Got it?', 'Aisle / Category', 'Artist / Franchise', 'Title / Release Details', 'Catalog Number'],
                ['FALSE', 'J-Rock', 'AKFG', 'Sol-fa', 'KSCL-737']
              ]
            }),
            { status: 200 }
          );
        }
        if (s.includes(':append')) {
          if (forceAppendFail) return new Response('append boom', { status: 502 });
          appendedBodies.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ updates: { updatedRows: 1 } }), { status: 200 });
        }
        throw new Error('Unexpected fetch in hunt sheet append test: ' + s);
      };

      const saEnv = makeEnv({
        DB: sqliteDb,
        GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock',
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'bot@demo.iam.gserviceaccount.com',
          private_key: realPem,
          token_uri: 'https://oauth.google.mock/token'
        })
      });

      forceOAuthFail = true;
      const oauthErrRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit#gid=77',
            item: { artist: 'Art', title: 'Tit', regCatNo: 'HNT-1' }
          })
        }),
        saEnv
      );
      assert.equal(oauthErrRes.status, 502);
      forceOAuthFail = false;

      // Duplicate catNo in Col E skipped without calling :append
      const dupRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit#gid=77',
            item: { artist: 'AKFG', title: 'Sol-fa', regCatNo: 'kscl-737' }
          })
        }),
        saEnv
      );
      assert.equal(dupRes.status, 200);
      assert.equal((await dupRes.json()).alreadyExists, true);
      assert.equal(appendedBodies.length, 0);

      // Minimal item without regCatNo + unmatched ?gid=999 + non-object body check
      const minRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit#gid=999',
            item: { artist: 'MinArt', title: 'MinTitle' }
          })
        }),
        saEnv
      );
      assert.equal(minRes.status, 200);
      assert.equal((await minRes.json()).appendedRows, 1);
      appendedBodies.length = 0;

      // Also cover normalizeHuntAdditions edge branches (null, missing id/artist/title, older timestamp dup, tracks)
      const normMixed = syncMod.normalizeHuntAdditions([
        null,
        { id: '', artist: 'A', title: 'T' },
        { id: 'h-dup', artist: 'A1', title: 'T1', regCatNo: 'C-1', addedAt: 50, tracks: [{ number: 1, title: 'S' }] },
        { id: 'h-dup', artist: 'A1', title: 'T1-old', regCatNo: 'C-1', addedAt: 10 },
        { id: 'h-ok', artist: 'A2', title: 'T2', catalog: 'CAT-2' }
      ]);
      assert.equal(normMixed.length, 2);
      assert.equal(normMixed.find((x) => x.id === 'h-dup').title, 'T1');

      // New item -> appends 9-column FALSE row
      const okRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit#gid=77',
            item: { category: 'Anime', artist: 'ZARD', title: 'Forever You', regCatNo: 'JBCJ-1001', catalog: 'JBCJ-1001', filing: 'Z Section', price: '¥500', priority: 'High' }
          })
        }),
        saEnv
      );
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.ok, true);
      assert.equal(okJson.appendedRows, 1);
      assert.equal(okJson.tabTitle, 'HuntTab');
      assert.equal(appendedBodies.length, 1);
      assert.deepEqual(appendedBodies[0].values[0], ['FALSE', 'Anime', 'ZARD', 'Forever You', 'JBCJ-1001', 'Z Section', '¥500', 'High', '']);

      // Google Sheets :append HTTP 502 -> 502 error
      forceAppendFail = true;
      const failAppendRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit',
            item: { artist: 'Art', title: 'New Disc', regCatNo: 'NEW-9' }
          })
        }),
        saEnv
      );
      assert.equal(failAppendRes.status, 502);
      forceAppendFail = false;

      // Hourly limit reached -> 429
      const limitedEnv = makeEnv({
        DB: sqliteDb,
        USER_HOURLY_WRITE_LIMIT: '1',
        GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock',
        GOOGLE_SERVICE_ACCOUNT_JSON: saEnv.GOOGLE_SERVICE_ACCOUNT_JSON
      });
      const rateRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetH1/edit',
            item: { artist: 'Art', title: 'Rate Check', regCatNo: 'NEW-10' }
          })
        }),
        limitedEnv
      );
      assert.equal(rateRes.status, 429);

      // 4) sync.appendHuntItemToGoogleSheet client wrapper branches
      assert.deepEqual(await syncMod.appendHuntItemToGoogleSheet('', 'tok', 'u', { artist: 'A', title: 'T' }), { ok: false, offline: true });
      const clientOk = await syncMod.appendHuntItemToGoogleSheet(
        'https://sync.example',
        'tok',
        'https://docs.google.com/spreadsheets/d/sheetH1/edit',
        { artist: 'A', title: 'T', regCatNo: 'X-1' },
        async () => ({ ok: true, status: 200, async json() { return { ok: true, appendedRows: 1, tabTitle: 'HuntTab' }; } })
      );
      assert.deepEqual(clientOk, { ok: true, alreadyExists: false, appendedRows: 1, tabTitle: 'HuntTab', resetsAt: null });
      const clientErr = await syncMod.appendHuntItemToGoogleSheet(
        'https://sync.example',
        'tok',
        'https://docs.google.com/spreadsheets/d/sheetH1/edit',
        { artist: 'A', title: 'T' },
        async () => { throw new Error('offline'); }
      );
      assert.equal(clientErr.offline, true);
    } finally {
      globalThis.fetch = prevFetch;
      sqlite.close();
    }
  });

  it('auto-creates Owned Collection 2nd tab, prevents Hunt-tab overwrite, and syncs ownedSheetUrl + autoSyncOwnedSheet prefs', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const crypto = require('node:crypto');
    const syncMod = require('../js/sync.js');
    // 1) validateSyncPayload + /api/share sanitization for ownedSheetUrl & autoSyncOwnedSheet
    assert.equal(validateSyncPayload({ schemaVersion: 1, catalogs: {}, ownedSheetUrl: 123 }).valid, false);
    assert.equal(validateSyncPayload({ schemaVersion: 1, catalogs: {}, ownedSheetUrl: 'x'.repeat(2049) }).valid, false);
    assert.equal(validateSyncPayload({ schemaVersion: 1, catalogs: {}, autoSyncOwnedSheet: 'yes' }).valid, false);
    assert.equal(
      validateSyncPayload({
        schemaVersion: 1,
        catalogs: {},
        ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit#gid=88',
        autoSyncOwnedSheet: false
      }).valid,
      true
    );
    assert.equal(validateSyncPayload({ schemaVersion: 1, catalogs: {}, ownedSheetUrl: null, autoSyncOwnedSheet: null }).valid, true);

    assert.equal(extractRawSheetGid('https://docs.google.com/spreadsheets/d/abc/edit#gid=0'), '0');
    assert.equal(extractRawSheetGid('https://docs.google.com/spreadsheets/d/abc/edit'), null);

    // 2) sync.js readOwnedSheetPrefs, writeOwnedSheetPrefs, buildLocalSyncPayload, mergeAndApplyCloudState, pushOwnedSheetSync
    const mem = new Map();
    const mockStorage = {
      safeGetItem: (k) => (mem.has(k) ? mem.get(k) : null),
      safeSetItem: (k, v) => mem.set(k, String(v)),
      safeRemoveItem: (k) => mem.delete(k)
    };
    assert.deepEqual(syncMod.readOwnedSheetPrefs(null), { hasSaved: false, ownedSheetUrl: null, autoSyncOwnedSheet: true });
    assert.deepEqual(syncMod.readOwnedSheetPrefs(mockStorage), { hasSaved: false, ownedSheetUrl: null, autoSyncOwnedSheet: true });
    mockStorage.safeSetItem(syncMod.OWNED_SHEET_PREFS_KEY, '{corrupt');
    assert.deepEqual(syncMod.readOwnedSheetPrefs(mockStorage), { hasSaved: false, ownedSheetUrl: null, autoSyncOwnedSheet: true });
    mockStorage.safeSetItem(syncMod.OWNED_SHEET_PREFS_KEY, '"str"');
    assert.deepEqual(syncMod.readOwnedSheetPrefs(mockStorage), { hasSaved: false, ownedSheetUrl: null, autoSyncOwnedSheet: true });

    syncMod.writeOwnedSheetPrefs(null, {});
    syncMod.writeOwnedSheetPrefs(mockStorage, {
      ownedSheetUrl: '  https://docs.google.com/spreadsheets/d/s1/edit#gid=88  ',
      autoSyncOwnedSheet: false
    });
    assert.deepEqual(syncMod.readOwnedSheetPrefs(mockStorage), {
      hasSaved: true,
      ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88',
      autoSyncOwnedSheet: false
    });
    const localWithPrefs = syncMod.buildLocalSyncPayload(mockStorage, null, null, null, 100);
    assert.equal(localWithPrefs.ownedSheetUrl, 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88');
    assert.equal(localWithPrefs.autoSyncOwnedSheet, false);

    // Local newer vs cloud newer merge paths for ownedSheetUrl & autoSyncOwnedSheet
    const cloudOlderMerge = syncMod.mergeAndApplyCloudState(
      mockStorage,
      { schemaVersion: 1, updatedAt: 500, catalogs: {}, ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/localNew/edit#gid=2', autoSyncOwnedSheet: false },
      { schemaVersion: 1, updatedAt: 100, catalogs: {}, ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/cloudOld/edit#gid=3', autoSyncOwnedSheet: true }
    );
    assert.equal(cloudOlderMerge.merged.ownedSheetUrl, 'https://docs.google.com/spreadsheets/d/localNew/edit#gid=2');
    assert.equal(cloudOlderMerge.merged.autoSyncOwnedSheet, false);

    const cloudNewerMerge = syncMod.mergeAndApplyCloudState(
      mockStorage,
      { schemaVersion: 1, updatedAt: 100, catalogs: {}, autoSyncOwnedSheet: false },
      { schemaVersion: 1, updatedAt: 900, catalogs: {}, ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/cloudNew/edit#gid=99', autoSyncOwnedSheet: true }
    );
    assert.equal(cloudNewerMerge.merged.ownedSheetUrl, 'https://docs.google.com/spreadsheets/d/cloudNew/edit#gid=99');
    assert.equal(cloudNewerMerge.merged.autoSyncOwnedSheet, true);
    assert.equal(syncMod.readOwnedSheetPrefs(mockStorage).ownedSheetUrl, 'https://docs.google.com/spreadsheets/d/cloudNew/edit#gid=99');

    // Cloud only has ownedSheetUrl while local has autoSyncOwnedSheet (and vice versa)
    const fallbackAutoMerge = syncMod.mergeAndApplyCloudState(
      mockStorage,
      { schemaVersion: 1, updatedAt: 900, catalogs: {}, ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/l2/edit' },
      { schemaVersion: 1, updatedAt: 100, catalogs: {}, autoSyncOwnedSheet: false }
    );
    assert.equal(fallbackAutoMerge.merged.autoSyncOwnedSheet, false);

    const cloudOnlyBoolMerge = syncMod.mergeAndApplyCloudState(
      mockStorage,
      { schemaVersion: 1, updatedAt: 100, catalogs: {}, ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/l3/edit' },
      { schemaVersion: 1, updatedAt: 900, catalogs: {}, ownedSheetUrl: null }
    );
    assert.equal(cloudOnlyBoolMerge.merged.ownedSheetUrl, 'https://docs.google.com/spreadsheets/d/l3/edit');
    assert.equal(cloudOnlyBoolMerge.merged.autoSyncOwnedSheet, true);

    syncMod.applySyncedStateToStorage(mockStorage, { schemaVersion: 1, updatedAt: 1000, catalogs: {}, ownedSheetUrl: null, autoSyncOwnedSheet: false });
    assert.deepEqual(syncMod.readOwnedSheetPrefs(mockStorage), { hasSaved: true, ownedSheetUrl: null, autoSyncOwnedSheet: false });

    // pushOwnedSheetSync forwards autoCreateTab, tabTitle, huntSheetUrl, and keepalive
    let capturedPushInit = null;
    const clientPushRes = await syncMod.pushOwnedSheetSync(
      'https://sync.example',
      'tok',
      'https://docs.google.com/spreadsheets/d/s1/edit',
      async (_url, init) => {
        capturedPushInit = init;
        return new Response(
          JSON.stringify({
            ok: true,
            writtenRows: 2,
            tabTitle: 'Owned Collection',
            tabGid: '88',
            createdTab: true,
            resolvedSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88'
          }),
          { status: 200 }
        );
      },
      { autoCreateTab: true, tabTitle: 'Owned Collection', huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit', keepalive: true }
    );
    assert.equal(capturedPushInit.keepalive, true);
    const capturedBody = JSON.parse(capturedPushInit.body);
    assert.equal(capturedBody.autoCreateTab, true);
    assert.equal(capturedBody.tabTitle, 'Owned Collection');
    assert.equal(capturedBody.huntSheetUrl, 'https://docs.google.com/spreadsheets/d/s1/edit');
    assert.equal(clientPushRes.createdTab, true);
    assert.equal(clientPushRes.tabGid, '88');
    assert.equal(clientPushRes.resolvedSheetUrl, 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88');

    // 3) Worker POST /api/collection/sheet-sync 2nd-tab resolution, auto-creation, collision protection & /api/share stripping
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'schema.sql'), 'utf8'));
    const sqliteDb = {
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

    const keyPair = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
    const realPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
    const jwt = await signToken({ purpose: 'session', sub: '12345', login: 'alice' }, TEST_JWT_SECRET, 3600);
    const env = makeEnv({
      DB: sqliteDb,
      GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.google.mock/token',
      GOOGLE_SHEETS_API_BASE_URL: 'https://sheets.google.mock',
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'bot@example.iam.gserviceaccount.com',
        private_key: realPem,
        token_uri: 'https://oauth.google.mock/token'
      })
    });
    const prevFetch = globalThis.fetch;

    try {
      // Seed 1 owned release and user_state with ownedSheetUrl -> verify /api/share strips ownedSheetUrl
      sqlite.prepare('INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) VALUES (?, ?, ?, ?, ?, ?)')
        .run('12345', 'own-1', JSON.stringify({ id: 'own-1', artist: 'Art', title: 'Tit', catNo: 'CAT-1', clientUpdatedAt: 100 }), 100, null, 1);

      const putRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            schemaVersion: 1,
            updatedAt: 100,
            catalogs: {},
            ownedSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88',
            autoSyncOwnedSheet: false
          })
        }),
        env
      );
      assert.equal(putRes.status, 200);
      const putJson = await putRes.json();
      const shareRes = await workerFetch(new Request('https://sync.example/api/share/' + putJson.shareToken, { method: 'GET' }), env);
      const shareJson = await shareRes.json();
      assert.equal(Object.prototype.hasOwnProperty.call(shareJson, 'ownedSheetUrl'), false);

      let tabs = [{ properties: { sheetId: 0, title: 'Sheet1' } }];
      let metaMode = 'ok';
      let addSheetMode = 'ok';
      const batchAdds = [];
      const putRanges = [];

      globalThis.fetch = async (u, init = {}) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') {
          return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        }
        if (s.includes('fields=sheets.properties')) {
          if (metaMode === 'fail') return new Response('err', { status: 500 });
          if (metaMode === 'empty') return new Response(JSON.stringify({}), { status: 200 });
          return new Response(JSON.stringify({ sheets: tabs }), { status: 200 });
        }
        if (s.endsWith(':batchUpdate')) {
          const parsed = JSON.parse(init.body || '{}');
          batchAdds.push(parsed);
          if (addSheetMode === 'fail') return new Response('err', { status: 500 });
          if (addSheetMode === 'malformed') return new Response(JSON.stringify({ replies: [{}] }), { status: 200 });
          const created = { properties: { sheetId: 88, title: parsed.requests[0].addSheet.properties.title } };
          tabs.push(created);
          return new Response(JSON.stringify({ replies: [ { addSheet: created } ] }), { status: 200 });
        }
        if (s.endsWith(':clear')) {
          return new Response('{}', { status: 200 });
        }
        if (init.method === 'PUT' && s.includes('/values/')) {
          putRanges.push(decodeURIComponent(s));
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      // A) autoCreateTab: false colliding with huntSheetUrl -> HTTP 400
      const conflictRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=0',
            autoCreateTab: false
          })
        }),
        env
      );
      assert.equal(conflictRes.status, 400);

      // B) autoCreateTab: true on Hunt Sheet (gid=0) -> creates 'Owned Collection' (#gid=88) and writes to it
      const createRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit'
          , autoCreateTab: true
          })
        }),
        env
      );
      assert.equal(createRes.status, 200);
      const createJson = await createRes.json();
      assert.equal(createJson.createdTab, true);
      assert.equal(createJson.tabTitle, 'Owned Collection');
      assert.equal(createJson.tabGid, '88');
      assert.equal(createJson.resolvedSheetUrl, 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88');
      assert.equal(batchAdds.length, 1);

      // C) Subsequent call colliding with Hunt tab reuses existing 'Owned Collection' without calling addSheet again
      const reuseByNameRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=0',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            autoCreateTab: true
          })
        }),
        env
      );
      const reuseByNameJson = await reuseByNameRes.json();
      assert.equal(reuseByNameJson.ok, true);
      assert.equal(reuseByNameJson.createdTab, undefined);
      assert.equal(batchAdds.length, 1);

      // D) Explicit #gid=88 matching non-Hunt tab hits direct match branch
      const directGidRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=88',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            autoCreateTab: true
          })
        }),
        env
      );
      assert.equal((await directGidRes.json()).tabGid, '88');

      // E) Separate dedicated spreadsheet without #gid= uses first tab (no addSheet)
      tabs = [{ properties: { sheetId: 0, title: 'MyOwned' } }];
      const sepSheetRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sepOwned/edit',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            autoCreateTab: true,
            tabTitle: 'Custom Title'
          })
        }),
        env
      );
      assert.equal((await sepSheetRes.json()).tabTitle, 'MyOwned');
      assert.equal(batchAdds.length, 1);

      // F) When Hunt tab itself is titled 'Owned Collection', creates 'Owned Collection (2)' + handles missing/non-matching gid
      tabs = [{ properties: { sheetId: 5, title: 'Owned Collection' } }];
      const renameCollisionRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=999',
            huntSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=5',
            autoCreateTab: true
          })
        }),
        env
      );
      const renameCollisionJson = await renameCollisionRes.json();
      assert.equal(renameCollisionJson.createdTab, true);
      assert.equal(renameCollisionJson.tabTitle, 'Owned Collection (2)');

      // G) Metadata failure, empty metadata array, addSheet failure, and malformed addSheet response -> 502
      metaMode = 'fail';
      assert.equal(
        (await workerFetch(new Request('https://sync.example/api/collection/sheet-sync', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit', autoCreateTab: true }) }), env)).status,
        502
      );
      metaMode = 'empty';
      addSheetMode = 'fail';
      assert.equal(
        (await workerFetch(new Request('https://sync.example/api/collection/sheet-sync', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=999', autoCreateTab: true }) }), env)).status,
        502
      );
      addSheetMode = 'malformed';
      assert.equal(
        (await workerFetch(new Request('https://sync.example/api/collection/sheet-sync', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }, body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=999', autoCreateTab: true }) }), env)).status,
        502
      );

      // H) /api/status flags, /api/collection/sheet-sync-v2 routing (GET=405, POST=200), 404 unsupported handling in sync.js, & 409 pre-clear Hunt-header guard
      const stRes = await workerFetch(new Request('https://sync.example/api/status', { headers: { Origin: DEFAULT_ORIGIN } }), env);
      const stJson = await stRes.json();
      assert.equal(stJson.sheetSync.ownedSecondTab, true);
      assert.equal(stJson.sheetSync.huntAppend, true);

      assert.equal(
        (await workerFetch(new Request('https://sync.example/api/collection/sheet-sync-v2', { method: 'GET', headers: { Origin: DEFAULT_ORIGIN } }), env)).status,
        405
      );

      let clearCalledOnHuntGuard = false;
      metaMode = 'ok';
      addSheetMode = 'ok';
      tabs = [{ properties: { sheetId: 0, title: 'Sheet1' } }];
      globalThis.fetch = async (u, init = {}) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') {
          return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        }
        if (s.includes('fields=sheets.properties')) {
          return new Response(JSON.stringify({ sheets: tabs }), { status: 200 });
        }
        if (s.includes('/values/') && String(init.method || 'GET').toUpperCase() === 'GET') {
          return new Response(JSON.stringify({ values: [['', 'Aisle / Category', 'Artist'], ['FALSE', 'Game', 'Art']] }), { status: 200 });
        }
        if (s.endsWith(':clear')) {
          clearCalledOnHuntGuard = true;
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      const guard409Res = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync-v2', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit', autoCreateTab: false })
        }),
        env
      );
      assert.equal(guard409Res.status, 409);
      assert.equal(clearCalledOnHuntGuard, false);

      // Clean non-hunt tab succeeds on /api/collection/sheet-sync-v2 & pushOwnedSheetSync returns unsupported on HTTP 404
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        if (s.includes('fields=sheets.properties')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'Owned' } }] }), { status: 200 });
        if (s.includes('A1:F3') || s.includes('A1%3AF3')) return new Response(JSON.stringify({ values: [] }), { status: 200 });
        return new Response('{}', { status: 200 });
      };
      const v2Ok = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync-v2', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=77', autoCreateTab: true })
        }),
        env
      );
      assert.equal(v2Ok.status, 200);

      let calledPath404 = '';
      const unsupportedRes = await syncMod.pushOwnedSheetSync(
        'https://sync.example',
        'tok',
        'https://docs.google.com/spreadsheets/d/s1/edit',
        async (u) => {
          calledPath404 = String(u);
          return new Response('Not found', { status: 404 });
        },
        { autoCreateTab: true }
      );
      assert.equal(calledPath404, 'https://sync.example/api/collection/sheet-sync-v2');
      assert.equal(unsupportedRes.unsupported, true);
      assert.equal(unsupportedRes.ok, false);

      // I) Invalid JSON on pre-clear Hunt-header check (checkRes.json().catch fallback) + /api/hunt/sheet-append edge cases
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        if (s.includes('fields=sheets.properties')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'Owned' } }] }), { status: 200 });
        if (s.includes('A1:F3') || s.includes('A1%3AF3')) return new Response('not-json', { status: 200 });
        return new Response('{}', { status: 200 });
      };
      const invalidCheckJsonRes = await workerFetch(
        new Request('https://sync.example/api/collection/sheet-sync', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=77' })
        }),
        env
      );
      assert.equal(invalidCheckJsonRes.status, 200);

      // Missing body / non-object body on /api/hunt/sheet-append -> 400
      const missingItemRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit' })
        }),
        env
      );
      assert.equal(missingItemRes.status, 400);

      // Default GOOGLE_SHEETS_API_BASE_URL omitted + HTTP 500 on GET values + non-Error thrown string
      const envDefaultSheetsBase = makeEnv({
        DB: sqliteDb,
        GOOGLE_SERVICE_ACCOUNT_JSON: env.GOOGLE_SERVICE_ACCOUNT_JSON
      });
      globalThis.fetch = async (u) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        if (s.startsWith('https://sheets.googleapis.com/') && s.includes('/values/')) {
          return new Response('sheet read error', { status: 500 });
        }
        return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] }), { status: 200 });
      };
      const readErrRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            item: { artist: 'A', title: 'T', regCatNo: 'READ-500' }
          })
        }),
        envDefaultSheetsBase
      );
      assert.equal(readErrRes.status, 502);
      assert.match((await readErrRes.json()).error, /read failed \(HTTP 500\)/);

      // Non-Error primitive thrown -> String(err) catch branch
      globalThis.fetch = async (u) => {
        if (String(u) === 'https://oauth.google.mock/token') throw 'primitive-oauth-err';
        return new Response('{}', { status: 200 });
      };
      const primErrRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            item: { artist: 'A', title: 'T', regCatNo: 'PRIM-1' }
          })
        }),
        envDefaultSheetsBase
      );
      assert.equal(primErrRes.status, 502);
      assert.equal((await primErrRes.json()).error, 'primitive-oauth-err');

      // Duplicate artistJa/titleJa already inside artist/title, whitespace category, barcode filing without item.filing,
      // and GET values with non-array / null rows + missing values key
      const capturedAppendRows = [];
      let readValuesPayload = {};
      globalThis.fetch = async (u, init = {}) => {
        const s = String(u);
        if (s === 'https://oauth.google.mock/token') return new Response(JSON.stringify({ access_token: 'g_tok' }), { status: 200 });
        if (s.includes('fields=sheets.properties')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] }), { status: 200 });
        if (s.includes('/values/') && String(init.method || 'GET').toUpperCase() === 'GET') {
          return new Response(JSON.stringify(readValuesPayload), { status: 200 });
        }
        if (s.includes(':append')) {
          capturedAppendRows.push(JSON.parse(init.body).values[0]);
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      const appendNoValuesRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            item: {
              category: '   ',
              artist: 'Hanatan (花たん)',
              artistJa: '花たん',
              title: 'gradation (グラデーション)',
              titleJa: 'グラデーション',
              regCatNo: 'HNT-77',
              barcode: '4900000000777'
            }
          })
        }),
        env
      );
      assert.equal(appendNoValuesRes.status, 200);
      assert.deepEqual(capturedAppendRows[0], [
        'FALSE',
        'Uncategorized',
        'Hanatan (花たん)',
        'gradation (グラデーション)',
        'HNT-77',
        'Barcode: 4900000000777',
        '',
        'Medium',
        ''
      ]);

      readValuesPayload = { values: ['not-an-array', [null, null, null, null, null], [null, null, null, 'Text']] };
      const appendSparseRowsRes = await workerFetch(
        new Request('https://sync.example/api/hunt/sheet-append', {
          method: 'POST',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
            item: {
              category: 'Anime',
              artist: 'Art',
              artistJa: 'アート',
              title: 'Title',
              titleJa: 'タイトル',
              regCatNo: 'HNT-88'
            }
          })
        }),
        env
      );
      assert.equal(appendSparseRowsRes.status, 200);
      assert.equal(capturedAppendRows[1][2], 'Art (アート)');
      assert.equal(capturedAppendRows[1][3], 'Title (タイトル)');
    } finally {
      globalThis.fetch = prevFetch;
      sqlite.close();
    }
  });
});
