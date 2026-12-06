/**
 * @fileoverview Payload validation and D1 storage sanitization helpers for
 * catalog sync state, owned releases, tracks, and batch sync requests.
 */
'use strict';

const {
  STORAGE_PREFIX_REGEX,
  RELEASE_ID_REGEX,
  VALID_BARCODE_REGEX,
  VALID_UUID_REGEX,
  VALID_TRACK_SOURCES,
  VALID_MEDIA_TYPES,
  PROHIBITED_DOMAINS,
  MAX_COLLECTION_BATCH_ITEMS,
  MAX_HUNT_ADDITIONS,
  isPlainObject
} = require('./core.js');

function validateCatalogEntry(prefix, entry) {
  if (!STORAGE_PREFIX_REGEX.test(prefix)) {
    return 'Invalid catalog storage prefix "' + prefix + '"';
  }
  if (!isPlainObject(entry)) {
    return 'catalogs["' + prefix + '"] must be an object';
  }
  if (entry.updatedAt !== undefined && (typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0)) {
    return 'catalogs["' + prefix + '"].updatedAt must be a non-negative finite number';
  }
  if (entry.checklist !== undefined && !isPlainObject(entry.checklist) && !Array.isArray(entry.checklist)) {
    return 'catalogs["' + prefix + '"].checklist must be an object or array';
  }
  if (entry.customCovers !== undefined) {
    if (!isPlainObject(entry.customCovers)) {
      return 'catalogs["' + prefix + '"].customCovers must be an object';
    }
    for (const [itemId, coverEntry] of Object.entries(entry.customCovers)) {
      if (!isPlainObject(coverEntry) || !Array.isArray(coverEntry.variants)) {
        return 'customCovers["' + itemId + '"] must contain a variants array';
      }
      for (let i = 0; i < coverEntry.variants.length; i++) {
        const v = coverEntry.variants[i];
        if (!isPlainObject(v) || typeof v.url !== 'string' || v.url.trim().length === 0) {
          return 'customCovers["' + itemId + '"].variants[' + i + '].url must be a non-empty string';
        }
      }
    }
  }
  if (entry.selectedVariants !== undefined && !isPlainObject(entry.selectedVariants)) {
    return 'catalogs["' + prefix + '"].selectedVariants must be an object';
  }
  if (entry.viewMode !== undefined && entry.viewMode !== 'grid' && entry.viewMode !== 'single') {
    return 'catalogs["' + prefix + '"].viewMode must be "grid" or "single"';
  }
  if (entry.noteDismissed !== undefined && typeof entry.noteDismissed !== 'boolean') {
    return 'catalogs["' + prefix + '"].noteDismissed must be a boolean';
  }
  if (entry.huntAdditions !== undefined) {
    if (!Array.isArray(entry.huntAdditions) || entry.huntAdditions.length > MAX_HUNT_ADDITIONS) {
      return 'catalogs["' + prefix + '"].huntAdditions must be an array of at most ' + MAX_HUNT_ADDITIONS + ' items';
    }
    for (let h = 0; h < entry.huntAdditions.length; h++) {
      const item = entry.huntAdditions[h];
      const hp = 'catalogs["' + prefix + '"].huntAdditions[' + h + ']';
      if (!isPlainObject(item)) return hp + ' must be an object';
      if (typeof item.id !== 'string' || !RELEASE_ID_REGEX.test(item.id)) {
        return hp + '.id must match /^[a-zA-Z0-9_-]{1,128}$/';
      }
      for (const reqField of ['artist', 'title']) {
        if (typeof item[reqField] !== 'string' || item[reqField].trim().length === 0) {
          return hp + '.' + reqField + ' must be a non-empty string';
        }
      }
      for (const optStr of ['artistJa', 'titleJa', 'category', 'regCatNo', 'catalog', 'barcode', 'mbid', 'filing', 'price', 'kana', 'priority', 'recommendedShops', 'trackSource']) {
        if (item[optStr] !== undefined && typeof item[optStr] !== 'string') {
          return hp + '.' + optStr + ' must be a string';
        }
      }
      if (item.addedAt !== undefined && (typeof item.addedAt !== 'number' || !Number.isFinite(item.addedAt) || item.addedAt < 0)) {
        return hp + '.addedAt must be a non-negative finite number';
      }
      const trErr = validateOwnedTracks(item.tracks, hp);
      if (trErr) return trErr;
      if (findProhibitedDomain(item)) {
        return hp + ' contains prohibited hotlinked domain';
      }
    }
  }
  return null;
}

