/**
 * @fileoverview GitHub Zero-Scope OAuth (/auth/*), /api/status, and /api/state route handlers.
 */
'use strict';

const {
  DEFAULT_APP_REDIRECT_URL,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  NO_STORE_HEADERS,
  textEncoder,
  getCrypto,
  getFetch,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow,
  getRetryAfterSeconds,
  base64UrlEncodeBytes,
  signToken,
  verifyToken,
  validateRedirectUrl,
  jsonResponse,
  getLimits,
  getDailyUsage,
  incrementDailyUsage,
  checkCircuitBreaker,
  authenticateRequest
} = require('../lib/core.js');
const { validateSyncPayload } = require('../lib/validation.js');
const { parseGoogleServiceAccount, syncChecklistToGoogleSheet } = require('../lib/google-sheets.js');
const { buildShareInfo } = require('./share.js');

async function handleStatus(env, corsHeaders, nowMs) {
  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const limits = getLimits(env);
  const usage = await getDailyUsage(env && env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, false);
  const sa = parseGoogleServiceAccount(env);

  return jsonResponse(
    {
      ok: true,
      paused: circuit.paused,
      reason: circuit.reason,
      utcDate: utcDate,
      resetsAt: resetsAt,
      usage: {
        reqCount: usage.req_count,
        writeCount: usage.write_count
      },
      limits: limits,
      sheetSync: {
        configured: Boolean(sa),
        serviceAccountEmail: sa ? sa.clientEmail : null,
        ownedSecondTab: true,
        huntAppend: true
      }
    },
    200,
    corsHeaders
  );
}

async function handleAuthLogin(url, env, nowMs) {
  if (!env || !env.GITHUB_CLIENT_ID || !env.JWT_SECRET) {
    return jsonResponse({ ok: false, error: 'OAuth configuration is incomplete' }, 500, NO_STORE_HEADERS);
  }
  const redirectParam = url.searchParams.get('redirect');
  let redirectUrl = null;
  if (redirectParam !== null && redirectParam !== '') {
    redirectUrl = validateRedirectUrl(redirectParam, env);
    if (!redirectUrl) {
      return jsonResponse({ ok: false, error: 'Redirect origin not allowed' }, 400, NO_STORE_HEADERS);
    }
  }
  const nonceBytes = getCrypto().getRandomValues(new Uint8Array(16));
  const stateClaims = { purpose: 'oauth_state', nonce: base64UrlEncodeBytes(nonceBytes) };
  if (redirectUrl) {
    stateClaims.redirectUrl = redirectUrl;
  }
  const stateToken = await signToken(
    stateClaims,
    env.JWT_SECRET,
    OAUTH_STATE_TTL_SECONDS,
    nowMs
  );

  const authUrl = new URL('https://github.com/login/oauth/authorize');
  authUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', url.origin + '/auth/callback');
  authUrl.searchParams.set('state', stateToken);

  return new Response(null, {
    status: 302,
    headers: Object.assign({ Location: authUrl.toString() }, NO_STORE_HEADERS)
  });
}

async function handleAuthCallback(url, env, nowMs) {
  if (!env || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.JWT_SECRET) {
    return jsonResponse({ ok: false, error: 'OAuth configuration is incomplete' }, 500, NO_STORE_HEADERS);
  }

  const oauthErr = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const stateParam = url.searchParams.get('state');
  if (oauthErr || !code || !stateParam) {
    return jsonResponse({ ok: false, error: oauthErr || 'Missing OAuth code or state' }, 400, NO_STORE_HEADERS);
  }

  const stateClaims = await verifyToken(stateParam, env.JWT_SECRET, nowMs);
  if (!stateClaims || stateClaims.purpose !== 'oauth_state') {
    return jsonResponse({ ok: false, error: 'Invalid or expired OAuth state' }, 400, NO_STORE_HEADERS);
  }

  const fetchFn = getFetch();
  const tokenUrl = (env && env.GITHUB_OAUTH_TOKEN_URL) || 'https://github.com/login/oauth/access_token';
  const tokenRes = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code: code,
      redirect_uri: url.origin + '/auth/callback'
    })
  });
  if (!tokenRes.ok) {
    return jsonResponse({ ok: false, error: 'GitHub token exchange failed' }, 502, NO_STORE_HEADERS);
  }

  const tokenData = await tokenRes.json();
  const ghAccessToken = tokenData && tokenData.access_token;
  if (!ghAccessToken) {
    return jsonResponse({ ok: false, error: 'Missing GitHub access_token' }, 502, NO_STORE_HEADERS);
  }

  const userApiUrl = (env && env.GITHUB_USER_API_URL) || 'https://api.github.com/user';
  const userRes = await fetchFn(userApiUrl, {
    headers: {
      Authorization: 'Bearer ' + ghAccessToken,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'disk-crate-sync-worker'
    }
  });
  if (!userRes.ok) {
    return jsonResponse({ ok: false, error: 'Failed to load GitHub user profile' }, 502, NO_STORE_HEADERS);
  }

  const ghUser = await userRes.json();
  if (!ghUser || !ghUser.id || !ghUser.login) {
    return jsonResponse({ ok: false, error: 'Incomplete GitHub user profile' }, 502, NO_STORE_HEADERS);
  }

  // Zero-scope design: ghAccessToken is intentionally never stored and is discarded here.
  const sessionToken = await signToken(
    {
      purpose: 'session',
      sub: String(ghUser.id),
      login: String(ghUser.login),
      avatarUrl: String(ghUser.avatar_url || '')
    },
    env.JWT_SECRET,
    SESSION_TTL_SECONDS,
    nowMs
  );

  let redirectBase = (env && env.APP_REDIRECT_URL) || DEFAULT_APP_REDIRECT_URL;
  if (stateClaims.redirectUrl) {
    const verifiedRedirect = validateRedirectUrl(stateClaims.redirectUrl, env);
    if (verifiedRedirect) {
      redirectBase = verifiedRedirect;
    }
  }
  return new Response(null, {
    status: 302,
    headers: Object.assign({ Location: redirectBase + '#auth_token=' + encodeURIComponent(sessionToken) }, NO_STORE_HEADERS)
  });
}

