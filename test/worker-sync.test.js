'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  fetch: workerFetch,
  signToken,
  verifyToken,
  validateSyncPayload,
  getAllowedOrigins,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow,
  extractRawSheetGid
} = require('../worker/index.js');

const DEFAULT_ORIGIN = 'https://dopingus-build.github.io';
const DEFAULT_REDIRECT = 'https://dopingus-build.github.io/disk-crate/';
const TEST_JWT_SECRET = 'test-hmac-secret-at-least-32-bytes-long-012345';

function createMockD1() {
  const dailyUsage = new Map();
  const userState = new Map();

  function cloneRow(row) {
    return row ? Object.assign({}, row) : null;
  }

  return {
    dailyUsage,
    userState,
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...params) {
          return {
            async first() {
              if (normalized.startsWith('SELECT utc_date, req_count, write_count FROM daily_usage WHERE utc_date = ?')) {
                return cloneRow(dailyUsage.get(params[0]));
              }
              if (normalized.startsWith('SELECT github_id, github_login, state_json, updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')) {
                return cloneRow(userState.get(params[0]));
              }
              if (normalized.startsWith('SELECT github_login, state_json, updated_at FROM user_state WHERE github_id = ?')) {
                return cloneRow(userState.get(params[0]));
              }
              if (normalized.startsWith('SELECT updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')) {
                const row = userState.get(params[0]);
                return row
                  ? { updated_at: row.updated_at, hour_window: row.hour_window, hour_writes: row.hour_writes }
                  : null;
              }
              throw new Error('Unhandled mock D1 first() query: ' + normalized);
            },
            async run() {
              if (normalized.startsWith('INSERT INTO daily_usage')) {
                const [utcDate, writeDelta] = params;
                const existing = dailyUsage.get(utcDate);
                if (existing) {
                  existing.req_count += 1;
                  existing.write_count += Number(writeDelta) || 0;
                } else {
                  dailyUsage.set(utcDate, {
                    utc_date: utcDate,
                    req_count: 1,
                    write_count: Number(writeDelta) || 0
                  });
                }
                return { success: true };
              }
              if (normalized.startsWith('INSERT INTO user_state')) {
                const [githubId, githubLogin, stateJson, updatedAt, hourWindow] = params;
                const existing = userState.get(githubId);
                if (existing) {
                  const nextWrites = existing.hour_window === hourWindow ? existing.hour_writes + 1 : 1;
                  existing.github_login = githubLogin;
                  existing.state_json = stateJson;
                  existing.updated_at = updatedAt;
                  existing.hour_window = hourWindow;
                  existing.hour_writes = nextWrites;
                } else {
                  userState.set(githubId, {
                    github_id: githubId,
                    github_login: githubLogin,
                    state_json: stateJson,
                    updated_at: updatedAt,
                    hour_window: hourWindow,
                    hour_writes: 1
                  });
                }
                return { success: true };
              }
              throw new Error('Unhandled mock D1 run() query: ' + normalized);
            }
          };
        }
      };
    }
  };
}

function makeEnv(overrides = {}) {
  return Object.assign(
    {
      DB: createMockD1(),
      ALLOWED_ORIGINS: DEFAULT_ORIGIN,
      APP_REDIRECT_URL: DEFAULT_REDIRECT,
      GITHUB_CLIENT_ID: 'gh-client-id-123',
      GITHUB_CLIENT_SECRET: 'gh-client-secret-456',
      JWT_SECRET: TEST_JWT_SECRET,
      DAILY_REQ_LIMIT: '80000',
      DAILY_WRITE_LIMIT: '80000',
      USER_HOURLY_WRITE_LIMIT: '60',
      MAX_PAYLOAD_BYTES: '131072',
      PAUSE_SYNC: 'false'
    },
    overrides
  );
}

function makeValidPayload(overrides = {}) {
  return Object.assign(
    {
      schemaVersion: 1,
      updatedAt: 1795138200000,
      activeCatalogUrl: 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json',
      catalogs: {
        cd_hunt_osaka_cd_cover_a1b2c3d4: {
          updatedAt: 1795138200000,
          checklist: { 'cd-01': true },
          customCovers: {
            'cd-01': {
              variants: [{ url: 'https://custom.example/cover.jpg', label: '通常盤 Regular', source: 'custom', isRegular: true }],
              selectedIndex: 0
            }
          },
          selectedVariants: {
            'cd-02': { url: 'https://coverartarchive.org/release/abc/front-500', selectedIndex: 0 }
          },
          viewMode: 'grid',
          noteDismissed: false
        }
      }
    },
    overrides
  );
}