/**
 * Validate a client-submitted sync payload against the v1 cloud sync structure.
 * @param {unknown} payload
 * @returns {{ valid: boolean, error?: string }}
 */
function validateSyncPayload(payload) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Payload must be a plain JSON object' };
  }
  if (payload.schemaVersion !== 1) {
    return { valid: false, error: 'schemaVersion must equal 1' };
  }
  if (payload.updatedAt !== undefined && (typeof payload.updatedAt !== 'number' || !Number.isFinite(payload.updatedAt) || payload.updatedAt < 0)) {
    return { valid: false, error: 'updatedAt must be a non-negative finite number' };
  }
  if (payload.activeCatalogUrl !== undefined && payload.activeCatalogUrl !== null) {
    if (typeof payload.activeCatalogUrl !== 'string' || payload.activeCatalogUrl.length > 2048) {
      return { valid: false, error: 'activeCatalogUrl must be a string <= 2048 characters or null' };
    }
  }
  if (payload.ownedSheetUrl !== undefined && payload.ownedSheetUrl !== null) {
    if (typeof payload.ownedSheetUrl !== 'string' || payload.ownedSheetUrl.length > 2048) {
      return { valid: false, error: 'ownedSheetUrl must be a string <= 2048 characters or null' };
    }
  }
  if (payload.autoSyncOwnedSheet !== undefined && payload.autoSyncOwnedSheet !== null) {
    if (typeof payload.autoSyncOwnedSheet !== 'boolean') {
      return { valid: false, error: 'autoSyncOwnedSheet must be a boolean' };
    }
  }
  if (!isPlainObject(payload.catalogs)) {
    return { valid: false, error: 'catalogs must be a plain object keyed by storage prefix' };
  }
  for (const [prefix, entry] of Object.entries(payload.catalogs)) {
    const err = validateCatalogEntry(prefix, entry);
    if (err) {
      return { valid: false, error: err };
    }
  }
  if (payload.sheetSync !== undefined && payload.sheetSync !== null) {
    if (!isPlainObject(payload.sheetSync)) {
      return { valid: false, error: 'sheetSync must be a plain object' };
    }
    if (typeof payload.sheetSync.googleSheetUrl !== 'string' || payload.sheetSync.googleSheetUrl.length > 2048) {
      return { valid: false, error: 'sheetSync.googleSheetUrl must be a string <= 2048 characters' };
    }
    if (!isPlainObject(payload.sheetSync.checklistByCatNo)) {
      return { valid: false, error: 'sheetSync.checklistByCatNo must be a plain object' };
    }
  }
  return { valid: true };
}

