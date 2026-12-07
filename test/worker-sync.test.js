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
    assert.equal(preflightOk.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(preflightOk.headers.get('Referrer-Policy'), 'no-referrer');

    const secondOriginStatus = await workerFetch(
      new Request('https://sync.example/api/status', {
        headers: { Origin: 'https://mirror.example' }
      }),
      env
    );
    assert.equal(secondOriginStatus.status, 200);
    assert.equal(secondOriginStatus.headers.get('Access-Control-Allow-Origin'), 'https://mirror.example');
    assert.equal(secondOriginStatus.headers.get('Vary'), 'Origin');
    assert.equal(secondOriginStatus.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(secondOriginStatus.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(secondOriginStatus.headers.get('Cache-Control'), 'no-store');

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
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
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
    assert.equal(cbRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(cbRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(cbRes.headers.get('Referrer-Policy'), 'no-referrer');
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
    const notFoundRes = await workerFetch(new Request('https://sync.example/unknown'), env);
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(notFoundRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(notFoundRes.headers.get('Referrer-Policy'), 'no-referrer');

    const badStateMethod = await workerFetch(new Request('https://sync.example/api/state', { method: 'DELETE', headers: { Origin: DEFAULT_ORIGIN } }), env);
    assert.equal(badStateMethod.status, 405);
    assert.equal(badStateMethod.headers.get('Cache-Control'), 'no-store');

    const badStatusMethod = await workerFetch(new Request('https://sync.example/api/status', { method: 'POST', headers: { Origin: DEFAULT_ORIGIN } }), env);
    assert.equal(badStatusMethod.status, 405);
    assert.equal(badStatusMethod.headers.get('Cache-Control'), 'no-store');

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