describe('Worker files, Wrangler ESM wrapper, and SQL schema', () => {
  it('ships valid worker/index.mjs, worker/schema.sql, and .gitignore entries', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'worker', 'schema.sql'), 'utf8');
    assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS user_state'));
    assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS daily_usage'));

    const gitignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('.dev.vars'));
    assert.ok(gitignore.includes('.wrangler/'));

    const mod = await import('../worker/index.mjs');
    assert.equal(typeof mod.default.fetch, 'function');
  });
});

describe('Date, hour window, and HMAC-SHA256 JWT helpers', () => {
  it('computes UTC date string, next UTC midnight ISO, and hour window deterministically', () => {
    const ts = Date.UTC(2026, 10, 20, 23, 59, 30);
    assert.equal(getUtcDateString(ts), '2026-11-20');
    assert.equal(getNextUtcMidnightIso(ts), '2026-11-21T00:00:00Z');
    assert.equal(getHourWindow(ts), Math.floor(ts / 3600000));
  });

  it('signs and verifies HMAC-SHA256 tokens and rejects tampered or expired tokens', async () => {
    const baseMs = Date.UTC(2026, 10, 20, 12, 0, 0);
    await assert.rejects(() => signToken({ sub: '1' }, ''), /JWT secret/);

    const token = await signToken({ purpose: 'session', sub: '42', login: 'topaz-lidiera' }, TEST_JWT_SECRET, 60, baseMs);
    const verified = await verifyToken(token, TEST_JWT_SECRET, baseMs + 30 * 1000);
    assert.equal(verified.sub, '42');
    assert.equal(verified.login, 'topaz-lidiera');
    assert.equal(verified.purpose, 'session');

    // Expired
    assert.equal(await verifyToken(token, TEST_JWT_SECRET, baseMs + 60 * 1000), null);

    // Tampered payload
    const parts = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ purpose: 'session', sub: '999', exp: verified.exp + 100 })).toString('base64url');
    assert.equal(await verifyToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`, TEST_JWT_SECRET, baseMs), null);

    // Wrong algorithm header / malformed tokens
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    assert.equal(await verifyToken(`${algNoneHeader}.${parts[1]}.${parts[2]}`, TEST_JWT_SECRET, baseMs), null);
    assert.equal(await verifyToken('not-three-parts', TEST_JWT_SECRET, baseMs), null);
    assert.equal(await verifyToken('bad!header.payload.sig', TEST_JWT_SECRET, baseMs), null);
    assert.equal(await verifyToken(null, TEST_JWT_SECRET, baseMs), null);
    assert.equal(await verifyToken(token, '', baseMs), null);
  });
});

describe('Sync payload validation (validateSyncPayload)', () => {
  it('accepts valid payloads and rejects malformed top-level or catalog fields', () => {
    assert.deepEqual(validateSyncPayload(makeValidPayload()), { valid: true });
    assert.equal(validateSyncPayload(null).valid, false);
    assert.equal(validateSyncPayload([]).valid, false);
    assert.equal(validateSyncPayload(makeValidPayload({ schemaVersion: 2 })).valid, false);
    assert.equal(validateSyncPayload(makeValidPayload({ updatedAt: -1 })).valid, false);
    assert.equal(validateSyncPayload(makeValidPayload({ activeCatalogUrl: 123 })).valid, false);
    assert.equal(validateSyncPayload(makeValidPayload({ activeCatalogUrl: 'a'.repeat(2049) })).valid, false);
    assert.equal(validateSyncPayload(makeValidPayload({ catalogs: null })).valid, false);

    assert.equal(validateSyncPayload(makeValidPayload({ catalogs: { bad_prefix: {} } })).valid, false);
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: null } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { updatedAt: -5 } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { checklist: 'bad' } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { customCovers: 'bad' } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(
        makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { customCovers: { 'cd-01': {} } } } })
      ).valid,
      false
    );
    assert.equal(
      validateSyncPayload(
        makeValidPayload({
          catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { customCovers: { 'cd-01': { variants: [{ url: '  ' }] } } } }
        })
      ).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { selectedVariants: 'bad' } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { viewMode: 'list' } } })).valid,
      false
    );
    assert.equal(
      validateSyncPayload(makeValidPayload({ catalogs: { cd_hunt_osaka_cd_cover_a1b2c3d4: { noteDismissed: 'yes' } } })).valid,
      false
    );
  });
});

describe('CORS origin checks and preflight handling', () => {
  it('parses comma-separated ALLOWED_ORIGINS with legacy ALLOWED_ORIGIN and default fallbacks', () => {
    assert.deepEqual(getAllowedOrigins({}), [DEFAULT_ORIGIN]);
    assert.deepEqual(getAllowedOrigins({ ALLOWED_ORIGINS: '  ,  ' }), [DEFAULT_ORIGIN]);
    assert.deepEqual(getAllowedOrigins({ ALLOWED_ORIGIN: 'https://legacy.example/' }), ['https://legacy.example']);
    assert.deepEqual(
      getAllowedOrigins({ ALLOWED_ORIGINS: ' https://dopingus-build.github.io/ , https://cd.example:8443 ' }),
      ['https://dopingus-build.github.io', 'https://cd.example:8443']
    );
  });

  it('handles OPTIONS preflight, comma-separated origins/localhost flag, and blocks foreign origins with 403', async () => {
    const env = makeEnv({
      ALLOWED_ORIGINS: `${DEFAULT_ORIGIN}, https://mirror.example/`,
      ALLOW_LOCALHOST: 'false'
    });

    const preflightOk = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'OPTIONS',
        headers: { Origin: DEFAULT_ORIGIN }
      }),
      env
    );
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('Access-Control-Allow-Origin'), DEFAULT_ORIGIN);
    assert.equal(preflightOk.headers.get('Vary'), 'Origin');

    const secondOriginStatus = await workerFetch(
      new Request('https://sync.example/api/status', {
        headers: { Origin: 'https://mirror.example' }
      }),
      env
    );
    assert.equal(secondOriginStatus.status, 200);
    assert.equal(secondOriginStatus.headers.get('Access-Control-Allow-Origin'), 'https://mirror.example');
    assert.equal(secondOriginStatus.headers.get('Vary'), 'Origin');

    const preflightEvil = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' }
      }),
      env
    );
    assert.equal(preflightEvil.status, 403);

    const apiEvil = await workerFetch(
      new Request('https://sync.example/api/status', {
        headers: { Origin: 'https://evil.example' }
      }),
      env
    );
    assert.equal(apiEvil.status, 403);

    const localBlocked = await workerFetch(
      new Request('https://sync.example/api/status', {
        headers: { Origin: 'http://localhost:8080' }
      }),
      env
    );
    assert.equal(localBlocked.status, 403);

    const localAllowed = await workerFetch(
      new Request('https://sync.example/api/status', {
        headers: { Origin: 'http://localhost:8080' }
      }),
      makeEnv({ ALLOW_LOCALHOST: 'true' })
    );
    assert.equal(localAllowed.status, 200);
    assert.equal(localAllowed.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080');
  });
});

