/**
 * @fileoverview Owned Collection delta/batch sync and Google Sheets write-back route handlers.
 */
'use strict';

const {
  SHEET_CAT_CODE_REGEX,
  textEncoder,
  getFetch,
  isPlainObject,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow,
  getRetryAfterSeconds,
  jsonResponse,
  getLimits,
  getDailyUsage,
  buildIncrementDailyUsageStmt,
  incrementDailyUsage,
  checkCircuitBreaker,
  authenticateRequest,
  queryAllRows
} = require('../lib/core.js');
const {
  findProhibitedDomain,
  validateCollectionBatchPayload,
  sanitizeOwnedItemForStorage,
  parseOwnedDbRow
} = require('../lib/validation.js');
const {
  parseGoogleServiceAccount,
  getGoogleServiceAccountToken,
  resolveSheetTabInfo,
  buildOwnedSheetRowsForWorker,
  checkSheetWriteAuthAndQuota,
  recordSheetSyncWrite,
  resolveOrCreateOwnedTabInfo,
  looksLikeHuntSheetHeaderRow
} = require('../lib/google-sheets.js');

async function handleGetCollection(request, url, env, corsHeaders, nowMs) {
  const claims = await authenticateRequest(request, env, nowMs);
  if (!claims) {
    return jsonResponse({ ok: false, error: 'Unauthorized' }, 401, corsHeaders);
  }
  if (!env || !env.DB) {
    return jsonResponse({ ok: false, error: 'D1 database binding is missing' }, 500, corsHeaders);
  }

  const rawSince = url.searchParams.get('since');
  let since = 0;
  if (rawSince !== null && rawSince !== '') {
    if (!/^\d+$/.test(rawSince.trim())) {
      return jsonResponse({ ok: false, error: 'since must be a non-negative integer' }, 400, corsHeaders);
    }
    since = parseInt(rawSince.trim(), 10);
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = 200;
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit.trim()) || parseInt(rawLimit.trim(), 10) < 1) {
      return jsonResponse({ ok: false, error: 'limit must be a positive integer' }, 400, corsHeaders);
    }
    limit = Math.min(200, parseInt(rawLimit.trim(), 10));
  }

  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const usage = await getDailyUsage(env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, false);
  if (circuit.paused) {
    return jsonResponse({ ok: false, paused: true, reason: circuit.reason, resetsAt: resetsAt }, 503, corsHeaders);
  }

  await incrementDailyUsage(env.DB, utcDate, 0);

  const syncState = await env.DB
    .prepare('SELECT next_seq, hour_window, hour_writes FROM user_sync_state WHERE github_id = ?')
    .bind(String(claims.sub))
    .first();
  const latestSeq = syncState ? Number(syncState.next_seq) || 0 : 0;

  const rows = await queryAllRows(
    env.DB
      .prepare('SELECT release_id, data_json, client_updated_at, deleted_at, sync_seq FROM owned_releases WHERE github_id = ? AND sync_seq > ? ORDER BY sync_seq ASC LIMIT ?')
      .bind(String(claims.sub), since, limit + 1)
  );

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(parseOwnedDbRow);
  const nextCursor = items.length > 0 ? items[items.length - 1].syncSeq : Math.max(since, latestSeq);

  return jsonResponse(
    {
      ok: true,
      paused: false,
      items: items,
      nextCursor: nextCursor,
      hasMore: hasMore,
      latestSeq: latestSeq,
      resetsAt: resetsAt
    },
    200,
    corsHeaders
  );
}

