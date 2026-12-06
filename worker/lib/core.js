/**
 * @fileoverview Core Cloudflare Worker configuration constants, cryptographic JWT
 * helpers, origin/CORS guards, D1 quota circuit breaker, and request auth.
 */
'use strict';

const DEFAULT_ALLOWED_ORIGIN = 'https://dopingus-build.github.io';
const DEFAULT_APP_REDIRECT_URL = 'https://dopingus-build.github.io/disk-crate/';
const DEFAULT_DAILY_REQ_LIMIT = 80000;
const DEFAULT_DAILY_WRITE_LIMIT = 80000;
const DEFAULT_USER_HOURLY_WRITE_LIMIT = 60;
const DEFAULT_MAX_PAYLOAD_BYTES = 131072;
const OAUTH_STATE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SHARE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEET_CAT_CODE_REGEX = /\b([A-Z]{2,6}-\d{3,6}(?:[~～〜]\d+)?)\b/g;
const STORAGE_PREFIX_REGEX = /^cd_hunt_[a-z0-9_]+_[0-9a-f]{8}$/;
const RELEASE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_BARCODE_REGEX = /^\d{8,14}$/;
const VALID_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_TRACK_SOURCES = new Set(['catalog', 'manual', 'musicbrainz', 'itunes']);
const VALID_MEDIA_TYPES = new Set(['CD', 'BD', 'DVD', 'Digital']);
const PROHIBITED_DOMAINS = ['vgmdb.net', 'wikia.nocookie.net', 'fandom.com', 'cdjapan.co.jp'];
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const NO_STORE_HEADERS = Object.assign({ 'Cache-Control': 'no-store' }, SECURITY_HEADERS);
const MAX_COLLECTION_BATCH_ITEMS = 100;
const MAX_HUNT_ADDITIONS = 200;
const DEFAULT_OWNED_SHEET_TAB_TITLE = 'Owned Collection';
const OWNED_SHEET_HEADERS = [
  'Catalog Number',
  'Edition',
  'Category',
  'Artist',
  'Title',
  'Barcode',
  'Purchase Price',
  'Purchase Shop',
  'Purchase Date',
  'Track Count',
  'Notes'
];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getCrypto() {
  return typeof crypto !== 'undefined' ? crypto : globalThis.crypto;
}

function getFetch() {
  return typeof fetch !== 'undefined' ? fetch : globalThis.fetch;
}