describe('Zero-Scope GitHub OAuth flow (/auth/login & /auth/callback)', () => {
  it('redirects /auth/login to GitHub without any scope parameter and validates redirect & config', async () => {
    const env = makeEnv({ ALLOWED_ORIGINS: `${DEFAULT_ORIGIN}, https://mirror.example` });
    const res = await workerFetch(new Request('https://sync.example/auth/login'), env);
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('Location'));
    assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(location.searchParams.get('client_id'), 'gh-client-id-123');
    assert.equal(location.searchParams.get('redirect_uri'), 'https://sync.example/auth/callback');
    assert.equal(location.searchParams.get('scope'), null);

    const stateClaims = await verifyToken(location.searchParams.get('state'), TEST_JWT_SECRET);
    assert.equal(stateClaims.purpose, 'oauth_state');
    assert.equal(stateClaims.redirectUrl, undefined);

    // Valid custom redirect from ALLOWED_ORIGINS embeds sanitized URL (without hash) in state
    const customLogin = await workerFetch(
      new Request('https://sync.example/auth/login?redirect=' + encodeURIComponent('https://mirror.example/disk-crate/?catalog=foo#old')),
      env
    );
    assert.equal(customLogin.status, 302);
    const customState = new URL(customLogin.headers.get('Location')).searchParams.get('state');
    const customClaims = await verifyToken(customState, TEST_JWT_SECRET);
    assert.equal(customClaims.redirectUrl, 'https://mirror.example/disk-crate/?catalog=foo');

    // Disallowed, non-http(s), or invalid ?redirect= values return 400
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/login?redirect=https://evil.example/'), env)).status,
      400
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/login?redirect=javascript:alert(1)'), env)).status,
      400
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/login?redirect=not-a-valid-url'), env)).status,
      400
    );

    const badConfig = await workerFetch(new Request('https://sync.example/auth/login'), makeEnv({ GITHUB_CLIENT_ID: '' }));
    assert.equal(badConfig.status, 500);

    const badMethod = await workerFetch(new Request('https://sync.example/auth/login', { method: 'POST' }), env);
    assert.equal(badMethod.status, 405);
  });

  it('exchanges OAuth code, fetches GitHub identity, discards GitHub token, and returns usable session JWT', async (t) => {
    const env = makeEnv();
    const loginRes = await workerFetch(new Request('https://sync.example/auth/login'), env);
    const state = new URL(loginRes.headers.get('Location')).searchParams.get('state');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === 'https://github.com/login/oauth/access_token') {
        return {
          ok: true,
          async json() {
            return { access_token: 'gho_secret_ephemeral_token' };
          }
        };
      }
      if (String(url) === 'https://api.github.com/user') {
        return {
          ok: true,
          async json() {
            return { id: 98765, login: 'octofan', avatar_url: 'https://avatars.example/u/98765' };
          }
        };
      }
      throw new Error('Unexpected fetch URL: ' + url);
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const cbRes = await workerFetch(
      new Request(`https://sync.example/auth/callback?code=oauth_code_1&state=${encodeURIComponent(state)}`),
      env
    );
    assert.equal(cbRes.status, 302);
    const redirectLocation = cbRes.headers.get('Location');
    assert.ok(redirectLocation.startsWith(DEFAULT_REDIRECT + '#auth_token='));
    const sessionJwt = decodeURIComponent(redirectLocation.split('#auth_token=')[1]);

    const claims = await verifyToken(sessionJwt, TEST_JWT_SECRET);
    assert.equal(claims.purpose, 'session');
    assert.equal(claims.sub, '98765');
    assert.equal(claims.login, 'octofan');

    // GitHub access token must never be stored in D1
    assert.equal(JSON.stringify(Array.from(env.DB.userState.entries())).includes('gho_secret_ephemeral_token'), false);

    // Minted JWT immediately authenticates GET /api/state
    const stateRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
      }),
      env
    );
    assert.equal(stateRes.status, 200);
    const stateBody = await stateRes.json();
    assert.equal(stateBody.user.login, 'octofan');
    assert.equal(stateBody.state, null);
  });

  it('rejects invalid OAuth callback parameters, state mismatches, missing config, and GitHub failures', async (t) => {
    const env = makeEnv();
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/callback'), makeEnv({ GITHUB_CLIENT_SECRET: '' }))).status,
      500
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/callback', { method: 'POST' }), env)).status,
      405
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/callback?error=access_denied'), env)).status,
      400
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/auth/callback?code=abc&state=tampered'), env)).status,
      400
    );

    const wrongPurposeState = await signToken({ purpose: 'session', sub: '1', login: 'a' }, TEST_JWT_SECRET, 60);
    assert.equal(
      (await workerFetch(new Request(`https://sync.example/auth/callback?code=abc&state=${wrongPurposeState}`), env)).status,
      400
    );

    const validState = await signToken({ purpose: 'oauth_state', nonce: 'n' }, TEST_JWT_SECRET, 60);
    const origFetch = globalThis.fetch;
    let mode = 'token_http_500';
    globalThis.fetch = async (url) => {
      if (String(url).includes('/login/oauth/access_token')) {
        if (mode === 'token_http_500') return { ok: false, status: 500 };
        if (mode === 'missing_token') return { ok: true, async json() { return {}; } };
        return { ok: true, async json() { return { access_token: 'gho_ok' }; } };
      }
      if (String(url).includes('/user')) {
        if (mode === 'user_http_500') return { ok: false, status: 500 };
        if (mode === 'user_incomplete') return { ok: true, async json() { return { id: 1 }; } };
      }
      throw new Error('unexpected');
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    for (const nextMode of ['token_http_500', 'missing_token', 'user_http_500', 'user_incomplete']) {
      mode = nextMode;
      const res = await workerFetch(
        new Request(`https://sync.example/auth/callback?code=c1&state=${encodeURIComponent(validState)}`),
        env
      );
      assert.equal(res.status, 502, `Expected 502 for ${nextMode}`);
    }
  });
});

