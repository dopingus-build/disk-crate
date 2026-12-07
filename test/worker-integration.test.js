'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_PATH = path.join(__dirname, '..', 'worker', 'schema.sql');
const ALLOWED_ORIGIN = 'https://dopingus-build.github.io';
const APP_REDIRECT_URL = 'https://dopingus-build.github.io/disk-crate/';

function createSqliteD1Database() {
  const db = new DatabaseSync(':memory:');
  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...params) {
          return {
            async first() {
              const row = stmt.get(...params);
              return row === undefined ? null : row;
            },
            async all() {
              const results = stmt.all(...params);
              return { results, success: true };
            },
            async run() {
              const info = stmt.run(...params);
              return { success: true, meta: { changes: Number(info.changes) || 0 } };
            }
          };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    queryRaw(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    close() {
      db.close();
    }
  };
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

async function startIntegrationServers(envOverrides = {}) {
  const { default: worker } = await import('../worker/index.mjs');
  const db = createSqliteD1Database();
  const githubUsers = {
    code_alice: { id: 1001, login: 'alice', avatar_url: 'https://avatars.example/alice.png', token: 'gho_ephemeral_alice' },
    code_bob: { id: 2002, login: 'bob', avatar_url: 'https://avatars.example/bob.png', token: 'gho_ephemeral_bob' }
  };
  const tokenExchangeLog = [];

  const mockGithubServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && reqUrl.pathname === '/login/oauth/access_token') {
      const payload = JSON.parse(bodyText);
      tokenExchangeLog.push(payload);
      if (payload.client_id !== 'gh-test-client' || payload.client_secret !== 'gh-test-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'incorrect_client_credentials' }));
        return;
      }
      const user = githubUsers[payload.code];
      if (!user) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: user.token, token_type: 'bearer', scope: '' }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/user') {
      const auth = String(req.headers.authorization || '');
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      const matched = Object.values(githubUsers).find((u) => u.token === token);
      if (!matched) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: matched.id, login: matched.login, avatar_url: matched.avatar_url }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const githubBaseUrl = await listenServer(mockGithubServer);

  const workerEnv = Object.assign(
    {
      DB: db,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      APP_REDIRECT_URL,
      GITHUB_CLIENT_ID: 'gh-test-client',
      GITHUB_CLIENT_SECRET: 'gh-test-secret',
      JWT_SECRET: 'integration-test-jwt-secret-0123456789abcdef',
      GITHUB_OAUTH_TOKEN_URL: `${githubBaseUrl}/login/oauth/access_token`,
      GITHUB_USER_API_URL: `${githubBaseUrl}/user`,
      DAILY_REQ_LIMIT: '80000',
      DAILY_WRITE_LIMIT: '80000',
      USER_HOURLY_WRITE_LIMIT: '60',
      MAX_PAYLOAD_BYTES: '131072',
      PAUSE_SYNC: 'false'
    },
    envOverrides
  );

  const workerServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url, workerBaseUrl);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuf = Buffer.concat(chunks);

      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (Array.isArray(val)) {
          for (const item of val) headers.append(key, item);
        } else if (val !== undefined) {
          headers.set(key, val);
        }
      }

      const init = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        init.body = bodyBuf;
      }

      const webReq = new Request(reqUrl.toString(), init);
      const workerRes = await worker.fetch(webReq, workerEnv);

      res.statusCode = workerRes.status;
      for (const [k, v] of workerRes.headers.entries()) {
        res.setHeader(k, v);
      }
      const resBuf = Buffer.from(await workerRes.arrayBuffer());
      res.end(resBuf);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  const workerBaseUrl = await listenServer(workerServer);

  return {
    workerBaseUrl,
    githubBaseUrl,
    db,
    workerEnv,
    tokenExchangeLog,
    async loginViaHttp(oauthCode, redirectParam) {
      const loginPath = redirectParam
        ? `${workerBaseUrl}/auth/login?redirect=${encodeURIComponent(redirectParam)}`
        : `${workerBaseUrl}/auth/login`;
      const loginRes = await fetch(loginPath, { redirect: 'manual' });
      assert.equal(loginRes.status, 302);
      assert.equal(loginRes.headers.get('cache-control'), 'no-store');
      assert.equal(loginRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(loginRes.headers.get('referrer-policy'), 'no-referrer');
      const ghAuthorizeUrl = new URL(loginRes.headers.get('location'));
      assert.equal(ghAuthorizeUrl.searchParams.get('scope'), null);
      const state = ghAuthorizeUrl.searchParams.get('state');

      const callbackRes = await fetch(
        `${workerBaseUrl}/auth/callback?code=${encodeURIComponent(oauthCode)}&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' }
      );
      assert.equal(callbackRes.status, 302);
      assert.equal(callbackRes.headers.get('cache-control'), 'no-store');
      assert.equal(callbackRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(callbackRes.headers.get('referrer-policy'), 'no-referrer');
      const appRedirect = callbackRes.headers.get('location');
      const expectedPrefix = redirectParam ? redirectParam.split('#')[0] : APP_REDIRECT_URL;
      assert.ok(appRedirect.startsWith(`${expectedPrefix}#auth_token=`));
      return {
        token: decodeURIComponent(appRedirect.split('#auth_token=')[1]),
        redirectLocation: appRedirect
      };
    },
    async close() {
      await Promise.all([closeServer(workerServer), closeServer(mockGithubServer)]);
      db.close();
    }
  };
}

function makeSampleSyncPayload(overrides = {}) {
  return Object.assign(
    {
      schemaVersion: 1,
      updatedAt: 1795138200000,
      activeCatalogUrl: 'https://raw.githubusercontent.com/alice/cd-metadata/main/2026-japan.json',
      catalogs: {
        cd_hunt_osaka_cd_cover_a1b2c3d4: {
          updatedAt: 1795138200000,
          checklist: { 'cd-01': true },
          customCovers: {
            'cd-01': {
              variants: [{ url: 'https://custom.example/reg.jpg', label: '通常盤 Regular', source: 'custom', isRegular: true }],
              selectedIndex: 0
            }
          },
          selectedVariants: {},
          viewMode: 'grid',
          noteDismissed: false
        }
      }
    },
    overrides
  );
}

describe('Cloudflare Worker HTTP + SQLite end-to-end integration tests', () => {
  it('completes OAuth login over HTTP and syncs state across two independent sessions using SQLite', async (t) => {
    const env = await startIntegrationServers();
    t.after(() => env.close());

    // Device A logs in via /auth/login -> /auth/callback
    const tokenDeviceA = (await env.loginViaHttp('code_alice')).token;
    assert.equal(env.tokenExchangeLog.length, 1);
    assert.equal(env.tokenExchangeLog[0].redirect_uri, `${env.workerBaseUrl}/auth/callback`);

    // Initial state on Device A is empty
    const initGetRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${tokenDeviceA}` }
    });
    assert.equal(initGetRes.status, 200);
    const initBody = await initGetRes.json();
    assert.equal(initBody.user.login, 'alice');
    assert.equal(initBody.state, null);

    // Device A saves state to SQLite
    const deviceAPayload = makeSampleSyncPayload();
    const putARes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${tokenDeviceA}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(deviceAPayload)
    });
    assert.equal(putARes.status, 200);

    // Inspect raw SQLite rows directly to confirm zero GitHub tokens persisted and exact schema columns
    const userRows = env.db.queryRaw('SELECT github_id, github_login, state_json, hour_writes FROM user_state');
    assert.equal(userRows.length, 1);
    assert.equal(userRows[0].github_id, '1001');
    assert.equal(userRows[0].github_login, 'alice');
    assert.equal(userRows[0].hour_writes, 1);
    assert.equal(userRows[0].state_json.includes('gho_ephemeral_alice'), false);

    // Device B logs in independently as Alice and reads Device A's saved state
    const tokenDeviceB = (await env.loginViaHttp('code_alice')).token;
    const getBRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${tokenDeviceB}` }
    });
    assert.equal(getBRes.status, 200);
    const getBBody = await getBRes.json();
    assert.deepEqual(getBBody.state, deviceAPayload);

    // Device B checks off cd-02 and switches to 1-Col view, then syncs back to Device A
    const mergedPayload = makeSampleSyncPayload({ updatedAt: 1795138300000 });
    mergedPayload.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.checklist['cd-02'] = true;
    mergedPayload.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.viewMode = 'single';

    const putBRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${tokenDeviceB}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(mergedPayload)
    });
    assert.equal(putBRes.status, 200);

    const getARes = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${tokenDeviceA}` }
    });
    const getABody = await getARes.json();
    assert.deepEqual(getABody.state.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.checklist, { 'cd-01': true, 'cd-02': true });
    assert.equal(getABody.state.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.viewMode, 'single');
  });

  it('isolates per-user SQLite rows across different GitHub users while aggregating shared daily usage', async (t) => {
    const env = await startIntegrationServers();
    t.after(() => env.close());

    const aliceToken = (await env.loginViaHttp('code_alice')).token;
    const bobToken = (await env.loginViaHttp('code_bob')).token;

    const alicePayload = makeSampleSyncPayload({ activeCatalogUrl: 'https://example.com/alice.json' });
    const bobPayload = makeSampleSyncPayload({
      activeCatalogUrl: 'https://example.com/bob.json',
      catalogs: {
        cd_hunt_bob_custom_list_1234abcd: {
          checklist: { 'bob-99': true },
          viewMode: 'single',
          noteDismissed: true
        }
      }
    });

    assert.equal(
      (
        await fetch(`${env.workerBaseUrl}/api/state`, {
          method: 'PUT',
          headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify(alicePayload)
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${env.workerBaseUrl}/api/state`, {
          method: 'PUT',
          headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` },
          body: JSON.stringify(bobPayload)
        })
      ).status,
      200
    );

    const aliceGet = await (
      await fetch(`${env.workerBaseUrl}/api/state`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
      })
    ).json();
    const bobGet = await (
      await fetch(`${env.workerBaseUrl}/api/state`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` }
      })
    ).json();

    assert.equal(aliceGet.user.login, 'alice');
    assert.equal(aliceGet.state.activeCatalogUrl, 'https://example.com/alice.json');
    assert.equal(bobGet.user.login, 'bob');
    assert.equal(bobGet.state.activeCatalogUrl, 'https://example.com/bob.json');

    const usageRows = env.db.queryRaw('SELECT req_count, write_count FROM daily_usage');
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0].req_count, 4);
    assert.equal(usageRows[0].write_count, 2);
  });

  it('enforces real SQLite ON CONFLICT rate limits, daily circuit breaker, and HTTP CORS preflight', async (t) => {
    const env = await startIntegrationServers({
      USER_HOURLY_WRITE_LIMIT: '2',
      DAILY_WRITE_LIMIT: '4',
      DAILY_REQ_LIMIT: '5'
    });
    t.after(() => env.close());

    // Real HTTP CORS preflight & rejected origin
    const preflightRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'OPTIONS',
      headers: { Origin: ALLOWED_ORIGIN }
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);

    const evilRes = await fetch(`${env.workerBaseUrl}/api/status`, {
      headers: { Origin: 'https://untrusted.example' }
    });
    assert.equal(evilRes.status, 403);

    const aliceToken = (await env.loginViaHttp('code_alice')).token;
    const bobToken = (await env.loginViaHttp('code_bob')).token;
    const body = JSON.stringify(makeSampleSyncPayload());

    // Alice hits per-user hourly write cap (2 ok -> 3rd 429) using real SQLite ON CONFLICT hour_writes increment
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${env.workerBaseUrl}/api/state`, {
        method: 'PUT',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` },
        body
      });
      assert.equal(r.status, 200);
    }
    const aliceRateLimited = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` },
      body
    });
    assert.equal(aliceRateLimited.status, 429);
    assert.ok(Number(aliceRateLimited.headers.get('retry-after')) > 0);

    // Bob still has write quota until global DAILY_WRITE_LIMIT=4 is reached (2 ok -> 3rd pauses with 503)
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${env.workerBaseUrl}/api/state`, {
        method: 'PUT',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` },
        body
      });
      assert.equal(r.status, 200);
    }
    const writePaused = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` },
      body
    });
    assert.equal(writePaused.status, 503);
    assert.equal((await writePaused.json()).paused, true);

    // One more GET reaches DAILY_REQ_LIMIT=5 -> /api/status & subsequent GET report paused: true
    assert.equal(
      (
        await fetch(`${env.workerBaseUrl}/api/state`, {
          headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` }
        })
      ).status,
      200
    );
    const getPaused = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(getPaused.status, 503);
    const statusBody = await (
      await fetch(`${env.workerBaseUrl}/api/status`, { headers: { Origin: ALLOWED_ORIGIN } })
    ).json();
    assert.equal(statusBody.paused, true);
    assert.equal(statusBody.usage.reqCount, 5);
    assert.equal(statusBody.usage.writeCount, 4);
  });

  it('supports comma-separated ALLOWED_ORIGINS for CORS preflight, API calls, and custom OAuth redirect targets', async (t) => {
    const customOrigin = 'https://custom.example';
    const customAppUrl = `${customOrigin}/disk-crate/`;
    const env = await startIntegrationServers({
      ALLOWED_ORIGINS: `${ALLOWED_ORIGIN}, ${customOrigin}`
    });
    t.after(() => env.close());

    // Preflight from secondary allowed origin reflects that origin
    const preflight = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'OPTIONS',
      headers: { Origin: customOrigin }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), customOrigin);
    assert.equal(preflight.headers.get('vary'), 'Origin');

    // Disallowed ?redirect= origin returns 400 on /auth/login
    const badLogin = await fetch(
      `${env.workerBaseUrl}/auth/login?redirect=${encodeURIComponent('https://rogue.example/disk-crate/')}`,
      { redirect: 'manual' }
    );
    assert.equal(badLogin.status, 400);

    // OAuth flow launched from secondary allowed origin redirects back to that custom URL with session JWT
    const loginResult = await env.loginViaHttp('code_alice', customAppUrl);
    assert.ok(loginResult.redirectLocation.startsWith(`${customAppUrl}#auth_token=`));

    const putRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: {
        Origin: customOrigin,
        Authorization: `Bearer ${loginResult.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(makeSampleSyncPayload())
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.headers.get('access-control-allow-origin'), customOrigin);
    assert.equal(putRes.headers.get('cache-control'), 'no-store');
    assert.equal(putRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(putRes.headers.get('referrer-policy'), 'no-referrer');

    const getRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: customOrigin, Authorization: `Bearer ${loginResult.token}` }
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('access-control-allow-origin'), customOrigin);
    assert.equal(getRes.headers.get('cache-control'), 'no-store');
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(getRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await getRes.json()).user.login, 'alice');
  });

  it('serves user-isolated /api/share JSON & Markdown over HTTP + SQLite, strips customCovers, and enforces daily req limits', async (t) => {
    const env = await startIntegrationServers({
      DAILY_REQ_LIMIT: '12',
      DAILY_WRITE_LIMIT: '12'
    });
    t.after(() => env.close());

    const aliceToken = (await env.loginViaHttp('code_alice')).token;
    const bobToken = (await env.loginViaHttp('code_bob')).token;

    const putAliceRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(
        makeSampleSyncPayload({
          catalogs: {
            cd_hunt_osaka_cd_cover_a1b2c3d4: {
              updatedAt: 1795138200000,
              checklist: { 'cd-01': true, 'cd-02': false },
              customCovers: {
                'cd-01': {
                  variants: [{ url: 'https://private.example/custom.jpg', label: 'Custom', source: 'custom', isRegular: true }],
                  selectedIndex: 0
                }
              },
              viewMode: 'single'
            }
          }
        })
      )
    });
    assert.equal(putAliceRes.status, 200);
    const putAlice = await putAliceRes.json();
    assert.ok(putAlice.shareToken && putAlice.shareUrl.startsWith(`${env.workerBaseUrl}/api/share/`));

    const putBobRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${bobToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(
        makeSampleSyncPayload({
          activeCatalogUrl: 'https://example.com/bob.json',
          catalogs: {
            cd_hunt_bob_list_deadbeef: {
              updatedAt: 1795138300000,
              checklist: { 'bob-99': true },
              viewMode: 'grid'
            }
          }
        })
      )
    });
    assert.equal(putBobRes.status, 200);
    const putBob = await putBobRes.json();
    assert.notEqual(putAlice.shareToken, putBob.shareToken);

    // Public CORS preflight & GET from external AI/LLM origin
    const preflight = await fetch(putAlice.shareUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://agent.example' }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    const aliceShareJsonRes = await fetch(putAlice.shareUrl, {
      headers: { Origin: 'https://agent.example' }
    });
    assert.equal(aliceShareJsonRes.status, 200);
    assert.equal(aliceShareJsonRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(aliceShareJsonRes.headers.get('cache-control'), 'no-store');
    assert.equal(aliceShareJsonRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(aliceShareJsonRes.headers.get('referrer-policy'), 'no-referrer');
    const aliceShareJson = await aliceShareJsonRes.json();
    assert.deepEqual(aliceShareJson.user, { login: 'alice' });
    assert.deepEqual(aliceShareJson.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.checklist, { 'cd-01': true, 'cd-02': false });
    assert.equal(aliceShareJson.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.customCovers, undefined);

    const bobShareJson = await (await fetch(`${env.workerBaseUrl}/api/share?token=${encodeURIComponent(putBob.shareToken)}`)).json();
    assert.deepEqual(bobShareJson.user, { login: 'bob' });
    assert.deepEqual(bobShareJson.catalogs.cd_hunt_bob_list_deadbeef.checklist, { 'bob-99': true });

    // Both ?format=markdown and Accept: text/markdown return readable Markdown checklist
    const mdRes = await fetch(`${putAlice.shareUrl}?format=markdown`);
    assert.equal(mdRes.status, 200);
    assert.ok(mdRes.headers.get('content-type').includes('text/markdown'));
    assert.equal(mdRes.headers.get('cache-control'), 'no-store');
    assert.equal(mdRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(mdRes.headers.get('referrer-policy'), 'no-referrer');
    const mdText = await mdRes.text();
    assert.ok(mdText.includes('# Disk Crate Live Status (@alice)'));
    assert.ok(mdText.includes('`cd-01`'));
    assert.equal(mdText.includes('cd-02'), false);

    const acceptMdRes = await fetch(putAlice.shareUrl, { headers: { Accept: 'text/markdown' } });
    assert.equal(acceptMdRes.status, 200);
    assert.ok((await acceptMdRes.text()).includes('# Disk Crate Live Status (@alice)'));

    // Guards: POST -> 405, invalid/session tokens -> 401
    assert.equal((await fetch(putAlice.shareUrl, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${env.workerBaseUrl}/api/share/invalid-token`)).status, 401);
    assert.equal((await fetch(`${env.workerBaseUrl}/api/share/${aliceToken}`)).status, 401);

    // Exhaust remaining DAILY_REQ_LIMIT (currently 6: 2 PUT + 4 valid GET share) -> /api/share returns 503
    for (let i = 0; i < 6; i++) {
      const r = await fetch(putAlice.shareUrl);
      assert.equal(r.status, 200);
    }
    const pausedShareRes = await fetch(putAlice.shareUrl);
    assert.equal(pausedShareRes.status, 503);
    assert.equal((await pausedShareRes.json()).paused, true);
  });

  it('authenticates RS256 Service Account assertions and executes single-tab, multi-tab gid, and fault-tolerant Sheets write-back over HTTP + SQLite', async (t) => {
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
    const batchWrites = [];
    const assertions = [];

    const mockGoogleServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyText = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        const params = new URLSearchParams(bodyText);
        const assertion = params.get('assertion');
        const [h, p, s] = String(assertion || '').split('.');
        const validSig = await crypto.subtle.verify(
          'RSASSA-PKCS1-v1_5',
          keyPair.publicKey,
          Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
          new TextEncoder().encode(`${h}.${p}`)
        );
        if (!validSig) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        assertions.push(JSON.parse(Buffer.from(p, 'base64url').toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.int-token', expires_in: 3600 }));
        return;
      }

      if (forceSheetsForbidden) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'Caller does not have permission' } }));
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/sheetInt01/values/A1:I500') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            values: [
              ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number'],
              ['FALSE', 'Game', 'Capcom', 'Breath of Fire III OST', 'CPCA-1004']
            ]
          })
        );
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/sheetInt02' && reqUrl.searchParams.get('fields') === 'sheets.properties(sheetId,title)') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            sheets: [
              { properties: { sheetId: 0, title: 'Sheet1' } },
              { properties: { sheetId: 42, title: 'Osaka 2026' } }
            ]
          })
        );
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/sheetInt02/values/' + encodeURIComponent("'Osaka 2026'!A1:I500")) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            values: [
              ['Title Row'],
              ['Got it?', 'Category', 'Artist', 'Title', 'Catalog Number'],
              ['FALSE', 'J-Rock', 'AKFG', 'Sol-fa', 'KSCL-737']
            ]
          })
        );
        return;
      }

      if (req.method === 'POST' && /^\/v4\/spreadsheets\/sheetInt0[12]\/values:batchUpdate$/.test(reqUrl.pathname)) {
        const writeBody = JSON.parse(bodyText);
        batchWrites.push({ path: reqUrl.pathname, body: writeBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totalUpdatedCells: writeBody.data.length }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
    const googleUrl = await listenServer(mockGoogleServer);
    t.after(() => closeServer(mockGoogleServer));

    const botEmail = 'cd-hunt-int@demo-project.iam.gserviceaccount.com';
    const env = await startIntegrationServers({
      GOOGLE_OAUTH_TOKEN_URL: `${googleUrl}/oauth/token`,
      GOOGLE_SHEETS_API_BASE_URL: googleUrl,
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: botEmail,
        private_key: pem,
        token_uri: `${googleUrl}/oauth/token`
      })
    });
    t.after(() => env.close());

    const statusJson = await (await fetch(`${env.workerBaseUrl}/api/status`, { headers: { Origin: ALLOWED_ORIGIN } })).json();
    assert.deepEqual(statusJson.sheetSync, {
      configured: true,
      serviceAccountEmail: botEmail,
      ownedSecondTab: true,
      huntAppend: true
    });

    const aliceToken = (await env.loginViaHttp('code_alice')).token;

    // 1) Default tab write-back
    const put1 = await (
      await fetch(`${env.workerBaseUrl}/api/state`, {
        method: 'PUT',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(
          makeSampleSyncPayload({
            sheetSync: {
              googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetInt01/edit',
              checklistByCatNo: { 'CPCA-1004': true }
            }
          })
        )
      })
    ).json();
    assert.deepEqual(put1.sheetSync, { ok: true, updatedRows: 1 });
    assert.equal(assertions[0].iss, botEmail);
    assert.deepEqual(batchWrites[0].body.data, [{ range: 'A2', values: [['TRUE']] }]);

    // 2) Multi-tab #gid=42 write-back + verify SQLite state_json stripped transient sheetSync
    const put2 = await (
      await fetch(`${env.workerBaseUrl}/api/state`, {
        method: 'PUT',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(
          makeSampleSyncPayload({
            sheetSync: {
              googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetInt02/edit#gid=42',
              checklistByCatNo: { 'KSCL-737': true }
            }
          })
        )
      })
    ).json();
    assert.deepEqual(put2.sheetSync, { ok: true, updatedRows: 1 });
    assert.deepEqual(batchWrites[1].body.data, [{ range: "'Osaka 2026'!A3", values: [['TRUE']] }]);
    const savedRow = env.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(JSON.parse(savedRow[0].state_json).sheetSync, undefined);

    // 3) Sheet API 403 error does NOT block D1 state save (PUT returns 200 with sheetSync.ok === false)
    forceSheetsForbidden = true;
    const put3Res = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makeSampleSyncPayload({
          updatedAt: 1795138209999,
          sheetSync: {
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/sheetInt01/edit',
            checklistByCatNo: { 'CPCA-1004': false }
          }
        })
      )
    });
    assert.equal(put3Res.status, 200);
    const put3 = await put3Res.json();
    assert.equal(put3.ok, true);
    assert.equal(put3.sheetSync.ok, false);
    assert.ok(put3.sheetSync.error.includes('403'));
  });

  it('enforces PAUSE_SYNC kill-switch across /api/status, /api/state, and /api/share, and reports sheetSync.configured=false when unset', async (t) => {
    const env = await startIntegrationServers();
    t.after(() => env.close());

    const statusHttpRes = await fetch(`${env.workerBaseUrl}/api/status`, { headers: { Origin: ALLOWED_ORIGIN } });
    assert.equal(statusHttpRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(statusHttpRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(statusHttpRes.headers.get('cache-control'), 'no-store');
    const statusInitial = await statusHttpRes.json();
    assert.equal(statusInitial.ok, true);
    assert.equal(statusInitial.paused, false);
    assert.deepEqual(statusInitial.sheetSync, {
      configured: false,
      serviceAccountEmail: null,
      ownedSecondTab: true,
      huntAppend: true
    });

    const aliceToken = (await env.loginViaHttp('code_alice')).token;
    const initialPayload = makeSampleSyncPayload({
      catalogs: {
        cd_hunt_osaka_cd_cover_a1b2c3d4: {
          updatedAt: 1795138200000,
          checklist: { 'cd-01': true },
          viewMode: 'grid'
        }
      }
    });
    const seedRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(initialPayload)
    });
    assert.equal(seedRes.status, 200);
    const seedJson = await seedRes.json();
    assert.ok(seedJson.shareUrl);

    env.workerEnv.PAUSE_SYNC = 'true';

    const statusPaused = await (
      await fetch(`${env.workerBaseUrl}/api/status`, { headers: { Origin: ALLOWED_ORIGIN } })
    ).json();
    assert.equal(statusPaused.ok, true);
    assert.equal(statusPaused.paused, true);
    assert.equal(statusPaused.reason, 'manual_pause_enabled');

    const getPausedRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(getPausedRes.status, 503);
    assert.equal((await getPausedRes.json()).paused, true);

    const putPausedRes = await fetch(`${env.workerBaseUrl}/api/state`, {
      method: 'PUT',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        makeSampleSyncPayload({
          updatedAt: 1795138299999,
          catalogs: {
            cd_hunt_osaka_cd_cover_a1b2c3d4: {
              updatedAt: 1795138299999,
              checklist: { 'cd-01': false, 'cd-99': true },
              viewMode: 'single'
            }
          }
        })
      )
    });
    assert.equal(putPausedRes.status, 503);
    assert.equal((await putPausedRes.json()).paused, true);

    const storedRows = env.db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(storedRows.length, 1);
    const storedChecklist = JSON.parse(storedRows[0].state_json).catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.checklist;
    assert.deepEqual(storedChecklist, { 'cd-01': true });

    const sharePausedRes = await fetch(seedJson.shareUrl, { headers: { Origin: 'https://agent.example' } });
    assert.equal(sharePausedRes.status, 503);
    assert.equal(sharePausedRes.headers.get('access-control-allow-origin'), '*');
    assert.equal((await sharePausedRes.json()).paused, true);

    const colGetPausedRes = await fetch(`${env.workerBaseUrl}/api/collection`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(colGetPausedRes.status, 503);
    assert.equal((await colGetPausedRes.json()).paused, true);

    const colBatchPausedRes = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ id: 'own-paused-1', artist: 'A', title: 'B', category: 'OST', catNo: 'PAU-1', clientUpdatedAt: 1000 }]
      })
    });
    assert.equal(colBatchPausedRes.status, 503);
    assert.equal((await colBatchPausedRes.json()).paused, true);
    assert.equal(env.db.queryRaw("SELECT release_id FROM owned_releases WHERE github_id = '1001'").length, 0);

    const colSheetPausedRes = await fetch(`${env.workerBaseUrl}/api/collection/sheet-sync`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit' })
    });
    assert.equal(colSheetPausedRes.status, 503);
    assert.equal((await colSheetPausedRes.json()).paused, true);
  });

  it('syncs incremental owned_releases via GET /api/collection & POST /api/collection/batch with atomic sync_seq, tombstones, LWW conflicts, tenant isolation, and limits', async (t) => {
    const env = await startIntegrationServers({
      USER_HOURLY_WRITE_LIMIT: '2',
      MAX_PAYLOAD_BYTES: '4096'
    });
    t.after(() => env.close());

    const { token: aliceToken } = await env.loginViaHttp('code_alice');
    const { token: bobToken } = await env.loginViaHttp('code_bob');

    // Empty GET /api/collection and GET /api/state stays clean before any writes
    const initialCol = await (
      await fetch(`${env.workerBaseUrl}/api/collection`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
      })
    ).json();
    assert.equal(initialCol.ok, true);
    assert.deepEqual(initialCol.items, []);
    assert.equal(initialCol.latestSeq, 0);

    // Batch 1: 3 active items in 1 POST -> atomic sync_seq 1..3, 1 hourly write unit, 4 D1 row writes
    const batch1Res = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            id: 'own-a1',
            artist: 'Alice Artist',
            title: 'First Disc',
            category: 'OST',
            catNo: 'LACM-1001',
            tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'Opening' }],
            trackSource: 'manual',
            customCovers: { variants: [{ url: 'https://img.example/a1.jpg', label: 'Custom', source: 'custom' }], selectedIndex: 0 },
            clientUpdatedAt: 2000
          },
          { id: 'own-a2', artist: 'Alice Artist', title: 'Second Disc', category: 'OST', catNo: 'LACM-1002', clientUpdatedAt: 2100 },
          { id: 'own-a3', artist: 'Alice Artist', title: 'Third Disc', category: 'Rock', catNo: 'KSCL-1003', clientUpdatedAt: 2200 }
        ]
      })
    });
    assert.equal(batch1Res.status, 200);
    assert.equal(batch1Res.headers.get('cache-control'), 'no-store');
    assert.equal(batch1Res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(batch1Res.headers.get('referrer-policy'), 'no-referrer');
    const batch1Json = await batch1Res.json();
    assert.equal(batch1Json.latestSeq, 3);
    assert.deepEqual(batch1Json.accepted.map((a) => a.syncSeq), [1, 2, 3]);
    assert.deepEqual(batch1Json.conflicts, []);

    // Confirm Hunt GET /api/state remains null (user_sync_state did NOT pollute user_state)
    const aliceState = await (
      await fetch(`${env.workerBaseUrl}/api/state`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
      })
    ).json();
    assert.equal(aliceState.state, null);
    assert.equal(aliceState.updatedAt, null);

    // Confirm 1 hourly write unit used for the 3-item batch while daily_usage recorded 1 + 3 = 4 row writes
    const syncStateRow = env.db.queryRaw("SELECT next_seq, hour_writes FROM user_sync_state WHERE github_id = '1001'");
    assert.equal(syncStateRow[0].next_seq, 3);
    assert.equal(syncStateRow[0].hour_writes, 1);
    const dailyRow = env.db.queryRaw('SELECT write_count FROM daily_usage')[0];
    assert.equal(dailyRow.write_count, 4);

    // Tenant isolation: Bob sees zero items from Alice
    const bobCol = await (
      await fetch(`${env.workerBaseUrl}/api/collection?since=0`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}` }
      })
    ).json();
    assert.deepEqual(bobCol.items, []);

    // Paginated GET /api/collection?since=0&limit=2 -> hasMore=true, then ?since=2&limit=2
    const page1 = await (
      await fetch(`${env.workerBaseUrl}/api/collection?since=0&limit=2`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
      })
    ).json();
    assert.equal(page1.items.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, 2);
    assert.equal(page1.latestSeq, 3);

    const page2 = await (
      await fetch(`${env.workerBaseUrl}/api/collection?since=${page1.nextCursor}&limit=2`, {
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
      })
    ).json();
    assert.equal(page2.items.length, 1);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.items[0].id, 'own-a3');

    // Batch 2: stale offline update triggers LWW conflict + soft-delete tombstone succeeds
    const batch2Res = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { id: 'own-a1', artist: 'Alice', title: 'Stale Offline Title', category: 'OST', catNo: 'LACM-1001', clientUpdatedAt: 1500 },
          { id: 'own-a2', clientUpdatedAt: 5000, deletedAt: 5000 }
        ]
      })
    });
    assert.equal(batch2Res.status, 200);
    const batch2Json = await batch2Res.json();
    assert.equal(batch2Json.accepted.length, 1);
    assert.equal(batch2Json.accepted[0].id, 'own-a2');
    assert.equal(batch2Json.accepted[0].deletedAt, 5000);
    assert.equal(batch2Json.conflicts.length, 1);
    assert.equal(batch2Json.conflicts[0].id, 'own-a1');
    assert.equal(batch2Json.conflicts[0].serverItem.title, 'First Disc');

    // Batch 3 exceeds USER_HOURLY_WRITE_LIMIT=2 -> 429 with Retry-After
    const batch3Res = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ id: 'own-a4', artist: 'X', title: 'Y', category: 'OST', catNo: 'X-1', clientUpdatedAt: 6000 }] })
    });
    assert.equal(batch3Res.status, 429);
    assert.ok(Number(batch3Res.headers.get('retry-after')) >= 1);

    // Oversized batch > MAX_PAYLOAD_BYTES=4096 -> 413
    const hugeRes = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ id: 'huge', artist: 'A', title: 'T'.repeat(5000), category: 'Rock', catNo: 'H-1', clientUpdatedAt: 1000 }] })
    });
    assert.equal(hugeRes.status, 413);

    // >100 items or bad query params -> 400
    const badSince = await fetch(`${env.workerBaseUrl}/api/collection?since=-1`, {
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(badSince.status, 400);

    // Extended /api/share?include=collection (JSON + Markdown) excludes tombstones & strips customCovers
    const shareDefault = await (await fetch(aliceState.shareUrl, { headers: { Origin: 'https://agent.example' } })).json();
    assert.equal(shareDefault.collection, undefined);

    const shareCol = await (
      await fetch(`${aliceState.shareUrl}?include=collection`, { headers: { Origin: 'https://agent.example' } })
    ).json();
    assert.equal(shareCol.collection.count, 2); // own-a2 was soft-deleted
    const a1Share = shareCol.collection.items.find((i) => i.id === 'own-a1');
    assert.equal(a1Share.tracks[0].title, 'Opening');
    assert.equal(a1Share.customCovers, undefined);

    const shareMd = await (
      await fetch(`${aliceState.shareUrl}?include=collection&format=markdown`, { headers: { Origin: 'https://agent.example' } })
    ).text();
    assert.ok(shareMd.includes('## Owned Collection (2 releases)'));
    assert.ok(shareMd.includes('LACM-1001'));
    assert.equal(shareMd.includes('LACM-1002'), false);
  });

  it('writes 11-column Owned Collection rows via POST /api/collection/sheet-sync (#gid= aware) and reports skipped when unconfigured', async (t) => {
    const keyPair = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;

    const sheetWrites = [];
    const sheetClears = [];
    let sheetFailMode = null;
    const mockGoogleServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyText = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.col-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/ownedSheet01') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'Owned' } }] }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname.endsWith(':clear')) {
        if (sheetFailMode === 'clear') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'clear fail' }));
          return;
        }
        sheetClears.push(reqUrl.pathname);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (req.method === 'PUT' && reqUrl.pathname.includes('/v4/spreadsheets/ownedSheet01/values/')) {
        if (sheetFailMode === 'update') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'update fail' }));
          return;
        }
        sheetWrites.push({ path: reqUrl.pathname, body: JSON.parse(bodyText) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ updatedRows: 2 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const googleUrl = await listenServer(mockGoogleServer);
    t.after(() => closeServer(mockGoogleServer));

    // 1) Unconfigured service account -> { ok: false, skipped: true }
    const envNoSa = await startIntegrationServers();
    t.after(() => envNoSa.close());
    const aliceNoSa = (await envNoSa.loginViaHttp('code_alice')).token;
    const skippedRes = await (
      await fetch(`${envNoSa.workerBaseUrl}/api/collection/sheet-sync`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceNoSa}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit#gid=77' })
      })
    ).json();
    assert.equal(skippedRes.skipped, true);

    // 2) Configured service account -> clears Owned!A1:K5000 and writes 11-column header + active rows
    const env = await startIntegrationServers({
      GOOGLE_OAUTH_TOKEN_URL: `${googleUrl}/oauth/token`,
      GOOGLE_SHEETS_API_BASE_URL: googleUrl,
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'bot@demo.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: `${googleUrl}/oauth/token`
      })
    });
    t.after(() => env.close());
    const aliceToken = (await env.loginViaHttp('code_alice')).token;

    await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            id: 'own-s4',
            artist: 'zArtist',
            title: 'Game Album',
            category: 'Game',
            catNo: 'GAME-0001',
            clientUpdatedAt: 2997
          },
          {
            id: 'own-s3',
            artist: 'yama',
            title: 'zzTitle',
            category: 'Anime',
            catNo: 'SRCL-9000',
            clientUpdatedAt: 2998
          },
          {
            id: 'own-s2',
            artist: 'yama',
            title: 'slash',
            category: 'Anime',
            catNo: 'SRCL-12540',
            clientUpdatedAt: 2999
          },
          {
            id: 'own-s1',
            artist: 'yama',
            artistJa: 'ヤマ',
            title: 'slash',
            category: 'Anime',
            catNo: 'SRCL-12539',
            editionLabel: '通常盤 Regular',
            barcode: '4547366000011',
            purchasePrice: '¥1,200',
            purchaseShop: 'Book Off',
            purchaseDate: '2026-11-20',
            notes: 'With obi',
            tracks: [{ disc: 1, mediaType: 'CD', number: 1, title: 'slash' }],
            clientUpdatedAt: 3000
          }
        ]
      })
    });

    const syncRes = await (
      await fetch(`${env.workerBaseUrl}/api/collection/sheet-sync`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit#gid=77' })
      })
    ).json();
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.writtenRows, 4);
    assert.equal(syncRes.tabTitle, 'Owned');
    assert.equal(sheetClears.length, 1);
    assert.equal(sheetWrites[0].body.values[0].length, 11);
    assert.equal(sheetWrites[0].body.values[1][0], 'SRCL-12539');
    assert.equal(sheetWrites[0].body.values[1][3], 'yama (ヤマ)');
    assert.equal(sheetWrites[0].body.values[1][9], '1');

    // Empty batch -> 200 ok with accepted: []
    const emptyBatchRes = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [] })
    });
    assert.equal(emptyBatchRes.status, 200);
    assert.deepEqual((await emptyBatchRes.json()).accepted, []);

    // Stale-only batch -> accepted: [], conflicts: 1
    const staleOnlyRes = await fetch(`${env.workerBaseUrl}/api/collection/batch`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ id: 'own-s1', artist: 'yama', title: 'slash', category: 'Anime', catNo: 'SRCL-12539', clientUpdatedAt: 1 }]
      })
    });
    assert.equal(staleOnlyRes.status, 200);
    const staleOnlyJson = await staleOnlyRes.json();
    assert.deepEqual(staleOnlyJson.accepted, []);
    assert.equal(staleOnlyJson.conflicts.length, 1);

    // Clear & update failures in Sheets API -> 502 error payload
    sheetFailMode = 'clear';
    const clearFailRes = await fetch(`${env.workerBaseUrl}/api/collection/sheet-sync`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit#gid=77' })
    });
    assert.equal(clearFailRes.status, 502);

    sheetFailMode = 'update';
    const updateFailRes = await fetch(`${env.workerBaseUrl}/api/collection/sheet-sync`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit#gid=77' })
    });
    assert.equal(updateFailRes.status, 502);

    sheetFailMode = null;
    env.workerEnv.USER_HOURLY_WRITE_LIMIT = '1';
    const rateLimitedSheetRes = await fetch(`${env.workerBaseUrl}/api/collection/sheet-sync`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ googleSheetUrl: 'https://docs.google.com/spreadsheets/d/ownedSheet01/edit#gid=77' })
    });
    assert.equal(rateLimitedSheetRes.status, 429);
  });

  it('pushes and pulls 255 Owned releases across chunked batches (50/batch) and paginated deltas (200/page) in SQLite', async (t) => {
    const env = await startIntegrationServers();
    t.after(() => env.close());

    const { token: aliceToken } = await env.loginViaHttp('code_alice');
    const dbMod = require('../js/db.js');
    const collectionMod = require('../js/collection.js');
    const syncMod = require('../js/sync.js');

    const localDb = dbMod.createDbClient({ indexedDBImpl: null });
    const seedRecords = [];
    for (let i = 1; i <= 255; i++) {
      const padded = String(i).padStart(4, '0');
      seedRecords.push(
        collectionMod.createOwnedRelease({
          id: `own-scale-${padded}`,
          artist: `Scale Artist ${i}`,
          title: `Scale Release ${i}`,
          category: i % 2 === 0 ? 'Game' : 'Anime',
          catNo: `SCL-${padded}`,
          dirty: 1
        }, 10000 + i)
      );
    }
    await localDb.putOwnedReleasesBatch(seedRecords);

    let postCount = 0;
    let getCount = 0;
    const countingFetch = async (url, init = {}) => {
      const m = String(init.method || 'GET').toUpperCase();
      if (m === 'POST' && String(url).endsWith('/api/collection/batch')) postCount++;
      if (m === 'GET' && String(url).includes('/api/collection')) getCount++;
      const headers = Object.assign({}, init.headers || {}, { Origin: ALLOWED_ORIGIN });
      return fetch(url, Object.assign({}, init, { headers }));
    };

    const pushSyncRes = await syncMod.syncOwnedCollection(localDb, env.workerBaseUrl, aliceToken, countingFetch);
    assert.equal(pushSyncRes.ok, true);
    assert.equal(pushSyncRes.pushedCount, 255);
    assert.equal(postCount, 6); // 50 + 50 + 50 + 50 + 50 + 5

    const aggRows = env.db.queryRaw(
      "SELECT COUNT(*) AS cnt, MIN(sync_seq) AS minSeq, MAX(sync_seq) AS maxSeq FROM owned_releases WHERE github_id = '1001'"
    );
    assert.equal(aggRows[0].cnt, 255);
    assert.equal(aggRows[0].minSeq, 1);
    assert.equal(aggRows[0].maxSeq, 255);

    const syncMetaRow = env.db.queryRaw("SELECT next_seq, hour_writes FROM user_sync_state WHERE github_id = '1001'");
    assert.equal(syncMetaRow[0].next_seq, 255);
    assert.equal(syncMetaRow[0].hour_writes, 6); // 1 write counted per batch, not 255

    getCount = 0;
    const pullAllRes = await syncMod.pullAllCollectionDeltas(env.workerBaseUrl, aliceToken, 0, countingFetch);
    assert.equal(pullAllRes.ok, true);
    assert.equal(getCount, 2); // page 1 (200) + page 2 (55)
    assert.equal(pullAllRes.items.length, 255);
    assert.equal(pullAllRes.latestSeq, 255);
  });
});
