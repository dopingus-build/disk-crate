/**
 * @fileoverview Google Service Account JWT signing, Google Sheets API v4 helpers,
 * Hunt checklist write-back, and Owned Collection spreadsheet tab sync utilities.
 */
'use strict';

const {
  GOOGLE_SHEETS_SCOPE,
  SHEET_CAT_CODE_REGEX,
  DEFAULT_OWNED_SHEET_TAB_TITLE,
  OWNED_SHEET_HEADERS,
  textEncoder,
  getCrypto,
  getFetch,
  isPlainObject,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow,
  getRetryAfterSeconds,
  base64UrlEncodeBytes,
  base64UrlEncodeString,
  jsonResponse,
  getLimits,
  getDailyUsage,
  incrementDailyUsage,
  checkCircuitBreaker,
  authenticateRequest
} = require('./core.js');

function parseGoogleServiceAccount(env) {
  const raw = env && env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed.client_email !== 'string' || typeof parsed.private_key !== 'string') {
      return null;
    }
    return {
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key,
      tokenUri: typeof parsed.token_uri === 'string' && parsed.token_uri
        ? parsed.token_uri
        : 'https://oauth2.googleapis.com/token'
    };
  } catch (err) {
    return null;
  }
}

function extractSheetIdFromUrl(sheetUrl) {
  const match = String(sheetUrl || '').trim().match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/i);
  return match ? match[1] : null;
}

