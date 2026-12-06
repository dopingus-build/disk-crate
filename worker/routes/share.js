/**
 * @fileoverview Semi-private read-only share endpoint and JSON/Markdown formatters.
 */
'use strict';

const {
  SHARE_TOKEN_TTL_SECONDS,
  STORAGE_PREFIX_REGEX,
  SECURITY_HEADERS,
  isPlainObject,
  getUtcDateString,
  getNextUtcMidnightIso,
  signToken,
  verifyToken,
  jsonResponse,
  getDailyUsage,
  incrementDailyUsage,
  checkCircuitBreaker,
  queryAllRows
} = require('../lib/core.js');
const { parseOwnedDbRow } = require('../lib/validation.js');

async function buildShareInfo(request, claims, env, nowMs) {
  if (!env || !env.JWT_SECRET || !claims || !claims.sub || !request || !request.url) {
    return { shareToken: null, shareUrl: null };
  }
  const shareToken = await signToken(
    {
      purpose: 'read_share',
      sub: String(claims.sub),
      login: String(claims.login || '')
    },
    env.JWT_SECRET,
    SHARE_TOKEN_TTL_SECONDS,
    nowMs
  );
  const origin = new URL(request.url).origin;
  return {
    shareToken: shareToken,
    shareUrl: origin + '/api/share/' + shareToken
  };
}

function sanitizeShareState(parsedState, rowUpdatedAt) {
  const raw = isPlainObject(parsedState) ? parsedState : {};
  const rawCatalogs = isPlainObject(raw.catalogs) ? raw.catalogs : {};
  const cleanCatalogs = {};

  for (const [prefix, entry] of Object.entries(rawCatalogs)) {
    if (!STORAGE_PREFIX_REGEX.test(prefix) || !isPlainObject(entry)) continue;
    cleanCatalogs[prefix] = {
      updatedAt: Number(entry.updatedAt) || 0,
      checklist: isPlainObject(entry.checklist) ? entry.checklist : {},
      viewMode: entry.viewMode === 'single' ? 'single' : 'grid'
    };
  }

  const effectiveUpdatedAt =
    rowUpdatedAt !== null && rowUpdatedAt !== undefined
      ? Number(rowUpdatedAt)
      : Number(raw.updatedAt) || null;

  return {
    schemaVersion: 1,
    updatedAt: effectiveUpdatedAt,
    activeCatalogUrl: typeof raw.activeCatalogUrl === 'string' ? raw.activeCatalogUrl : null,
    catalogs: cleanCatalogs
  };
}

function sanitizeOwnedForShare(row) {
  const full = parseOwnedDbRow(row);
  delete full.customCovers;
  delete full.selectedVariant;
  delete full.dirty;
  return full;
}

function formatShareMarkdown(login, updatedAt, sanitizedState, collectionItems) {
  const updatedStr = updatedAt ? new Date(updatedAt).toISOString() : 'Not yet synced';
  const lines = [
    '# Disk Crate Live Status (@' + String(login || 'user') + ')',
    '',
    '- Last Synced: `' + updatedStr + '`',
    '- Active Catalog URL: ' + (sanitizedState.activeCatalogUrl ? sanitizedState.activeCatalogUrl : '_None_'),
    '',
    '## Catalog Checklists'
  ];

  const entries = Object.entries(sanitizedState.catalogs || {});
  if (entries.length === 0) {
    lines.push('', '_No synced catalog checklists yet._');
  } else {
    entries.forEach(function ([prefix, entry]) {
      const checklist = entry.checklist || {};
      const acquiredIds = Object.keys(checklist).filter(function (id) {
        return checklist[id] === true;
      });
      lines.push('');
      lines.push('### `' + prefix + '`');
      lines.push('- Acquired Count: `' + acquiredIds.length + '`');
      lines.push('- Acquired IDs (`Got it? = TRUE`): ' + (acquiredIds.length > 0 ? acquiredIds.map(function (id) { return '`' + id + '`'; }).join(', ') : '_None_'));
    });
  }

  if (Array.isArray(collectionItems)) {
    lines.push('');
    lines.push('## Owned Collection (' + collectionItems.length + ' ' + (collectionItems.length === 1 ? 'release' : 'releases') + ')');
    if (collectionItems.length === 0) {
      lines.push('', '_No synced owned releases yet._');
    } else {
      collectionItems.forEach(function (item) {
        const artistStr = item.artistJa ? item.artist + ' (' + item.artistJa + ')' : item.artist;
        const titleStr = item.titleJa ? item.title + ' (' + item.titleJa + ')' : item.title;
        const tracks = Array.isArray(item.tracks) ? item.tracks : [];
        const edPart = item.editionLabel ? ' · ' + item.editionLabel : '';
        lines.push('');
        lines.push('- **`' + item.catNo + '`**' + edPart + ' — ' + artistStr + ' — *' + titleStr + '* [`' + item.category + '`, `' + tracks.length + ' tracks`]');
        if (tracks.length > 0) {
          lines.push('  - Tracks: ' + tracks.map(function (t) {
            return (t.disc && t.disc > 1 ? 'D' + t.disc + '-' : '') + t.number + '. ' + t.title;
          }).join('; '));
        }
      });
    }
  }

  lines.push('');
  return lines.join('\n');
}