describe('State API (/api/state GET/PUT), validation, and size guards', () => {
  it('enforces authentication, method routing, D1 binding, corrupted JSON recovery, 413 payload limit, and 400 validation', async () => {
    const env = makeEnv({ MAX_PAYLOAD_BYTES: '500' });
    const sessionJwt = await signToken({ purpose: 'session', sub: '101', login: 'alice' }, TEST_JWT_SECRET, 3600);
    const oauthStateJwt = await signToken({ purpose: 'oauth_state', nonce: 'xyz' }, TEST_JWT_SECRET, 600);

    // 404 & 405
    assert.equal((await workerFetch(new Request('https://sync.example/unknown'), env)).status, 404);
    assert.equal(
      (await workerFetch(new Request('https://sync.example/api/state', { method: 'DELETE', headers: { Origin: DEFAULT_ORIGIN } }), env)).status,
      405
    );
    assert.equal(
      (await workerFetch(new Request('https://sync.example/api/status', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN } }), env)).status,
      405
    );

    // 401 checks
    assert.equal(
      (await workerFetch(new Request('https://sync.example/api/state', { headers: { Origin: DEFAULT_ORIGIN } }), env)).status,
      401
    );
    assert.equal(
      (
        await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + oauthStateJwt },
            body: '{}'
          }),
          env
        )
      ).status,
      401
    );

    // Missing D1 binding -> 500
    assert.equal(
      (
        await workerFetch(
          new Request('https://sync.example/api/state', {
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
          }),
          makeEnv({ DB: null })
        )
      ).status,
      500
    );
    assert.equal(
      (
        await workerFetch(
          new Request('https://sync.example/api/state', {
            method: 'PUT',
            headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
            body: '{}'
          }),
          makeEnv({ DB: null })
        )
      ).status,
      500
    );

    // 413 oversized payload
    const hugeRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify(makeValidPayload({ activeCatalogUrl: 'https://example.com/' + 'x'.repeat(600) }))
      }),
      env
    );
    assert.equal(hugeRes.status, 413);

    // 400 malformed JSON & invalid schema
    const badJsonRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: '{invalid'
      }),
      env
    );
    assert.equal(badJsonRes.status, 400);

    const badSchemaRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify({ schemaVersion: 99, catalogs: {} })
      }),
      env
    );
    assert.equal(badSchemaRes.status, 400);

    // Valid PUT -> GET round-trip (raise max bytes first so sample fits cleanly)
    const normalEnv = makeEnv();
    const putOk = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt },
        body: JSON.stringify(makeValidPayload())
      }),
      normalEnv
    );
    assert.equal(putOk.status, 200);
    const putData = await putOk.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.paused, false);

    const getOk = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
      }),
      normalEnv
    );
    assert.equal(getOk.status, 200);
    const getData = await getOk.json();
    assert.deepEqual(getData.state.catalogs.cd_hunt_osaka_cd_cover_a1b2c3d4.checklist, { 'cd-01': true });

    // Corrupted JSON stored in DB falls back cleanly to state: null
    normalEnv.DB.userState.get('101').state_json = '{corrupt';
    const getCorrupt = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + sessionJwt }
      }),
      normalEnv
    );
    assert.equal(getCorrupt.status, 200);
    assert.equal((await getCorrupt.json()).state, null);
  });
});

