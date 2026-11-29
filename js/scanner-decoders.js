/**
 * @fileoverview Lazily loaded Phase 3b barcode normalization, GS1 checksum validation,
 * continuous detection cooldown, and Batch Queue management (`window.DiskCrate.scannerDecoders`).
 * Zero dependencies; loaded only after the user opens the opt-in Scanner UI.
 */
(function (root) {
  'use strict';

  /**
   * Compute GS1 modulo-10 check digit for EAN-8 / UPC-A / EAN-13 / JAN-13 payload digits
   * (all digits except the trailing check digit).
   * @param {string} payloadDigits
   * @returns {string|null}
   */
  function computeGs1CheckDigit(payloadDigits) {
    if (typeof payloadDigits !== 'string' || !/^\d+$/.test(payloadDigits)) {
      return null;
    }
    let sum = 0;
    for (let i = payloadDigits.length - 1, pos = 0; i >= 0; i--, pos++) {
      const weight = pos % 2 === 0 ? 3 : 1;
      sum += Number(payloadDigits[i]) * weight;
    }
    return String((10 - (sum % 10)) % 10);
  }

  /**
   * Validate an 8-, 12-, or 13-digit GS1 retail barcode (EAN-8, UPC-A, EAN-13, JAN-13).
   * @param {string} rawCode
   * @returns {boolean}
   */
  function validateBarcodeChecksum(rawCode) {
    const digits = String(rawCode || '').replace(/[\s-]+/g, '').trim();
    if (digits.length !== 8 && digits.length !== 12 && digits.length !== 13) {
      return false;
    }
    if (!/^\d+$/.test(digits)) {
      return false;
    }
    const expected = computeGs1CheckDigit(digits.slice(0, -1));
    return expected !== null && digits[digits.length - 1] === expected;
  }

  /**
   * Normalize and classify a barcode string after strict GS1 check-digit verification.
   * @param {string} rawCode
   * @returns {{ valid: boolean, code: string, format: string|null, isJapaneseJan: boolean }}
   */
  function normalizeScannedBarcode(rawCode) {
    const digits = String(rawCode || '').replace(/[\s-]+/g, '').trim();
    if (!validateBarcodeChecksum(digits)) {
      return { valid: false, code: digits, format: null, isJapaneseJan: false };
    }
    let format = 'EAN-8';
    if (digits.length === 13) {
      format = digits.startsWith('45') || digits.startsWith('49') ? 'JAN-13' : 'EAN-13';
    } else if (digits.length === 12) {
      format = 'UPC-A';
    }
    return {
      valid: true,
      code: digits,
      format: format,
      isJapaneseJan: format === 'JAN-13'
    };
  }

  /**
   * Classify and normalize either a scanned barcode or a catalog number string.
   * Manual entries may still hold 8-14 digit numbers with custom check digits.
   * @param {string} rawCode
   */
  function normalizeScannedCode(rawCode) {
    const clean = String(rawCode || '').trim();
    if (!clean) {
      return {
        code: '',
        codeType: 'unknown',
        format: null,
        isJapaneseJan: false,
        checksumValid: false
      };
    }
    const digitsOnly = clean.replace(/[\s-]+/g, '');
    if (/^\d{8,14}$/.test(digitsOnly)) {
      const b = normalizeScannedBarcode(digitsOnly);
      return {
        code: digitsOnly,
        codeType: 'barcode',
        format: b.format || 'BARCODE',
        isJapaneseJan: b.isJapaneseJan,
        checksumValid: b.valid
      };
    }
    return {
      code: clean.replace(/[～〜]/g, '~').toUpperCase(),
      codeType: 'catno',
      format: 'CATNO',
      isJapaneseJan: false,
      checksumValid: true
    };
  }

  /**
   * Per-code cooldown window preventing repeated detections across consecutive live video frames.
   * @param {number} [windowMs=2000]
   */
  function createScanCooldown(windowMs) {
    const ttl = typeof windowMs === 'number' && windowMs >= 0 ? windowMs : 2000;
    const seen = new Map();

    function shouldAccept(rawCode, nowMs) {
      const key = String(rawCode || '').trim().toUpperCase();
      if (!key) return false;
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      const prev = seen.get(key);
      if (prev !== undefined && (now - prev) < ttl) {
        return false;
      }
      seen.set(key, now);
      return true;
    }

    function prune(nowMs) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      seen.forEach(function (ts, k) {
        if ((now - ts) >= ttl) seen.delete(k);
      });
    }

    function clear() {
      seen.clear();
    }

    return {
      shouldAccept: shouldAccept,
      prune: prune,
      clear: clear
    };
  }

  /**
   * In-memory Batch Queue tray for rapid live-viewfinder stack cataloging.
   */
  function createScanBatchQueue() {
    let entries = [];

    function findByKey(key) {
      return entries.find(function (e) { return e.key === key; }) || null;
    }

    function findExistingDuplicate(key, localMatch) {
      const byKey = findByKey(key);
      if (byKey) return byKey;
      if (!localMatch) return null;
      if (localMatch.status === 'owned' && localMatch.owned && localMatch.owned.id) {
        return entries.find(function (e) {
          return e.ownedItem && e.ownedItem.id === localMatch.owned.id;
        }) || null;
      }
      if (localMatch.status === 'hunt' && localMatch.hunt && localMatch.hunt.id) {
        return entries.find(function (e) {
          return e.huntItem && e.huntItem.id === localMatch.hunt.id;
        }) || null;
      }
      return null;
    }

    function enqueue(opts) {
      const input = opts || {};
      const norm = normalizeScannedCode(input.code);
      if (!norm.code) {
        return { added: false, reason: 'invalid', entry: null };
      }
      const codeType = input.codeType || norm.codeType;
      const key = codeType + ':' + norm.code;
      const localMatch = input.localMatch || { status: 'unknown' };
      const dup = findExistingDuplicate(key, localMatch);
      if (dup) {
        return { added: false, reason: 'duplicate', entry: dup };
      }
      const status = localMatch.status || 'unknown';
      const entry = {
        key: key,
        code: norm.code,
        codeType: codeType,
        format: norm.format,
        source: input.source || 'manual',
        detectedAt: typeof input.detectedAt === 'number' ? input.detectedAt : Date.now(),
        localStatus: status,
        ownedItem: localMatch.owned || null,
        huntItem: localMatch.hunt || null,
        lookupStatus: status !== 'unknown' ? 'skipped' : 'idle',
        candidates: [],
        selectedCandidateIndex: 0,
        includeOwnedDuplicate: false,
        notes: ''
      };
      entries.push(entry);
      return { added: true, entry: entry };
    }

    function applyLocalUpgrade(entry, cand, lookupCodeLocally, lookupCandidateLocally) {
      if (!cand) return;
      if (typeof lookupCandidateLocally === 'function') {
        const res = lookupCandidateLocally(cand, entry.code);
        if (res && (res.status === 'owned' || res.status === 'hunt')) {
          entry.localStatus = res.status;
          entry.ownedItem = res.owned || null;
          entry.huntItem = res.hunt || null;
          return;
        }
      }
      if (typeof lookupCodeLocally !== 'function') return;
      const probes = [cand.catNo]
        .concat(Array.isArray(cand.catNos) ? cand.catNos : [])
        .concat([cand.barcode])
        .filter(Boolean);
      for (let i = 0; i < probes.length; i++) {
        const res = lookupCodeLocally(probes[i]);
        if (res && (res.status === 'owned' || res.status === 'hunt')) {
          entry.localStatus = res.status;
          entry.ownedItem = res.owned || null;
          entry.huntItem = res.hunt || null;
          break;
        }
      }
    }

    function setLookupState(key, status, candidates, lookupCodeLocally, lookupCandidateLocally) {
      const entry = findByKey(key);
      if (!entry) return null;
      entry.lookupStatus = status;
      entry.candidates = Array.isArray(candidates) ? candidates.slice() : [];
      entry.selectedCandidateIndex = 0;
      if (status === 'resolved' && entry.candidates.length > 0 && entry.localStatus === 'unknown') {
        applyLocalUpgrade(entry, entry.candidates[0], lookupCodeLocally, lookupCandidateLocally);
      }
      return entry;
    }

    function selectCandidate(key, idx) {
      const entry = findByKey(key);
      if (!entry || entry.candidates.length === 0) return null;
      const parsed = Number(idx);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed >= entry.candidates.length) {
        return entry;
      }
      entry.selectedCandidateIndex = parsed;
      return entry;
    }

    function setEntryNotes(key, notes) {
      const entry = findByKey(key);
      if (!entry) return null;
      entry.notes = String(notes || '');
      return entry;
    }

    function setIncludeOwnedDuplicate(key, flag) {
      const entry = findByKey(key);
      if (!entry) return null;
      entry.includeOwnedDuplicate = !!flag;
      return entry;
    }

    function remove(key) {
      const before = entries.length;
      entries = entries.filter(function (e) { return e.key !== key; });
      return entries.length !== before;
    }

    function removeMany(keys) {
      const rmSet = new Set(Array.isArray(keys) ? keys : []);
      entries = entries.filter(function (e) { return !rmSet.has(e.key); });
    }

    function clear() {
      entries = [];
    }

    function getEntries() {
      return entries.slice();
    }

    function getSummary() {
      let readyToAdd = 0;
      let ownedWarnings = 0;
      let huntMatches = 0;
      let pendingLookups = 0;
      entries.forEach(function (e) {
        if (e.localStatus === 'owned') {
          ownedWarnings++;
          if (e.includeOwnedDuplicate) readyToAdd++;
        } else {
          readyToAdd++;
          if (e.localStatus === 'hunt') huntMatches++;
        }
        if (e.lookupStatus === 'loading') pendingLookups++;
      });
      return {
        total: entries.length,
        readyToAdd: readyToAdd,
        ownedWarnings: ownedWarnings,
        huntMatches: huntMatches,
        pendingLookups: pendingLookups
      };
    }

    function buildDraftFromEntry(entry, shared) {
      const fallbackCat = entry.codeType === 'catno' ? entry.code : 'SCAN-' + entry.code.slice(-6);
      const barcodeVal = entry.codeType === 'barcode' ? entry.code : '';
      let draft;

      if (entry.huntItem) {
        const h = entry.huntItem;
        draft = {
          artist: h.artist || 'Unknown Artist',
          artistJa: h.artistJa || '',
          title: h.title || entry.code,
          titleJa: h.titleJa || '',
          category: h.category || shared.category || 'Uncategorized',
          catNo: h.regCatNo || fallbackCat,
          barcode: barcodeVal || h.barcode || '',
          mbid: h.mbid || '',
          tracks: Array.isArray(h.tracks) && h.tracks.length > 0 ? h.tracks : undefined,
          trackSource: h.trackSource || undefined
        };
      } else if (entry.candidates.length > 0) {
        const c = entry.candidates[entry.selectedCandidateIndex] || entry.candidates[0];
        draft = {
          artist: c.artist || 'Unknown Artist',
          artistJa: c.artistJa || '',
          title: c.title || entry.code,
          titleJa: c.titleJa || '',
          category: shared.category || 'Uncategorized',
          catNo: c.catNo || fallbackCat,
          editionLabel: c.editionLabel || '',
          barcode: c.barcode || barcodeVal,
          mbid: c.mbid || '',
          tracks: Array.isArray(c.tracks) && c.tracks.length > 0 ? c.tracks : undefined,
          trackSource: c.trackSource || undefined
        };
      } else {
        draft = {
          artist: 'Unknown Artist',
          artistJa: '',
          title: entry.codeType === 'barcode' ? 'Barcode ' + entry.code : entry.code,
          titleJa: '',
          category: shared.category || 'Uncategorized',
          catNo: fallbackCat,
          barcode: barcodeVal,
          mbid: ''
        };
      }

      draft.purchaseShop = shared.purchaseShop || '';
      draft.purchaseDate = shared.purchaseDate || '';
      draft.purchasePrice = shared.purchasePrice || '';
      draft.notes = entry.notes || shared.notes || '';
      return {
        key: entry.key,
        huntId: entry.huntItem ? entry.huntItem.id : null,
        draft: draft
      };
    }

    function buildOwnedDrafts(sharedDefaults) {
      const shared = sharedDefaults || {};
      const eligible = entries.filter(function (e) {
        return e.localStatus !== 'owned' || e.includeOwnedDuplicate;
      });
      const drafts = [];
      const committedKeys = [];
      eligible.forEach(function (e) {
        const built = buildDraftFromEntry(e, shared);
        drafts.push(built);
        committedKeys.push(e.key);
      });
      return { drafts: drafts, committedKeys: committedKeys };
    }

    return {
      enqueue: enqueue,
      setLookupState: setLookupState,
      selectCandidate: selectCandidate,
      setEntryNotes: setEntryNotes,
      setIncludeOwnedDuplicate: setIncludeOwnedDuplicate,
      remove: remove,
      removeMany: removeMany,
      clear: clear,
      getEntries: getEntries,
      getEntry: findByKey,
      getSummary: getSummary,
      buildOwnedDrafts: buildOwnedDrafts
    };
  }

  const exported = {
    computeGs1CheckDigit: computeGs1CheckDigit,
    validateBarcodeChecksum: validateBarcodeChecksum,
    normalizeScannedBarcode: normalizeScannedBarcode,
    normalizeScannedCode: normalizeScannedCode,
    createScanCooldown: createScanCooldown,
    createScanBatchQueue: createScanBatchQueue
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerDecoders = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