function extractRawSheetGid(sheetUrl) {
  const match = String(sheetUrl || '').trim().match(/(?:[?&#])gid=(\d+)/i);
  return match ? match[1] : null;
}

function extractSheetGidFromUrl(sheetUrl) {
  const gid = extractRawSheetGid(sheetUrl);
  return gid !== null && gid !== '0' ? gid : null;
}

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function importPkcs8PrivateKey(pem) {
  const normalizedPem = String(pem || '').replace(/\\n/g, '\n');
  const b64Body = normalizedPem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  if (!b64Body) {
    throw new Error('Empty Google Service Account private key');
  }
  const derBuffer = base64ToArrayBuffer(b64Body);
  return getCrypto().subtle.importKey(
    'pkcs8',
    derBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function getGoogleServiceAccountToken(sa, env, nowMs) {
  const fetchFn = getFetch();
  const tokenUrl = (env && env.GOOGLE_OAUTH_TOKEN_URL) || sa.tokenUri;
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  const nowSec = Math.floor(ms / 1000);

  const headerB64 = base64UrlEncodeString(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncodeString(
    JSON.stringify({
      iss: sa.clientEmail,
      scope: GOOGLE_SHEETS_SCOPE,
      aud: tokenUrl,
      iat: nowSec,
      exp: nowSec + 3600
    })
  );
  const signingInput = headerB64 + '.' + payloadB64;

  const key = await importPkcs8PrivateKey(sa.privateKey);
  const sigBuf = await getCrypto().subtle.sign('RSASSA-PKCS1-v1_5', key, textEncoder.encode(signingInput));
  const assertion = signingInput + '.' + base64UrlEncodeBytes(new Uint8Array(sigBuf));

  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:
      'grant_type=' +
      encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
      '&assertion=' +
      encodeURIComponent(assertion)
  });
  if (!res.ok) {
    throw new Error('Google OAuth token exchange failed (HTTP ' + res.status + ')');
  }
  const data = await res.json();
  if (!data || !data.access_token) {
    throw new Error('Google OAuth response missing access_token');
  }
  return data.access_token;
}

async function resolveSheetTabInfo(sheetsBase, sheetId, sheetUrl, accessToken, fetchFn) {
  let rangePrefix = '';
  let tabTitle = null;
  const gid = extractSheetGidFromUrl(sheetUrl);
  if (gid !== null) {
    const metaUrl =
      sheetsBase +
      '/v4/spreadsheets/' +
      encodeURIComponent(sheetId) +
      '?fields=sheets.properties(sheetId,title)';
    const metaRes = await fetchFn(metaUrl, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (metaRes.ok) {
      const metaData = await metaRes.json();
      const sheets = Array.isArray(metaData && metaData.sheets) ? metaData.sheets : [];
      const matchedSheet = sheets.find(function (s) {
        return s && s.properties && Number(s.properties.sheetId) === Number(gid);
      });
      if (matchedSheet && matchedSheet.properties && matchedSheet.properties.title) {
        tabTitle = String(matchedSheet.properties.title);
        rangePrefix = "'" + tabTitle.replace(/'/g, "''") + "'!";
      }
    }
  }
  return { rangePrefix: rangePrefix, tabTitle: tabTitle };
}

async function syncChecklistToGoogleSheet(sheetSyncReq, env, nowMs) {
  const sa = parseGoogleServiceAccount(env);
  if (!sa) {
    return { ok: false, skipped: true, reason: 'service_account_not_configured' };
  }
  const sheetId = extractSheetIdFromUrl(sheetSyncReq && sheetSyncReq.googleSheetUrl);
  if (!sheetId) {
    return { ok: false, skipped: true, reason: 'invalid_sheet_url' };
  }

  const checklistByCatNo = {};
  if (sheetSyncReq && isPlainObject(sheetSyncReq.checklistByCatNo)) {
    for (const [k, v] of Object.entries(sheetSyncReq.checklistByCatNo)) {
      const norm = String(k || '').trim().replace(/[～〜]/g, '~').toUpperCase();
      if (norm) checklistByCatNo[norm] = Boolean(v);
    }
  }
  if (Object.keys(checklistByCatNo).length === 0) {
    return { ok: true, updatedRows: 0 };
  }

  try {
    const fetchFn = getFetch();
    const accessToken = await getGoogleServiceAccountToken(sa, env, nowMs);
    const sheetsBase = ((env && env.GOOGLE_SHEETS_API_BASE_URL) || 'https://sheets.googleapis.com').replace(/\/+$/, '');
    const tabInfo = await resolveSheetTabInfo(
      sheetsBase,
      sheetId,
      sheetSyncReq && sheetSyncReq.googleSheetUrl,
      accessToken,
      fetchFn
    );
    const rangePrefix = tabInfo.rangePrefix;

    const rangeA1 = rangePrefix + 'A1:I500';
    const encodedRange = rangePrefix ? encodeURIComponent(rangeA1) : rangeA1;
    const rangeUrl = sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values/' + encodedRange;
    const readRes = await fetchFn(rangeUrl, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!readRes.ok) {
      throw new Error('Google Sheets read failed (HTTP ' + readRes.status + ')');
    }

    const readData = await readRes.json();
    const rows = Array.isArray(readData && readData.values) ? readData.values : [];
    const updates = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const colA = String(row[0] || '').trim().toUpperCase();
      const colC = String(row[2] || '').trim().toUpperCase();
      if (colA === 'GOT IT?' || colC === 'ARTIST / FRANCHISE') continue;

      function findCodeInText(text) {
        let match;
        SHEET_CAT_CODE_REGEX.lastIndex = 0;
        while ((match = SHEET_CAT_CODE_REGEX.exec(String(text || ''))) !== null) {
          const candidate = match[1].replace(/[～〜]/g, '~').toUpperCase();
          if (Object.prototype.hasOwnProperty.call(checklistByCatNo, candidate)) {
            return candidate;
          }
          if (candidate.indexOf('~') !== -1) {
            const baseCat = candidate.split('~')[0];
            if (Object.prototype.hasOwnProperty.call(checklistByCatNo, baseCat)) {
              return baseCat;
            }
          }
        }
        return null;
      }

      const matchedCode = findCodeInText(row[4]) || findCodeInText(row[3]);
      if (!matchedCode) continue;

      const targetVal = checklistByCatNo[matchedCode] ? 'TRUE' : 'FALSE';
      if (colA !== targetVal) {
        updates.push({
          range: rangePrefix + 'A' + (i + 1),
          values: [[targetVal]]
        });
      }
    }

    if (updates.length > 0) {
      const writeUrl = sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + '/values:batchUpdate';
      const writeRes = await fetchFn(writeUrl, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: updates
        })
      });
      if (!writeRes.ok) {
        throw new Error('Google Sheets batchUpdate failed (HTTP ' + writeRes.status + ')');
      }
    }

    return { ok: true, updatedRows: updates.length };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function buildOwnedSheetRowsForWorker(items) {
  const sorted = (Array.isArray(items) ? items : []).slice().sort(function (a, b) {
    const catCmp = String(a.category || '').localeCompare(String(b.category || ''));
    if (catCmp !== 0) return catCmp;
    const artCmp = String(a.artist || '').localeCompare(String(b.artist || ''));
    if (artCmp !== 0) return artCmp;
    const titleCmp = String(a.title || '').localeCompare(String(b.title || ''));
    if (titleCmp !== 0) return titleCmp;
    return String(a.catNo || '').localeCompare(String(b.catNo || ''));
  });

  const rows = [OWNED_SHEET_HEADERS];
  sorted.forEach(function (item) {
    const artist = item.artistJa && String(item.artist || '').indexOf(item.artistJa) === -1
      ? item.artist + ' (' + item.artistJa + ')'
      : String(item.artist || '');
    const title = item.titleJa && String(item.title || '').indexOf(item.titleJa) === -1
      ? item.title + ' (' + item.titleJa + ')'
      : String(item.title || '');
    const trackCount = Array.isArray(item.tracks) ? String(item.tracks.length) : '0';
    rows.push([
      String(item.catNo || ''),
      String(item.editionLabel || ''),
      String(item.category || ''),
      artist,
      title,
      String(item.barcode || ''),
      String(item.purchasePrice || ''),
      String(item.purchaseShop || ''),
      String(item.purchaseDate || ''),
      trackCount,
      String(item.notes || '')
    ]);
  });
  return rows;
}

async function checkSheetWriteAuthAndQuota(request, env, corsHeaders, nowMs) {
  const claims = await authenticateRequest(request, env, nowMs);
  if (!claims) {
    return { errorResponse: jsonResponse({ ok: false, error: 'Unauthorized' }, 401, corsHeaders) };
  }
  if (!env || !env.DB) {
    return { errorResponse: jsonResponse({ ok: false, error: 'D1 database binding is missing' }, 500, corsHeaders) };
  }
  const utcDate = getUtcDateString(nowMs);
  const resetsAt = getNextUtcMidnightIso(nowMs);
  const limits = getLimits(env);
  const usage = await getDailyUsage(env.DB, utcDate);
  const circuit = checkCircuitBreaker(usage, env, true);
  if (circuit.paused) {
    return { errorResponse: jsonResponse({ ok: false, paused: true, reason: circuit.reason, resetsAt: resetsAt }, 503, corsHeaders) };
  }
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return { errorResponse: jsonResponse({ ok: false, error: 'Request body must be valid JSON' }, 400, corsHeaders) };
  }
  const sheetUrl = body && typeof body.googleSheetUrl === 'string' ? body.googleSheetUrl.trim() : '';
  const sheetId = extractSheetIdFromUrl(sheetUrl);
  if (!sheetId) {
    return { errorResponse: jsonResponse({ ok: false, error: 'Valid googleSheetUrl is required' }, 400, corsHeaders) };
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
    return {
      errorResponse: jsonResponse(
        { ok: false, error: 'rate_limit_exceeded', retryAfterSeconds: retryAfter },
        429,
        Object.assign({ 'Retry-After': String(retryAfter) }, corsHeaders)
      )
    };
  }
  return { claims, utcDate, resetsAt, hourWindow, existingSync, body, sheetUrl, sheetId };
}

async function recordSheetSyncWrite(db, claimsSub, currentSeq, hourWindow, utcDate) {
  await db
    .prepare(
      'INSERT INTO user_sync_state (github_id, next_seq, hour_window, hour_writes) ' +
      'VALUES (?, ?, ?, 1) ' +
      'ON CONFLICT(github_id) DO UPDATE SET ' +
      'hour_window = excluded.hour_window, ' +
      'hour_writes = CASE ' +
      'WHEN user_sync_state.hour_window = excluded.hour_window THEN user_sync_state.hour_writes + 1 ' +
      'ELSE 1 END'
    )
    .bind(String(claimsSub), currentSeq, hourWindow)
    .run();
  await incrementDailyUsage(db, utcDate, 1);
}

async function resolveOrCreateOwnedTabInfo(sheetsBase, sheetId, sheetUrl, accessToken, fetchFn, options) {
  const opts = options || {};
  const autoCreateTab = Boolean(opts.autoCreateTab);
  const huntSheetUrl = typeof opts.huntSheetUrl === 'string' ? opts.huntSheetUrl.trim() : '';
  const huntSameSheet = Boolean(huntSheetUrl && extractSheetIdFromUrl(huntSheetUrl) === sheetId);

  if (!autoCreateTab) {
    if (huntSameSheet && (extractRawSheetGid(sheetUrl) || '0') === (extractRawSheetGid(huntSheetUrl) || '0')) {
      const conflictErr = new Error('Target tab matches your Hunt list tab; choose a separate #gid= tab or enable 2nd-tab auto-create');
      conflictErr.status = 400;
      throw conflictErr;
    }
    return resolveSheetTabInfo(sheetsBase, sheetId, sheetUrl, accessToken, fetchFn);
  }

  const metaUrl =
    sheetsBase +
    '/v4/spreadsheets/' +
    encodeURIComponent(sheetId) +
    '?fields=sheets.properties(sheetId,title)';
  const metaRes = await fetchFn(metaUrl, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + accessToken }
  });
  if (!metaRes.ok) {
    throw new Error('Google Sheets metadata read failed (HTTP ' + metaRes.status + ')');
  }
  const metaData = await metaRes.json();
  const sheets = Array.isArray(metaData && metaData.sheets) ? metaData.sheets : [];
  const firstProps = sheets[0] && sheets[0].properties ? sheets[0].properties : {};
  const firstSheetId = firstProps.sheetId !== undefined ? Number(firstProps.sheetId) : 0;
  const huntRawGid = huntSameSheet ? extractRawSheetGid(huntSheetUrl) : null;
  const huntNumericId = huntSameSheet ? (huntRawGid !== null ? Number(huntRawGid) : firstSheetId) : null;
  const reqRawGid = extractRawSheetGid(sheetUrl);
  const reqNumericId = reqRawGid !== null ? Number(reqRawGid) : firstSheetId;
  const collidesWithHunt = huntSameSheet && reqNumericId === huntNumericId;

  function formatTabResult(title, gidNum, created) {
    const cleanTitle = title ? String(title) : null;
    const cleanGid = gidNum !== undefined && gidNum !== null ? String(gidNum) : '0';
    return {
      rangePrefix: cleanTitle ? "'" + cleanTitle.replace(/'/g, "''") + "'!" : '',
      tabTitle: cleanTitle,
      tabGid: cleanGid,
      createdTab: Boolean(created),
      resolvedSheetUrl: 'https://docs.google.com/spreadsheets/d/' + sheetId + '/edit#gid=' + cleanGid
    };
  }

  if (!collidesWithHunt && reqRawGid !== null) {
    const matchedSheet = sheets.find(function (s) {
      return s && s.properties && Number(s.properties.sheetId) === reqNumericId;
    });
    if (matchedSheet && matchedSheet.properties) {
      return formatTabResult(matchedSheet.properties.title, matchedSheet.properties.sheetId, false);
    }
  }

  if (!collidesWithHunt && reqRawGid === null && !huntSameSheet) {
    return formatTabResult(firstProps.title || null, firstSheetId, false);
  }

  const desiredTitle =
    typeof opts.tabTitle === 'string' && opts.tabTitle.trim()
      ? opts.tabTitle.trim().slice(0, 100)
      : DEFAULT_OWNED_SHEET_TAB_TITLE;
  const existingOwned = sheets.find(function (s) {
    return (
      s &&
      s.properties &&
      Number(s.properties.sheetId) !== huntNumericId &&
      String(s.properties.title || '').trim().toLowerCase() === desiredTitle.toLowerCase()
    );
  });
  if (existingOwned && existingOwned.properties) {
    return formatTabResult(existingOwned.properties.title, existingOwned.properties.sheetId, false);
  }

  const nameInUse = sheets.some(function (s) {
    return s && s.properties && String(s.properties.title || '').trim().toLowerCase() === desiredTitle.toLowerCase();
  });
  const createTitle = nameInUse ? desiredTitle + ' (2)' : desiredTitle;

  const addRes = await fetchFn(sheetsBase + '/v4/spreadsheets/' + encodeURIComponent(sheetId) + ':batchUpdate', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      requests: [{ addSheet: { properties: { title: createTitle } } }]
    })
  });
  if (!addRes.ok) {
    throw new Error('Google Sheets addSheet failed (HTTP ' + addRes.status + ')');
  }
  const addData = await addRes.json();
  const addedProps =
    addData &&
    Array.isArray(addData.replies) &&
    addData.replies[0] &&
    addData.replies[0].addSheet &&
    addData.replies[0].addSheet.properties;
  if (!addedProps || !addedProps.title) {
    throw new Error('Google Sheets addSheet response missing tab properties');
  }
  return formatTabResult(addedProps.title, addedProps.sheetId, true);
}