describe('Per-user hourly rate limiting & daily free-tier self-pausing circuit breaker', () => {
  it('enforces USER_HOURLY_WRITE_LIMIT (429) and resets automatically in the next UTC hour', async (t) => {
    const startMs = Date.UTC(2026, 10, 20, 10, 15, 0);
    t.mock.timers.enable({ apis: ['Date'], now: startMs });

    const env = makeEnv({ USER_HOURLY_WRITE_LIMIT: '2' });
    const jwt = await signToken({ purpose: 'session', sub: '555', login: 'alice' }, TEST_JWT_SECRET, 86400);
    const payloadStr = JSON.stringify(makeValidPayload());

    for (let i = 0; i < 2; i++) {
      const okRes = await workerFetch(
        new Request('https://sync.example/api/state', {
          method: 'PUT',
          headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
          body: payloadStr
        }),
        env
      );
      assert.equal(okRes.status, 200);
    }

    // 3rd write in same hour -> 429 without consuming another daily write
    const blockedRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
        body: payloadStr
      }),
      env
    );
    assert.equal(blockedRes.status, 429);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.error, 'rate_limit_exceeded');
    assert.ok(blockedBody.retryAfterSeconds > 0);
    assert.equal(env.DB.dailyUsage.get('2026-11-20').write_count, 2);

    // Advance into next hour -> succeeds and resets hour_writes to 1
    t.mock.timers.tick(46 * 60 * 1000);
    const nextHourRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
        body: payloadStr
      }),
      env
    );
    assert.equal(nextHourRes.status, 200);
    assert.equal(env.DB.userState.get('555').hour_writes, 1);
  });

  it('self-pauses on daily write/req limits until UTC midnight reset and obeys PAUSE_SYNC switch', async (t) => {
    const day1Ms = Date.UTC(2026, 10, 20, 23, 50, 0);
    t.mock.timers.enable({ apis: ['Date'], now: day1Ms });

    const env = makeEnv({ DAILY_WRITE_LIMIT: '2', DAILY_REQ_LIMIT: '4' });
    const jwt = await signToken({ purpose: 'session', sub: '777', login: 'bob' }, TEST_JWT_SECRET, 7 * 86400);
    const payloadStr = JSON.stringify(makeValidPayload());

    // 2 writes hit DAILY_WRITE_LIMIT (req_count=2, write_count=2)
    for (let i = 0; i < 2; i++) {
      assert.equal(
        (
          await workerFetch(
            new Request('https://sync.example/api/state', {
              method: 'PUT',
              headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
              body: payloadStr
            }),
            env
          )
        ).status,
        200
      );
    }

    // 3rd write -> paused (503) because write_count >= 2
    const writePaused = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
        body: payloadStr
      }),
      env
    );
    assert.equal(writePaused.status, 503);
    assert.deepEqual(await writePaused.json(), {
      ok: false,
      paused: true,
      reason: 'daily_free_tier_limit_reached',
      resetsAt: '2026-11-21T00:00:00Z'
    });

    // Reads continue until DAILY_REQ_LIMIT (req_count goes 2 -> 3 -> 4)
    for (let i = 0; i < 2; i++) {
      assert.equal(
        (
          await workerFetch(
            new Request('https://sync.example/api/state', {
              headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }
            }),
            env
          )
        ).status,
        200
      );
    }

    // Now req_count === 4 === DAILY_REQ_LIMIT -> GET pauses & /api/status reports paused
    const getPaused = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }
      }),
      env
    );
    assert.equal(getPaused.status, 503);
    assert.equal((await getPaused.json()).paused, true);

    const statusPaused = await workerFetch(
      new Request('https://sync.example/api/status', { headers: { Origin: DEFAULT_ORIGIN } }),
      env
    );
    assert.equal(statusPaused.status, 200);
    const statusJson = await statusPaused.json();
    assert.equal(statusJson.paused, true);
    assert.equal(statusJson.reason, 'daily_free_tier_limit_reached');

    // Cross UTC midnight -> new date row resets counters & unpauses automatically
    t.mock.timers.tick(15 * 60 * 1000);
    const statusNextDay = await workerFetch(
      new Request('https://sync.example/api/status', { headers: { Origin: DEFAULT_ORIGIN } }),
      env
    );
    const nextDayJson = await statusNextDay.json();
    assert.equal(nextDayJson.paused, false);
    assert.equal(nextDayJson.utcDate, '2026-11-21');

    const writeNextDay = await workerFetch(
      new Request('https://sync.example/api/state', {
        method: 'PUT',
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt },
        body: payloadStr
      }),
      env
    );
    assert.equal(writeNextDay.status, 200);

    // Manual PAUSE_SYNC="true" kill switch
    const manualPausedEnv = makeEnv({ DB: env.DB, PAUSE_SYNC: 'true' });
    const manualRes = await workerFetch(
      new Request('https://sync.example/api/state', {
        headers: { Origin: DEFAULT_ORIGIN, Authorization: 'Bearer ' + jwt }
      }),
      manualPausedEnv
    );
    assert.equal(manualRes.status, 503);
    assert.equal((await manualRes.json()).reason, 'manual_pause_enabled');
    const manualStatus = await (
      await workerFetch(
        new Request('https://sync.example/api/status', { headers: { Origin: DEFAULT_ORIGIN } }),
        manualPausedEnv
      )
    ).json();
    assert.equal(manualStatus.paused, true);
    assert.equal(manualStatus.reason, 'manual_pause_enabled');
  });
});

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
      assert.equal((await workerFetch(new Request('https://sync.example/api/hunt/sheet-append', { method: 'GET', headers: { Origin: DEFAULT_ORIGIN } }), env)).status, 405);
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
    } finally {
      globalThis.fetch = prevFetch;
      sqlite.close();
    }
  });
});