async function handlePostCollectionBatch(request, env, corsHeaders, nowMs) {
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

  const validation = validateCollectionBatchPayload(parsedBody);
  if (!validation.valid) {
    return jsonResponse({ ok: false, error: validation.error }, 400, corsHeaders);
  }

  const hourWindow = getHourWindow(nowMs);
  const existingSync = await env.DB
    .prepare('SELECT next_seq, hour_window, hour_writes FROM user_sync_state WHERE github_id = ?')
    .bind(String(claims.sub))
    .first();

  if (
    existingSync &&
    Number(existingSync.hour_window) === hourWindow &&
    Number(existingSync.hour_writes) >= limits.userHourlyWriteLimit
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

  let nextSeq = existingSync ? Number(existingSync.next_seq) || 0 : 0;
  if (parsedBody.items.length === 0) {
    await incrementDailyUsage(env.DB, utcDate, 0);
    return jsonResponse(
      {
        ok: true,
        paused: false,
        accepted: [],
        conflicts: [],
        latestSeq: nextSeq,
        resetsAt: resetsAt
      },
      200,
      corsHeaders
    );
  }

  // Deduplicate duplicate IDs within a single batch, keeping newest clientUpdatedAt
  const dedupedById = new Map();
  for (let i = 0; i < parsedBody.items.length; i++) {
    const it = parsedBody.items[i];
    const prev = dedupedById.get(it.id);
    if (!prev || Number(it.clientUpdatedAt) >= Number(prev.clientUpdatedAt)) {
      dedupedById.set(it.id, it);
    }
  }

  const accepted = [];
  const conflicts = [];
  const upsertStmts = [];

  for (const item of dedupedById.values()) {
    const existingRow = await env.DB
      .prepare('SELECT release_id, data_json, client_updated_at, deleted_at, sync_seq FROM owned_releases WHERE github_id = ? AND release_id = ?')
      .bind(String(claims.sub), String(item.id))
      .first();

    if (existingRow && Number(existingRow.client_updated_at) > Number(item.clientUpdatedAt)) {
      conflicts.push({
        id: String(item.id),
        reason: 'stale_client_timestamp',
        serverItem: parseOwnedDbRow(existingRow)
      });
      continue;
    }

    nextSeq += 1;
    const isTombstone = item.deletedAt !== undefined && item.deletedAt !== null;
    const deletedAtVal = isTombstone ? Number(item.deletedAt) : null;
    const cleanData = isTombstone
      ? { id: String(item.id), deletedAt: deletedAtVal, clientUpdatedAt: Number(item.clientUpdatedAt) }
      : sanitizeOwnedItemForStorage(item);

    upsertStmts.push(
      env.DB
        .prepare(
          'INSERT INTO owned_releases (github_id, release_id, data_json, client_updated_at, deleted_at, sync_seq) ' +
          'VALUES (?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(github_id, release_id) DO UPDATE SET ' +
          'data_json = excluded.data_json, ' +
          'client_updated_at = excluded.client_updated_at, ' +
          'deleted_at = excluded.deleted_at, ' +
          'sync_seq = excluded.sync_seq'
        )
        .bind(
          String(claims.sub),
          String(item.id),
          JSON.stringify(cleanData),
          Number(item.clientUpdatedAt),
          deletedAtVal,
          nextSeq
        )
    );

    accepted.push({
      id: String(item.id),
      syncSeq: nextSeq,
      clientUpdatedAt: Number(item.clientUpdatedAt),
      deletedAt: deletedAtVal
    });
  }

  if (accepted.length === 0) {
    await incrementDailyUsage(env.DB, utcDate, 0);
    return jsonResponse(
      {
        ok: true,
        paused: false,
        accepted: accepted,
        conflicts: conflicts,
        latestSeq: nextSeq,
        resetsAt: resetsAt
      },
      200,
      corsHeaders
    );
  }

  const syncStateStmt = env.DB
    .prepare(
      'INSERT INTO user_sync_state (github_id, next_seq, hour_window, hour_writes) ' +
      'VALUES (?, ?, ?, 1) ' +
      'ON CONFLICT(github_id) DO UPDATE SET ' +
      'next_seq = excluded.next_seq, ' +
      'hour_window = excluded.hour_window, ' +
      'hour_writes = CASE ' +
      'WHEN user_sync_state.hour_window = excluded.hour_window THEN user_sync_state.hour_writes + 1 ' +
      'ELSE 1 END'
    )
    .bind(String(claims.sub), nextSeq, hourWindow);

  const dailyStmt = buildIncrementDailyUsageStmt(env.DB, utcDate, 1 + accepted.length);
  const allStatements = [syncStateStmt].concat(upsertStmts, [dailyStmt]);

  if (typeof env.DB.batch === 'function') {
    await env.DB.batch(allStatements);
  } else {
    for (let s = 0; s < allStatements.length; s++) {
      await allStatements[s].run();
    }
  }

  return jsonResponse(
    {
      ok: true,
      paused: false,
      accepted: accepted,
      conflicts: conflicts,
      latestSeq: nextSeq,
      resetsAt: resetsAt
    },
    200,
    corsHeaders
  );
}

async function handlePostCollectionSheetSync(request, env, corsHeaders, nowMs) {
  const ctx = await checkSheetWriteAuthAndQuota(request, env, corsHeaders, nowMs);
  if (ctx.errorResponse) return ctx.errorResponse;
  const { claims, utcDate, resetsAt, hourWindow, existingSync, body, sheetUrl, sheetId } = ctx;

  const sa = parseGoogleServiceAccount(env);
  if (!sa) {
    return jsonResponse(
      { ok: false, skipped: true, reason: 'service_account_not_configured', resetsAt: resetsAt },
      200,
      corsHeaders
    );
  }

  const ownedRows = await queryAllRows(
    env.DB
      .prepare('SELECT release_id, data_json, client_updated_at, deleted_at, sync_seq FROM owned_releases WHERE github_id = ? AND deleted_at IS NULL ORDER BY sync_seq ASC')
      .bind(String(claims.sub))
  );
  const activeItems = ownedRows.map(parseOwnedDbRow);
  const sheetRows = buildOwnedSheetRowsForWorker(activeItems);

  try {
    const fetchFn = getFetch();
    const accessToken = await getGoogleServiceAccountToken(sa, env, nowMs);
    const sheetsBase = ((env && env.GOOGLE_SHEETS_API_BASE_URL) || 'https://sheets.googleapis.com').replace(/\/+$/, '');
    const tabInfo = await resolveOrCreateOwnedTabInfo(sheetsBase, sheetId, sheetUrl, accessToken, fetchFn, {
      autoCreateTab: Boolean(body && body.autoCreateTab),
      tabTitle: body && typeof body.tabTitle === 'string' ? body.tabTitle : '',
      huntSheetUrl: body && typeof body.huntSheetUrl === 'string' ? body.huntSheetUrl : ''
    });
    const rangePrefix = tabInfo.rangePrefix;

    if (!tabInfo.createdTab) {
      const checkA1 = rangePrefix + 'A1:F3';
      const encodedCheck = rangePrefix ? encodeURIComponent(checkA1) : checkA1;
      const checkUrl = sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values/' + encodedCheck;
      const checkRes = await fetchFn(checkUrl, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      if (checkRes.ok) {
        const checkData = await checkRes.json().catch(function () { return {}; });
        if (Array.isArray(checkData.values) && checkData.values.some(looksLikeHuntSheetHeaderRow)) {
          const huntGuardErr = new Error('Refusing to overwrite a Hunt List tab ("Got it?" header detected); use a separate tab for Owned Collection');
          huntGuardErr.status = 409;
          throw huntGuardErr;
        }
      }
    }

    const clearA1 = rangePrefix + 'A1:K5000';
    const encodedClear = rangePrefix ? encodeURIComponent(clearA1) : clearA1;
    const clearUrl = sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values/' + encodedClear + ':clear';
    const clearRes = await fetchFn(clearUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    if (!clearRes.ok) {
      throw new Error('Google Sheets clear failed (HTTP ' + clearRes.status + ')');
    }

    const writeA1 = rangePrefix + 'A1:K' + sheetRows.length;
    const encodedWrite = rangePrefix ? encodeURIComponent(writeA1) : writeA1;
    const writeUrl =
      sheetsBase +
      '/v4/spreadsheets/' +
      encodeURIComponent(sheetId) +
      '/values/' +
      encodedWrite +
      '?valueInputOption=USER_ENTERED';
    const writeRes = await fetchFn(writeUrl, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        range: writeA1,
        majorDimension: 'ROWS',
        values: sheetRows
      })
    });
    if (!writeRes.ok) {
      throw new Error('Google Sheets update failed (HTTP ' + writeRes.status + ')');
    }

    const currentSeq = existingSync ? Number(existingSync.next_seq) || 0 : 0;
    await recordSheetSyncWrite(env.DB, claims.sub, currentSeq, hourWindow, utcDate);

    const payload = {
      ok: true,
      writtenRows: activeItems.length,
      tabTitle: tabInfo.tabTitle,
      tabGid: tabInfo.tabGid || null,
      resolvedSheetUrl: tabInfo.resolvedSheetUrl || null,
      resetsAt: resetsAt
    };
    if (tabInfo.createdTab) {
      payload.createdTab = true;
    }
    return jsonResponse(payload, 200, corsHeaders);
  } catch (err) {
    const statusCode = err && (err.status === 400 || err.status === 409) ? err.status : 502;
    return jsonResponse(
      {
        ok: false,
        error: err && err.message ? err.message : String(err),
        resetsAt: resetsAt
      },
      statusCode,
      corsHeaders
    );
  }
}