async function handleGetShare(request, url, rawToken, env, nowMs) {
  const publicHeaders = Object.assign(
    {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
      'Cache-Control': 'no-store'
    },
    SECURITY_HEADERS
  );

  if (!rawToken || !env || !env.JWT_SECRET) {
    return jsonResponse({ ok: false, error: 'Invalid or expired share token' }, 401, publicHeaders);
  }
  const claims = await verifyToken(rawToken.trim(), env.JWT_SECRET, nowMs);
  if (!claims || claims.purpose !== 'read_share' || !claims.sub) {
    return jsonResponse({ ok: false, error: 'Invalid or expired share token' }, 401, publicHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ ok: false, error: 'D1 database binding is missing' }, 500, publicHeaders);
  }

  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const usage = await getDailyUsage(env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, false);
  if (circuit.paused) {
    return jsonResponse({ ok: false, paused: true, reason: circuit.reason, resetsAt: resetsAt }, 503, publicHeaders);
  }

  await incrementDailyUsage(env.DB, utcDate, false);
  const row = await env.DB
    .prepare('SELECT github_login, state_json, updated_at FROM user_state WHERE github_id = ?')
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

  const sanitized = sanitizeShareState(parsedState, row ? row.updated_at : null);
  const login = (row && row.github_login) || String(claims.login || '');

  const includeParam = String(url.searchParams.get('include') || '').toLowerCase();
  const includeCollection = includeParam === 'collection' || includeParam === 'all';
  let sanitizedOwned = null;
  if (includeCollection) {
    const ownedRows = await queryAllRows(
      env.DB
        .prepare('SELECT release_id, data_json, client_updated_at, deleted_at, sync_seq FROM owned_releases WHERE github_id = ? AND deleted_at IS NULL ORDER BY sync_seq ASC')
        .bind(String(claims.sub))
    );
    sanitizedOwned = ownedRows.map(sanitizeOwnedForShare);
  }

  const formatParam = String(url.searchParams.get('format') || '').toLowerCase();
  const acceptHeader = String(request.headers.get('Accept') || '').toLowerCase();
  const wantsMarkdown = formatParam === 'markdown' || formatParam === 'md' || acceptHeader.includes('text/markdown');

  if (wantsMarkdown) {
    return new Response(formatShareMarkdown(login, sanitized.updatedAt, sanitized, sanitizedOwned), {
      status: 200,
      headers: Object.assign({ 'Content-Type': 'text/markdown; charset=utf-8' }, publicHeaders)
    });
  }

  const body = {
    ok: true,
    user: {
      login: String(login)
    },
    updatedAt: sanitized.updatedAt,
    activeCatalogUrl: sanitized.activeCatalogUrl,
    catalogs: sanitized.catalogs
  };
  if (includeCollection && sanitizedOwned) {
    body.collection = {
      count: sanitizedOwned.length,
      items: sanitizedOwned
    };
  }

  return jsonResponse(body, 200, publicHeaders);
}

module.exports = {
  buildShareInfo: buildShareInfo,
  sanitizeShareState: sanitizeShareState,
  sanitizeOwnedForShare: sanitizeOwnedForShare,
  formatShareMarkdown: formatShareMarkdown,
  handleGetShare: handleGetShare
};