function parsePositiveInt(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Format a timestamp in milliseconds to UTC date string `YYYY-MM-DD`.
 * @param {number} [nowMs]
 * @returns {string}
 */
function getUtcDateString(nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Compute ISO timestamp for the next UTC midnight reset (`00:00:00.000Z`).
 * @param {number} [nowMs]
 * @returns {string}
 */
function getNextUtcMidnightIso(nowMs) {
  const d = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
  const nextMidnightMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  return new Date(nextMidnightMs).toISOString().replace('.000Z', 'Z');
}

/**
 * Compute integer UTC hour window index for per-user rate limiting.
 * @param {number} [nowMs]
 * @returns {number}
 */
function getHourWindow(nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  return Math.floor(ms / 3600000);
}

function getRetryAfterSeconds(nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  const nextHourMs = (getHourWindow(ms) + 1) * 3600000;
  return Math.max(1, Math.ceil((nextHourMs - ms) / 1000));
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeToBytes(str) {
  const s = String(str || '');
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlEncodeString(str) {
  return base64UrlEncodeBytes(textEncoder.encode(str));
}

function base64UrlDecodeToString(str) {
  return textDecoder.decode(base64UrlDecodeToBytes(str));
}

async function importHmacKey(secret) {
  return getCrypto().subtle.importKey(
    'raw',
    textEncoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/**
 * Sign a compact HMAC-SHA256 JWT.
 * @param {object} payload
 * @param {string} secret
 * @param {number} [ttlSeconds=2592000]
 * @param {number} [nowMs]
 * @returns {Promise<string>}
 */
async function signToken(payload, secret, ttlSeconds, nowMs) {
  if (!secret) {
    throw new Error('JWT secret is required');
  }
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  const iat = Math.floor(ms / 1000);
  const ttl = typeof ttlSeconds === 'number' ? ttlSeconds : SESSION_TTL_SECONDS;
  const claims = Object.assign({ iat: iat, exp: iat + ttl }, payload || {});
  const headerB64 = base64UrlEncodeString(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncodeString(JSON.stringify(claims));
  const signingInput = headerB64 + '.' + payloadB64;

  const key = await importHmacKey(secret);
  const sigBuf = await getCrypto().subtle.sign('HMAC', key, textEncoder.encode(signingInput));
  return signingInput + '.' + base64UrlEncodeBytes(new Uint8Array(sigBuf));
}

/**
 * Verify an HMAC-SHA256 JWT signature and expiration. Returns decoded claims or null.
 * @param {string} token
 * @param {string} secret
 * @param {number} [nowMs]
 * @returns {Promise<object | null>}
 */
async function verifyToken(token, secret, nowMs) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(base64UrlDecodeToString(parts[0]));
    if (!header || header.alg !== 'HS256') return null;

    const key = await importHmacKey(secret);
    const sigBytes = base64UrlDecodeToBytes(parts[2]);
    const valid = await getCrypto().subtle.verify(
      'HMAC',
      key,
      sigBytes,
      textEncoder.encode(parts[0] + '.' + parts[1])
    );
    if (!valid) return null;

    const claims = JSON.parse(base64UrlDecodeToString(parts[1]));
    const ms = typeof nowMs === 'number' ? nowMs : Date.now();
    const nowSec = Math.floor(ms / 1000);
    if (!claims || typeof claims.exp !== 'number' || nowSec >= claims.exp) {
      return null;
    }
    return claims;
  } catch (err) {
    return null;
  }
}

function normalizeOrigin(origin) {
  return String(origin || '').trim().replace(/\/+$/, '');
}

/**
 * Parse allowed CORS & OAuth redirect origins from comma-separated ALLOWED_ORIGINS
 * (with fallback to legacy single ALLOWED_ORIGIN or DEFAULT_ALLOWED_ORIGIN).
 * @param {object} [env]
 * @returns {string[]}
 */
function getAllowedOrigins(env) {
  const raw = (env && (env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN)) || DEFAULT_ALLOWED_ORIGIN;
  const list = String(raw)
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);
  return list.length > 0 ? list : [DEFAULT_ALLOWED_ORIGIN];
}

function isOriginAllowed(origin, env) {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (getAllowedOrigins(env).includes(normalized)) return true;
  if (env && String(env.ALLOW_LOCALHOST).toLowerCase() === 'true') {
    return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(normalized);
  }
  return false;
}

function validateRedirectUrl(rawRedirect, env) {
  if (!rawRedirect || typeof rawRedirect !== 'string') return null;
  try {
    const parsed = new URL(rawRedirect.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!isOriginAllowed(parsed.origin, env)) {
      return null;
    }
    parsed.hash = '';
    return parsed.toString();
  } catch (err) {
    return null;
  }
}

function buildCorsHeaders(request, env) {
  const reqOrigin = request && request.headers ? request.headers.get('Origin') : null;
  const allowedDefault = getAllowedOrigins(env)[0];
  const headers = {
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
  if (reqOrigin && isOriginAllowed(reqOrigin, env)) {
    headers['Access-Control-Allow-Origin'] = normalizeOrigin(reqOrigin);
    headers.Vary = 'Origin';
  } else {
    headers['Access-Control-Allow-Origin'] = allowedDefault;
  }
  return headers;
}

function jsonResponse(body, status, extraHeaders) {
  const headers = Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8' },
    SECURITY_HEADERS,
    extraHeaders || {}
  );
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}

function getLimits(env) {
  return {
    dailyReqLimit: parsePositiveInt(env && env.DAILY_REQ_LIMIT, DEFAULT_DAILY_REQ_LIMIT),
    dailyWriteLimit: parsePositiveInt(env && env.DAILY_WRITE_LIMIT, DEFAULT_DAILY_WRITE_LIMIT),
    userHourlyWriteLimit: parsePositiveInt(env && env.USER_HOURLY_WRITE_LIMIT, DEFAULT_USER_HOURLY_WRITE_LIMIT),
    maxPayloadBytes: parsePositiveInt(env && env.MAX_PAYLOAD_BYTES, DEFAULT_MAX_PAYLOAD_BYTES)
  };
}

async function getDailyUsage(db, utcDate) {
  if (!db) {
    return { utc_date: utcDate, req_count: 0, write_count: 0 };
  }
  const row = await db
    .prepare('SELECT utc_date, req_count, write_count FROM daily_usage WHERE utc_date = ?')
    .bind(utcDate)
    .first();
  if (!row) {
    return { utc_date: utcDate, req_count: 0, write_count: 0 };
  }
  return {
    utc_date: utcDate,
    req_count: Number(row.req_count) || 0,
    write_count: Number(row.write_count) || 0
  };
}

function buildIncrementDailyUsageStmt(db, utcDate, isWriteOrDelta) {
  const writeDelta =
    typeof isWriteOrDelta === 'number'
      ? Math.max(0, Math.floor(isWriteOrDelta))
      : (isWriteOrDelta ? 1 : 0);
  return db
    .prepare(
      'INSERT INTO daily_usage (utc_date, req_count, write_count) VALUES (?, 1, ?) ' +
      'ON CONFLICT(utc_date) DO UPDATE SET ' +
      'req_count = req_count + 1, ' +
      'write_count = write_count + excluded.write_count'
    )
    .bind(utcDate, writeDelta);
}

async function incrementDailyUsage(db, utcDate, isWriteOrDelta) {
  await buildIncrementDailyUsageStmt(db, utcDate, isWriteOrDelta).run();
}

function checkCircuitBreaker(usage, env, isWrite) {
  if (env && String(env.PAUSE_SYNC).toLowerCase() === 'true') {
    return { paused: true, reason: 'manual_pause_enabled' };
  }
  const limits = getLimits(env);
  if (usage.req_count >= limits.dailyReqLimit) {
    return { paused: true, reason: 'daily_free_tier_limit_reached' };
  }
  if (isWrite && usage.write_count >= limits.dailyWriteLimit) {
    return { paused: true, reason: 'daily_free_tier_limit_reached' };
  }
  return { paused: false, reason: null };
}

async function authenticateRequest(request, env, nowMs) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !env || !env.JWT_SECRET) return null;
  const claims = await verifyToken(match[1].trim(), env.JWT_SECRET, nowMs);
  if (!claims || claims.purpose !== 'session' || !claims.sub || !claims.login) {
    return null;
  }
  return claims;
}

async function queryAllRows(stmt) {
  if (typeof stmt.all === 'function') {
    const res = await stmt.all();
    return Array.isArray(res) ? res : (Array.isArray(res && res.results) ? res.results : []);
  }
  const single = await stmt.first();
  return single ? [single] : [];
}

module.exports = {
  DEFAULT_ALLOWED_ORIGIN: DEFAULT_ALLOWED_ORIGIN,
  DEFAULT_APP_REDIRECT_URL: DEFAULT_APP_REDIRECT_URL,
  DEFAULT_DAILY_REQ_LIMIT: DEFAULT_DAILY_REQ_LIMIT,
  DEFAULT_DAILY_WRITE_LIMIT: DEFAULT_DAILY_WRITE_LIMIT,
  DEFAULT_USER_HOURLY_WRITE_LIMIT: DEFAULT_USER_HOURLY_WRITE_LIMIT,
  DEFAULT_MAX_PAYLOAD_BYTES: DEFAULT_MAX_PAYLOAD_BYTES,
  OAUTH_STATE_TTL_SECONDS: OAUTH_STATE_TTL_SECONDS,
  SESSION_TTL_SECONDS: SESSION_TTL_SECONDS,
  SHARE_TOKEN_TTL_SECONDS: SHARE_TOKEN_TTL_SECONDS,
  GOOGLE_SHEETS_SCOPE: GOOGLE_SHEETS_SCOPE,
  SHEET_CAT_CODE_REGEX: SHEET_CAT_CODE_REGEX,
  STORAGE_PREFIX_REGEX: STORAGE_PREFIX_REGEX,
  RELEASE_ID_REGEX: RELEASE_ID_REGEX,
  VALID_BARCODE_REGEX: VALID_BARCODE_REGEX,
  VALID_UUID_REGEX: VALID_UUID_REGEX,
  VALID_TRACK_SOURCES: VALID_TRACK_SOURCES,
  VALID_MEDIA_TYPES: VALID_MEDIA_TYPES,
  PROHIBITED_DOMAINS: PROHIBITED_DOMAINS,
  SECURITY_HEADERS: SECURITY_HEADERS,
  NO_STORE_HEADERS: NO_STORE_HEADERS,
  MAX_COLLECTION_BATCH_ITEMS: MAX_COLLECTION_BATCH_ITEMS,
  MAX_HUNT_ADDITIONS: MAX_HUNT_ADDITIONS,
  DEFAULT_OWNED_SHEET_TAB_TITLE: DEFAULT_OWNED_SHEET_TAB_TITLE,
  OWNED_SHEET_HEADERS: OWNED_SHEET_HEADERS,
  textEncoder: textEncoder,
  textDecoder: textDecoder,
  getCrypto: getCrypto,
  getFetch: getFetch,
  parsePositiveInt: parsePositiveInt,
  isPlainObject: isPlainObject,
  getUtcDateString: getUtcDateString,
  getNextUtcMidnightIso: getNextUtcMidnightIso,
  getHourWindow: getHourWindow,
  getRetryAfterSeconds: getRetryAfterSeconds,
  base64UrlEncodeBytes: base64UrlEncodeBytes,
  base64UrlDecodeToBytes: base64UrlDecodeToBytes,
  base64UrlEncodeString: base64UrlEncodeString,
  base64UrlDecodeToString: base64UrlDecodeToString,
  importHmacKey: importHmacKey,
  signToken: signToken,
  verifyToken: verifyToken,
  normalizeOrigin: normalizeOrigin,
  getAllowedOrigins: getAllowedOrigins,
  isOriginAllowed: isOriginAllowed,
  validateRedirectUrl: validateRedirectUrl,
  buildCorsHeaders: buildCorsHeaders,
  jsonResponse: jsonResponse,
  getLimits: getLimits,
  getDailyUsage: getDailyUsage,
  buildIncrementDailyUsageStmt: buildIncrementDailyUsageStmt,
  incrementDailyUsage: incrementDailyUsage,
  checkCircuitBreaker: checkCircuitBreaker,
  authenticateRequest: authenticateRequest,
  queryAllRows: queryAllRows
};