function looksLikeHuntSheetHeaderRow(row) {
  if (!Array.isArray(row) || row.length === 0) return false;
  const cells = row.map(function (c) { return String(c || '').trim().toLowerCase(); });
  if (cells[0] === 'catalog number') return false;
  return cells.some(function (cell) {
    return (
      cell === 'got it?' ||
      cell.indexOf('aisle / category') !== -1 ||
      cell.indexOf('target used price') !== -1 ||
      cell.indexOf('filing location') !== -1
    );
  });
}

module.exports = {
  parseGoogleServiceAccount: parseGoogleServiceAccount,
  extractSheetIdFromUrl: extractSheetIdFromUrl,
  extractRawSheetGid: extractRawSheetGid,
  extractSheetGidFromUrl: extractSheetGidFromUrl,
  base64ToArrayBuffer: base64ToArrayBuffer,
  importPkcs8PrivateKey: importPkcs8PrivateKey,
  getGoogleServiceAccountToken: getGoogleServiceAccountToken,
  resolveSheetTabInfo: resolveSheetTabInfo,
  syncChecklistToGoogleSheet: syncChecklistToGoogleSheet,
  buildOwnedSheetRowsForWorker: buildOwnedSheetRowsForWorker,
  checkSheetWriteAuthAndQuota: checkSheetWriteAuthAndQuota,
  recordSheetSyncWrite: recordSheetSyncWrite,
  resolveOrCreateOwnedTabInfo: resolveOrCreateOwnedTabInfo,
  looksLikeHuntSheetHeaderRow: looksLikeHuntSheetHeaderRow
};