function findProhibitedDomain(value) {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    for (let i = 0; i < PROHIBITED_DOMAINS.length; i++) {
      if (lower.indexOf(PROHIBITED_DOMAINS[i]) !== -1) {
        return PROHIBITED_DOMAINS[i];
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findProhibitedDomain(value[i]);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    const values = Object.values(value);
    for (let i = 0; i < values.length; i++) {
      const hit = findProhibitedDomain(values[i]);
      if (hit) return hit;
    }
  }
  return null;
}

function validateOwnedTracks(tracks, prefix) {
  if (tracks === undefined) return null;
  if (!Array.isArray(tracks)) {
    return prefix + '.tracks must be an array';
  }
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    const trPrefix = prefix + '.tracks[' + i + ']';
    if (!isPlainObject(tr)) return trPrefix + ' must be an object';
    if (!Number.isInteger(tr.number) || tr.number < 1) return trPrefix + '.number must be an integer >= 1';
    if (typeof tr.title !== 'string' || tr.title.trim().length === 0) {
      return trPrefix + '.title must be a non-empty string';
    }
    if (tr.disc !== undefined && (!Number.isInteger(tr.disc) || tr.disc < 1)) {
      return trPrefix + '.disc must be an integer >= 1';
    }
    if (tr.mediaType !== undefined && (typeof tr.mediaType !== 'string' || !VALID_MEDIA_TYPES.has(tr.mediaType))) {
      return trPrefix + '.mediaType must be one of CD, BD, DVD, Digital';
    }
    if (tr.durationMs !== undefined && (!Number.isInteger(tr.durationMs) || tr.durationMs < 0)) {
      return trPrefix + '.durationMs must be a non-negative integer';
    }
    for (const f of ['titleJa', 'artist', 'notes']) {
      if (tr[f] !== undefined && typeof tr[f] !== 'string') {
        return trPrefix + '.' + f + ' must be a string';
      }
    }
  }
  return null;
}

/**
 * Validate a client-submitted incremental owned-collection batch payload.
 * @param {unknown} payload
 * @returns {{ valid: boolean, error?: string }}
 */
function validateCollectionBatchPayload(payload) {
  if (!isPlainObject(payload)) {
    return { valid: false, error: 'Payload must be a plain JSON object' };
  }
  if (!Array.isArray(payload.items)) {
    return { valid: false, error: 'items must be an array' };
  }
  if (payload.items.length > MAX_COLLECTION_BATCH_ITEMS) {
    return { valid: false, error: 'items batch exceeds maximum size of ' + MAX_COLLECTION_BATCH_ITEMS };
  }

  for (let i = 0; i < payload.items.length; i++) {
    const item = payload.items[i];
    const prefix = 'items[' + i + ']';
    if (!isPlainObject(item)) {
      return { valid: false, error: prefix + ' must be an object' };
    }
    if (typeof item.id !== 'string' || !RELEASE_ID_REGEX.test(item.id)) {
      return { valid: false, error: prefix + '.id must match /^[a-zA-Z0-9_-]{1,128}$/' };
    }
    if (typeof item.clientUpdatedAt !== 'number' || !Number.isFinite(item.clientUpdatedAt) || item.clientUpdatedAt <= 0) {
      return { valid: false, error: prefix + '.clientUpdatedAt must be a positive finite number' };
    }
    if (
      item.deletedAt !== undefined &&
      item.deletedAt !== null &&
      (typeof item.deletedAt !== 'number' || !Number.isFinite(item.deletedAt) || item.deletedAt < 0)
    ) {
      return { valid: false, error: prefix + '.deletedAt must be null or a non-negative finite number' };
    }

    const isTombstone = item.deletedAt !== undefined && item.deletedAt !== null;
    if (isTombstone) {
      continue;
    }

    for (const reqField of ['artist', 'title', 'category', 'catNo']) {
      if (typeof item[reqField] !== 'string' || item[reqField].trim().length === 0) {
        return { valid: false, error: prefix + '.' + reqField + ' must be a non-empty string' };
      }
    }
    for (const optField of ['artistJa', 'titleJa', 'editionLabel', 'accent', 'purchasePrice', 'purchaseShop', 'purchaseDate', 'notes']) {
      if (item[optField] !== undefined && typeof item[optField] !== 'string') {
        return { valid: false, error: prefix + '.' + optField + ' must be a string' };
      }
    }
    if (item.barcode !== undefined) {
      if (typeof item.barcode !== 'string') {
        return { valid: false, error: prefix + '.barcode must be a string' };
      }
      const digits = item.barcode.replace(/[\s-]+/g, '').trim();
      if (digits.length > 0 && !VALID_BARCODE_REGEX.test(digits)) {
        return { valid: false, error: prefix + '.barcode must contain 8 to 14 digits' };
      }
    }
    if (item.mbid !== undefined) {
      if (typeof item.mbid !== 'string') {
        return { valid: false, error: prefix + '.mbid must be a string' };
      }
      const trimmedMbid = item.mbid.trim();
      if (trimmedMbid.length > 0 && !VALID_UUID_REGEX.test(trimmedMbid)) {
        return { valid: false, error: prefix + '.mbid must be a valid UUID' };
      }
    }
    if (item.trackSource !== undefined) {
      if (typeof item.trackSource !== 'string' || !VALID_TRACK_SOURCES.has(item.trackSource)) {
        return { valid: false, error: prefix + '.trackSource must be one of catalog, manual, musicbrainz, itunes' };
      }
    }
    const trackErr = validateOwnedTracks(item.tracks, prefix);
    if (trackErr) {
      return { valid: false, error: trackErr };
    }
    if (item.customCovers !== undefined && item.customCovers !== null) {
      if (!isPlainObject(item.customCovers) || !Array.isArray(item.customCovers.variants)) {
        return { valid: false, error: prefix + '.customCovers must be null or contain a variants array' };
      }
      for (let v = 0; v < item.customCovers.variants.length; v++) {
        const variant = item.customCovers.variants[v];
        if (!isPlainObject(variant) || typeof variant.url !== 'string' || variant.url.trim().length === 0) {
          return { valid: false, error: prefix + '.customCovers.variants[' + v + '].url must be a non-empty string' };
        }
      }
    }
    if (item.selectedVariant !== undefined && item.selectedVariant !== null) {
      if (!isPlainObject(item.selectedVariant) || typeof item.selectedVariant.url !== 'string' || item.selectedVariant.url.trim().length === 0) {
        return { valid: false, error: prefix + '.selectedVariant must be null or contain a non-empty url' };
      }
    }
    if (
      item.createdAt !== undefined &&
      (typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt) || item.createdAt < 0)
    ) {
      return { valid: false, error: prefix + '.createdAt must be a non-negative finite number' };
    }
    const badDomain = findProhibitedDomain(item);
    if (badDomain) {
      return { valid: false, error: prefix + ' contains prohibited hotlinked domain "' + badDomain + '"' };
    }
  }

  return { valid: true };
}