async function handlePostHuntSheetAppend(request, env, corsHeaders, nowMs) {
  const ctx = await checkSheetWriteAuthAndQuota(request, env, corsHeaders, nowMs);
  if (ctx.errorResponse) return ctx.errorResponse;
  const { claims, utcDate, resetsAt, hourWindow, existingSync, body, sheetUrl, sheetId } = ctx;

  const item = body && isPlainObject(body.item) ? body.item : null;
  if (!item || typeof item.artist !== 'string' || !item.artist.trim() || typeof item.title !== 'string' || !item.title.trim()) {
    return jsonResponse({ ok: false, error: 'item must include non-empty artist and title' }, 400, corsHeaders);
  }
  if (findProhibitedDomain(item)) {
    return jsonResponse({ ok: false, error: 'item contains prohibited hotlinked domain' }, 400, corsHeaders);
  }

  const sa = parseGoogleServiceAccount(env);
  if (!sa) {
    return jsonResponse(
      { ok: false, skipped: true, reason: 'service_account_not_configured', resetsAt: resetsAt },
      200,
      corsHeaders
    );
  }

  const catNo = String(item.regCatNo || item.catNo || '').trim().replace(/[～〜]/g, '~').toUpperCase();
  const barcode = String(item.barcode || '').replace(/[\s-]+/g, '').trim();
  const normCodeCheck = catNo ? catNo.split('~')[0] : '';

  try {
    const fetchFn = getFetch();
    const accessToken = await getGoogleServiceAccountToken(sa, env, nowMs);
    const sheetsBase = ((env && env.GOOGLE_SHEETS_API_BASE_URL) || 'https://sheets.googleapis.com').replace(/\/+$/, '');
    const tabInfo = await resolveSheetTabInfo(sheetsBase, sheetId, sheetUrl, accessToken, fetchFn);
    const rangePrefix = tabInfo.rangePrefix;

    const readA1 = rangePrefix + 'A1:I500';
    const encodedRead = rangePrefix ? encodeURIComponent(readA1) : readA1;
    const readRes = await fetchFn(
      sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values/' + encodedRead,
      { method: 'GET', headers: { Authorization: 'Bearer ' + accessToken } }
    );
    if (!readRes.ok) {
      throw new Error('Google Sheets read failed (HTTP ' + readRes.status + ')');
    }
    const readData = await readRes.json();
    const rows = Array.isArray(readData && readData.values) ? readData.values : [];

    if (normCodeCheck) {
      const exists = rows.some(function (row) {
        if (!Array.isArray(row)) return false;
        const colText = String(row[4] || '') + ' ' + String(row[3] || '');
        let m;
        SHEET_CAT_CODE_REGEX.lastIndex = 0;
        while ((m = SHEET_CAT_CODE_REGEX.exec(colText)) !== null) {
          const found = m[1].replace(/[～〜]/g, '~').toUpperCase();
          if (found === catNo || found === normCodeCheck || found.split('~')[0] === normCodeCheck) {
            return true;
          }
        }
        return false;
      });
      if (exists) {
        return jsonResponse(
          { ok: true, alreadyExists: true, appendedRows: 0, tabTitle: tabInfo.tabTitle, resetsAt: resetsAt },
          200,
          corsHeaders
        );
      }
    }

    const artist = String(item.artist).trim();
    const artistCol = item.artistJa && artist.indexOf(item.artistJa) === -1 ? artist + ' (' + item.artistJa + ')' : artist;
    const title = String(item.title).trim();
    const titleCol = item.titleJa && title.indexOf(item.titleJa) === -1 ? title + ' (' + item.titleJa + ')' : title;
    const filingCol = [item.filing || '', barcode ? 'Barcode: ' + barcode : ''].filter(Boolean).join(' · ');
    const appendRow = [
      'FALSE',
      String(item.category || 'Uncategorized').trim() || 'Uncategorized',
      artistCol,
      titleCol,
      catNo || barcode,
      filingCol,
      String(item.price || '').trim(),
      String(item.priority || 'Medium').trim(),
      String(item.recommendedShops || '').trim()
    ];

    const appendA1 = rangePrefix + 'A:I';
    const encodedAppend = rangePrefix ? encodeURIComponent(appendA1) : appendA1;
    const appendRes = await fetchFn(
      sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values/' + encodedAppend + ':append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          range: appendA1,
          majorDimension: 'ROWS',
          values: [appendRow]
        })
      }
    );
    if (!appendRes.ok) {
      throw new Error('Google Sheets append failed (HTTP ' + appendRes.status + ')');
    }

    const currentSeq = existingSync ? Number(existingSync.next_seq) || 0 : 0;
    await recordSheetSyncWrite(env.DB, claims.sub, currentSeq, hourWindow, utcDate);

    return jsonResponse(
      { ok: true, appendedRows: 1, tabTitle: tabInfo.tabTitle, resetsAt: resetsAt },
      200,
      corsHeaders
    );
  } catch (err) {
    return jsonResponse(
      { ok: false, error: err && err.message ? err.message : String(err), resetsAt: resetsAt },
      502,
      corsHeaders
    );
  }
}

module.exports = {
  handleGetCollection: handleGetCollection,
  handlePostCollectionBatch: handlePostCollectionBatch,
  handlePostCollectionSheetSync: handlePostCollectionSheetSync,
  handlePostHuntSheetAppend: handlePostHuntSheetAppend
};