async function handleGetState(request, env, corsHeaders, nowMs) {
  const claims = await authenticateRequest(request, env, nowMs);
  if (!claims) {
    return jsonResponse({ ok: false, error: 'Unauthorized' }, 401, corsHeaders);
  }
  if (!env || !env.DB) {
    return jsonResponse({ ok: false, error: 'D1 database binding is missing' }, 500, corsHeaders);
  }

  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const usage = await getDailyUsage(env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, false);
  if (circuit.paused) {
    return jsonResponse({ ok: false, paused: true, reason: circuit.reason, resetsAt: resetsAt }, 503, corsHeaders);
  }

  await incrementDailyUsage(env.DB, utcDate, false);
  const row = await env.DB
    .prepare('SELECT github_id, github_login, state_json, updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')
    .bind(String(claims.sub))
    .first();

  let parsedState = null;
  if (row && typeof row.state_json === 'string') {
    try {
      parsedState = JSON.parse(row.state_json);
    } catch (err) {
      parsedState = null;
    }
  }

  const shareInfo = await buildShareInfo(request, claims, env, nowMs);

  return jsonResponse(
    {
      ok: true,
      paused: false,
      user: {
        id: String(claims.sub),
        login: String(claims.login),
        avatarUrl: String(claims.avatarUrl || '')
      },
      state: parsedState,
      updatedAt: row ? Number(row.updated_at) : null,
      resetsAt: resetsAt,
      shareToken: shareInfo.shareToken,
      shareUrl: shareInfo.shareUrl
    },
    200,
    corsHeaders
  );
}

async function handlePutState(request, env, corsHeaders, nowMs) {
  const claims = await authenticateRequest(request, env, nowMs);
  if (!claims) {
    return jsonResponse({ ok: false, error: 'Unauthorized' }, 401, corsHeaders);
  }
  if (!env || !env.DB) {
    return jsonResponse({ ok: false, error: 'D1 database binding is missing' }, 500, corsHeaders);
  }

  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const limits = getLimits(env);
  const usage = await getDailyUsage(env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, true);
  if (circuit.paused) {
    return jsonResponse({ ok: false, paused: true, reason: circuit.reason, resetsAt: resetsAt }, 503, corsHeaders);
  }

  const rawBody = await request.text();
  const payloadBytes = textEncoder.encode(rawBody).length;
  if (payloadBytes > limits.maxPayloadBytes) {
    return jsonResponse(
      { ok: false, error: 'Payload exceeds maximum allowed size', maxBytes: limits.maxPayloadBytes },
      413,
      corsHeaders
    );
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'Request body must be valid JSON' }, 400, corsHeaders);
  }

  const validation = validateSyncPayload(parsedBody);
  if (!validation.valid) {
    return jsonResponse({ ok: false, error: validation.error }, 400, corsHeaders);
  }

  const hourWindow = getHourWindow(nowMs);
  const existingUser = await env.DB
    .prepare('SELECT updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')
    .bind(String(claims.sub))
    .first();

  if (
    existingUser &&
    Number(existingUser.hour_window) === hourWindow &&
    Number(existingUser.hour_writes) >= limits.userHourlyWriteLimit
  ) {
    const retryAfter = getRetryAfterSeconds(nowMs);
    return jsonResponse(
      {
        ok: false,
        error: 'rate_limit_exceeded',
        retryAfterSeconds: retryAfter
      },
      429,
      Object.assign({ 'Retry-After': String(retryAfter) }, corsHeaders)
    );
  }

  const sheetSyncReq = parsedBody.sheetSync || null;
  if (Object.prototype.hasOwnProperty.call(parsedBody, 'sheetSync')) {
    delete parsedBody.sheetSync;
  }

  const canonicalJson = JSON.stringify(parsedBody);
  await incrementDailyUsage(env.DB, utcDate, true);
  await env.DB
    .prepare(
      'INSERT INTO user_state (github_id, github_login, state_json, updated_at, hour_window, hour_writes) ' +
      'VALUES (?, ?, ?, ?, ?, 1) ' +
      'ON CONFLICT(github_id) DO UPDATE SET ' +
      'github_login = excluded.github_login, ' +
      'state_json = excluded.state_json, ' +
      'updated_at = excluded.updated_at, ' +
      'hour_window = excluded.hour_window, ' +
      'hour_writes = CASE ' +
      'WHEN user_state.hour_window = excluded.hour_window THEN user_state.hour_writes + 1 ' +
      'ELSE 1 END'
    )
    .bind(String(claims.sub), String(claims.login), canonicalJson, nowMs, hourWindow)
    .run();

  const shareInfo = await buildShareInfo(request, claims, env, nowMs);
  const resBody = {
    ok: true,
    paused: false,
    updatedAt: nowMs,
    resetsAt: resetsAt,
    shareToken: shareInfo.shareToken,
    shareUrl: shareInfo.shareUrl
  };
  if (sheetSyncReq) {
    resBody.sheetSync = await syncChecklistToGoogleSheet(sheetSyncReq, env, nowMs);
  }

  return jsonResponse(resBody, 200, corsHeaders);
}

module.exports = {
  handleStatus: handleStatus,
  handleAuthLogin: handleAuthLogin,
  handleAuthCallback: handleAuthCallback,
  handleGetState: handleGetState,
  handlePutState: handlePutState
};