function sanitizeOwnedItemForStorage(raw) {
  if (!isPlainObject(raw)) return {};
  const copy = JSON.parse(JSON.stringify(raw));
  delete copy.dirty;
  delete copy.syncSeq;
  if (typeof copy.catNo === 'string') {
    copy.catNo = copy.catNo.trim().replace(/[～〜]/g, '~').toUpperCase();
  }
  if (typeof copy.barcode === 'string') {
    copy.barcode = copy.barcode.replace(/[\s-]+/g, '').trim();
  }
  return copy;
}

function parseOwnedDbRow(row) {
  let parsed = {};
  if (row && typeof row.data_json === 'string') {
    try {
      const candidate = JSON.parse(row.data_json);
      if (isPlainObject(candidate)) parsed = candidate;
    } catch (err) {}
  }
  return Object.assign({}, parsed, {
    id: String(row.release_id),
    clientUpdatedAt: Number(row.client_updated_at) || 0,
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    syncSeq: Number(row.sync_seq) || 0
  });
}

module.exports = {
  validateCatalogEntry: validateCatalogEntry,
  validateSyncPayload: validateSyncPayload,
  findProhibitedDomain: findProhibitedDomain,
  validateOwnedTracks: validateOwnedTracks,
  validateCollectionBatchPayload: validateCollectionBatchPayload,
  sanitizeOwnedItemForStorage: sanitizeOwnedItemForStorage,
  parseOwnedDbRow: parseOwnedDbRow
};
