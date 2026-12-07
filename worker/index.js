/**
 * @fileoverview Cloudflare Worker HTTP router for Disk Crate user-specific cloud sync.
 * Delegates authentication, D1 state/collection sync, Google Sheets integration,
 * and share endpoints to modular route and helper libraries.
 */
'use strict';

const {
  SECURITY_HEADERS,
  isOriginAllowed,
  buildCorsHeaders,
  jsonResponse,
  signToken,
  verifyToken,
  getAllowedOrigins,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow
} = require('./lib/core.js');
const { validateSyncPayload, validateCollectionBatchPayload } = require('./lib/validation.js');
const {
  extractSheetIdFromUrl,
  extractRawSheetGid,
  extractSheetGidFromUrl,
  parseGoogleServiceAccount
} = require('./lib/google-sheets.js');
const { handleGetShare } = require('./routes/share.js');
const {
  handleStatus,
  handleAuthLogin,
  handleAuthCallback,
  handleGetState,
  handlePutState
} = require('./routes/auth-state.js');
const {
  handleGetCollection,
  handlePostCollectionBatch,
  handlePostCollectionSheetSync,
  handlePostHuntSheetAppend
} = require('./routes/collection-sheets.js');

/**
 * Cloudflare Worker fetch handler.
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleFetch(request, env) {
  const url = new URL(request.url);
  const method = String(request.method || 'GET').toUpperCase();
  const corsHeaders = buildCorsHeaders(request, env);
  const privateCorsHeaders = Object.assign({ 'Cache-Control': 'no-store' }, corsHeaders);
  const origin = request.headers.get('Origin');
  const nowMs = Date.now();

  if (url.pathname === '/api/share' || url.pathname.startsWith('/api/share/')) {
    const publicCorsHeaders = Object.assign(
      {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept'
      },
      SECURITY_HEADERS
    );
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: publicCorsHeaders });
    }
    if (method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, publicCorsHeaders);
    }
    let rawToken = '';
    if (url.pathname.startsWith('/api/share/')) {
      try {
        rawToken = decodeURIComponent(url.pathname.slice('/api/share/'.length).replace(/\/+$/, ''));
      } catch (err) {
        rawToken = '';
      }
    } else {
      rawToken = url.searchParams.get('token') || '';
    }
    return handleGetShare(request, url, rawToken, env, nowMs);
  }

  if (method === 'OPTIONS') {
    if (!isOriginAllowed(origin, env)) {
      return jsonResponse({ ok: false, error: 'Origin not allowed' }, 403);
    }
    return new Response(null, { status: 204, headers: Object.assign({}, SECURITY_HEADERS, corsHeaders) });
  }

  if (url.pathname.startsWith('/api/') && !isOriginAllowed(origin, env)) {
    return jsonResponse({ ok: false, error: 'Origin not allowed' }, 403);
  }

  if (url.pathname === '/auth/login') {
    if (method !== 'GET') return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, corsHeaders);
    return handleAuthLogin(url, env, nowMs);
  }

  if (url.pathname === '/auth/callback') {
    if (method !== 'GET') return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, corsHeaders);
    return handleAuthCallback(url, env, nowMs);
  }

  if (url.pathname === '/api/status') {
    if (method !== 'GET') return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
    return handleStatus(env, privateCorsHeaders, nowMs);
  }

  if (url.pathname === '/api/state') {
    if (method === 'GET') return handleGetState(request, env, privateCorsHeaders, nowMs);
    if (method === 'PUT') return handlePutState(request, env, privateCorsHeaders, nowMs);
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
  }

  if (url.pathname === '/api/collection') {
    if (method === 'GET') return handleGetCollection(request, url, env, privateCorsHeaders, nowMs);
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
  }

  if (url.pathname === '/api/collection/batch') {
    if (method === 'POST') return handlePostCollectionBatch(request, env, privateCorsHeaders, nowMs);
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
  }

  if (url.pathname === '/api/collection/sheet-sync' || url.pathname === '/api/collection/sheet-sync-v2') {
    if (method === 'POST') return handlePostCollectionSheetSync(request, env, privateCorsHeaders, nowMs);
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
  }

  if (url.pathname === '/api/hunt/sheet-append') {
    if (method === 'POST') return handlePostHuntSheetAppend(request, env, privateCorsHeaders, nowMs);
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, privateCorsHeaders);
  }

  return jsonResponse({ ok: false, error: 'Not found' }, 404, corsHeaders);
}

module.exports = {
  fetch: handleFetch,
  signToken: signToken,
  verifyToken: verifyToken,
  validateSyncPayload: validateSyncPayload,
  validateCollectionBatchPayload: validateCollectionBatchPayload,
  getAllowedOrigins: getAllowedOrigins,
  getUtcDateString: getUtcDateString,
  getNextUtcMidnightIso: getNextUtcMidnightIso,
  getHourWindow: getHourWindow,
  extractSheetIdFromUrl: extractSheetIdFromUrl,
  extractRawSheetGid: extractRawSheetGid,
  extractSheetGidFromUrl: extractSheetGidFromUrl,
  parseGoogleServiceAccount: parseGoogleServiceAccount
};
