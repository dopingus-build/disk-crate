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
   * Manual entries may still hold 8-14 digit numbers with custom check digits,
   * while segmented Western numeric catalog numbers (e.g. 07599-24200-2) stay `catno`.
   * @param {string} rawCode
   * @param {{ forceCodeType?: 'catno' | 'barcode' }} [opts]
   */
  function normalizeScannedCode(rawCode, opts) {
    const clean = String(rawCode || '')
      .normalize('NFKC')
      .replace(/[～〜]/g, '~')
      .replace(/[–—−]/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) {
      return {
        code: '',
        codeType: 'unknown',
        format: null,
        isJapaneseJan: false,
        checksumValid: false
      };
    }
    const forceCat = !!(opts && opts.forceCodeType === 'catno');
    const digitsOnly = clean.replace(/[\s-]+/g, '');
    const hasSeparators = /[\s-]/.test(clean);
    const looksLikeSegmentedCat =
      /^\d{4,6}-\d{4,6}-\d{1,2}$/.test(clean) ||
      /^\d{3,4}\s+\d{3,4}(?:-\d{1,2})?$/.test(clean);
    if (!forceCat && /^\d{8,14}$/.test(digitsOnly)) {
      const b = normalizeScannedBarcode(digitsOnly);
      const treatAsCat = hasSeparators && (!b.valid || looksLikeSegmentedCat);
      if (!treatAsCat) {
        return {
          code: digitsOnly,
          codeType: 'barcode',
          format: b.format || 'BARCODE',
          isJapaneseJan: b.isJapaneseJan,
          checksumValid: b.valid
        };
      }
    }
    return {
      code: clean.toUpperCase(),
      codeType: 'catno',
      format: 'CATNO',
      isJapaneseJan: false,
      checksumValid: true
    };
  }

  const SPINE_STOP_TOKENS = new Set([
    'COMPACT', 'DISC', 'DIGITAL', 'AUDIO', 'STEREO', 'JASRAC',
    'MADE', 'IN', 'JAPAN', 'PRICE', 'YEN', 'TAX', 'CD', 'DVD', 'BD',
    'LIMITED', 'EDITION', 'SAMPLE', 'NOT', 'FOR', 'SALE', 'FIRST',
    'PRESS', 'MONO', 'ALL', 'RIGHTS', 'RESERVED', 'RECORD', 'RECORDS'
  ]);

  function normalizeSpineText(raw) {
    return String(raw || '')
      .normalize('NFKC')
      .replace(/[～〜]/g, '~')
      .replace(/[–—−]/g, '-')
      .replace(/[·•・_]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  function isBoilerplateOrDateOrPrice(text) {
    if (!text) return true;
    if (/^[¥￥$€]\s*\d/.test(text) || /^\d{1,3}(?:,\d{3})+$/.test(text)) return true;
    if (/^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/.test(text)) return true;
    if (/^(?:19\d\d|20[0-3]\d)$/.test(text)) return true;
    const words = text.split(/[\s/]+/).filter(Boolean);
    return words.length > 0 && words.every(function (w) { return SPINE_STOP_TOKENS.has(w); });
  }

  function repairPrefixLetters(raw) {
    return String(raw || '').replace(/[0158]/g, function (ch) {
      if (ch === '0') return 'O';
      if (ch === '1') return 'I';
      if (ch === '5') return 'S';
      return 'B';
    });
  }

  function repairDigitSegment(raw) {
    return String(raw || '').replace(/[ODILSBZ]/g, function (ch) {
      if (ch === 'O' || ch === 'D') return '0';
      if (ch === 'I' || ch === 'L') return '1';
      if (ch === 'S') return '5';
      if (ch === 'B') return '8';
      return '2';
    });
  }

  function repairCatSuffix(rawSuffix) {
    if (!rawSuffix) return '';
    if (rawSuffix.charAt(0) === '~') {
      const rest = repairDigitSegment(rawSuffix.slice(1));
      return /^\d{1,3}$/.test(rest) ? '~' + rest : '';
    }
    const rest = rawSuffix.slice(1).replace(/[^A-Z0-9]/g, '');
    return rest ? '/' + rest : '';
  }

  function addSpineCandidate(candMap, code, tier, weight, score, stitched) {
    if (!code || code.length < 4 || code.length > 18) return;
    const rankScore = weight * 100 + Math.round(score * 100) + (stitched === 'vertical' ? 5 : 0);
    const prev = candMap.get(code);
    if (!prev || rankScore > prev._rank) {
      candMap.set(code, {
        code: code,
        tier: tier,
        score: Number(score.toFixed(4)),
        stitched: stitched || 'single',
        _rank: rankScore
      });
    }
  }

  function extractFromSingleString(text, score, stitched, candMap) {
    if (!text || isBoilerplateOrDateOrPrice(text)) return;

    // Tier A: Japanese standard & suffixed catalog codes (PREFIX-DIGITS[~N|/X], or space-separated)
    const jpRegex = /\b([A-Z0-9]{2,6})[\s-]+([0-9OILSBZD]{3,6}(?:[~\/][A-Z0-9]{1,4})?)\b/g;
    let m;
    while ((m = jpRegex.exec(text)) !== null) {
      const prefix = repairPrefixLetters(m[1]);
      if (!/^[A-Z]{2,6}$/.test(prefix) || SPINE_STOP_TOKENS.has(prefix)) continue;
      const tailRaw = m[2];
      const splitIdx = tailRaw.search(/[~\/]/);
      const numRaw = splitIdx === -1 ? tailRaw : tailRaw.slice(0, splitIdx);
      const suffix = splitIdx === -1 ? '' : repairCatSuffix(tailRaw.slice(splitIdx));
      const digits = repairDigitSegment(numRaw);
      addSpineCandidate(candMap, prefix + '-' + digits + suffix, 'jp', 100, score, stitched);
    }

    // Tier B1: Western spaced alpha + digits (e.g. CDP 7 46447 2)
    const westAlphaRegex = /\b([A-Z]{1,5}\s+\d[\d\s-]{2,14}\d)\b/g;
    while ((m = westAlphaRegex.exec(text)) !== null) {
      const code = m[1].replace(/\s+/g, ' ').trim();
      const firstWord = code.split(/\s+/)[0];
      if (SPINE_STOP_TOKENS.has(firstWord)) continue;
      const normCheck = normalizeScannedCode(code, { forceCodeType: 'catno' });
      // Skip if this is already identical to a Tier A single-block JP code like "SRCL 13050"
      if (/^[A-Z]{2,6}\s+\d{3,6}$/.test(code)) continue;
      addSpineCandidate(candMap, normCheck.code, 'western', 80, score, stitched);
    }

    // Tier B2: Western numeric spaced/hyphenated (e.g. 07599-24200-2, 479 456-2, 7243 8 49825 2 2)
    const westNumRegex = /\b(\d{3,6}(?:[\s-]\d{1,6}){1,4})\b/g;
    while ((m = westNumRegex.exec(text)) !== null) {
      const rawNum = m[1].replace(/\s+/g, ' ').trim();
      if (/^\d{4}[.-]\d{1,2}[.-]\d{1,2}$/.test(rawNum)) continue;
      const digitsOnly = rawNum.replace(/[\s-]+/g, '');
      if (digitsOnly.length < 6 || digitsOnly.length > 14) continue;
      const bc = normalizeScannedBarcode(digitsOnly);
      if (bc.valid && !/^\d{4,6}-\d{4,6}-\d{1,2}$/.test(rawNum) && !/^\d{3}\s+\d{3}-\d$/.test(rawNum)) {
        continue;
      }
      addSpineCandidate(candMap, rawNum, 'western', 80, score, stitched);
    }

    // Tier C: Doujin / indie alphanumeric codes (e.g. M3-2024, K2-001, ADCD-01, STCD0012)
    const indieRegex = /\b([A-Z0-9]{1,6}[-/][A-Z0-9]{2,6}(?:[~\/][A-Z0-9]{1,3})?|[A-Z]{2,6}\d{2,6})\b/g;
    while ((m = indieRegex.exec(text)) !== null) {
      const code = m[1];
      if (code.length < 4 || code.length > 14) continue;
      if (!/[A-Z]/.test(code)) continue;
      const digitMatches = code.match(/\d/g);
      if (!digitMatches || digitMatches.length < 2) continue;
      const prefixPart = code.split(/[-/]/)[0];
      if (SPINE_STOP_TOKENS.has(prefixPart)) continue;
      addSpineCandidate(candMap, code, 'indie', 60, score, stitched);
    }
  }

  /**
   * Extract, stitch (2-line vertical & horizontal same-line), filter boilerplate,
   * and rank spine catalog candidates from raw OCR bounding boxes.
   * @param {Array<{ text: string, score?: number, box?: { x: number, y: number, w: number, h: number } }>} ocrBoxes
   * @returns {Array<{ code: string, tier: 'jp' | 'western' | 'indie', score: number, stitched: string }>}
   */
  function extractSpineCatalogCandidates(ocrBoxes) {
    if (!Array.isArray(ocrBoxes) || ocrBoxes.length === 0) return [];
    const cleanedBoxes = [];
    for (let i = 0; i < ocrBoxes.length; i++) {
      const item = ocrBoxes[i];
      if (!item || typeof item.text !== 'string') continue;
      const normText = normalizeSpineText(item.text);
      if (!normText || isBoilerplateOrDateOrPrice(normText)) continue;
      const rawScore = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0.85;
      const score = Math.max(0, Math.min(1, rawScore));
      const box = item.box && typeof item.box === 'object' ? item.box : null;
      cleanedBoxes.push({
        text: normText,
        score: score,
        x: box && typeof box.x === 'number' ? box.x : 0,
        y: box && typeof box.y === 'number' ? box.y : 0,
        w: box && typeof box.w === 'number' ? box.w : 0,
        h: box && typeof box.h === 'number' ? box.h : 0
      });
    }
    if (cleanedBoxes.length === 0) return [];

    const candMap = new Map();
    const geoBoxes = cleanedBoxes.filter(function (b) { return b.w > 0 && b.h > 0; });

    // 1. 2-line vertical stitcher (prefix stacked directly over digits)
    for (let i = 0; i < geoBoxes.length; i++) {
      const top = geoBoxes[i];
      const topClean = top.text.replace(/-+$/, '');
      const topPrefix = repairPrefixLetters(topClean);
      if (!/^(?:[A-Z]{2,6}|[A-Z]{1,4}\d)$/.test(topPrefix) || SPINE_STOP_TOKENS.has(topPrefix)) continue;

      for (let j = 0; j < geoBoxes.length; j++) {
        if (i === j) continue;
        const bot = geoBoxes[j];
        if (bot.y < top.y || (bot.y + bot.h) <= (top.y + top.h)) continue;
        const maxH = Math.max(top.h, bot.h);
        const gap = bot.y - (top.y + top.h);
        if (gap > 1.3 * maxH) continue;
        const xOverlap = Math.min(top.x + top.w, bot.x + bot.w) - Math.max(top.x, bot.x);
        if (xOverlap < 0.3 * Math.min(top.w, bot.w)) continue;

        const botClean = bot.text.replace(/^-+/, '');
        const botParts = botClean.match(/^([0-9OILSBZD]{3,6})((?:[~\/-][A-Z0-9]{1,3})?)$/);
        if (!botParts) continue;
        const botDigits = repairDigitSegment(botParts[1]);
        const botSuffix = botParts[2] ? repairCatSuffix(botParts[2]) : '';
        const stitchedCode = topPrefix + '-' + botDigits + botSuffix;
        extractFromSingleString(stitchedCode, Math.min(top.score, bot.score), 'vertical', candMap);
      }
    }

    // 2. Horizontal same-line stitcher (e.g. spaced Western tokens "CDP" + "7" + "46447" + "2")
    if (geoBoxes.length >= 2) {
      const sorted = geoBoxes.slice().sort(function (a, b) {
        const cyDiff = (a.y + a.h / 2) - (b.y + b.h / 2);
        return Math.abs(cyDiff) > Math.max(a.h, b.h) * 0.45 ? cyDiff : (a.x - b.x);
      });
      const lines = [];
      for (let i = 0; i < sorted.length; i++) {
        const cur = sorted[i];
        const curCy = cur.y + cur.h / 2;
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          const prev = lastLine[lastLine.length - 1];
          const prevCy = prev.y + prev.h / 2;
          const maxH = Math.max(prev.h, cur.h);
          const hGap = cur.x - (prev.x + prev.w);
          const minNegGap = -Math.max(6, Math.round(maxH * 0.6));
          if (Math.abs(curCy - prevCy) <= 0.55 * maxH && hGap >= minNegGap && hGap <= 2.2 * maxH) {
            lastLine.push(cur);
            continue;
          }
        }
        lines.push([cur]);
      }
      for (let l = 0; l < lines.length; l++) {
        if (lines[l].length < 2) continue;
        const joinedText = lines[l].map(function (b) { return b.text; }).join(' ');
        const minScore = lines[l].reduce(function (acc, b) { return Math.min(acc, b.score); }, 1);
        extractFromSingleString(joinedText, minScore, 'horizontal', candMap);
      }
    }

    // 3. Individual box strings
    for (let i = 0; i < cleanedBoxes.length; i++) {
      extractFromSingleString(cleanedBoxes[i].text, cleanedBoxes[i].score, 'single', candMap);
    }

    return Array.from(candMap.values())
      .sort(function (a, b) { return b._rank - a._rank; })
      .map(function (item) {
        return {
          code: item.code,
          tier: item.tier,
          score: item.score,
          stitched: item.stitched
        };
      });
  }

  /**
   * 2-frame consensus + instant 1-frame local DB fast path for spine OCR reads
   * (catalog numbers lack check digits).
   * @param {{ windowMs?: number, minFrames?: number, minScore?: number, maxHistory?: number }} [opts]
   */
  function createSpineConsensusBuffer(opts) {
    const cfg = opts || {};
    const windowMs = typeof cfg.windowMs === 'number' && cfg.windowMs > 0 ? cfg.windowMs : 3000;
    const minFrames = Number.isInteger(cfg.minFrames) && cfg.minFrames >= 1 ? cfg.minFrames : 2;
    const minScore = typeof cfg.minScore === 'number' ? cfg.minScore : 0.55;
    const maxHistory = Number.isInteger(cfg.maxHistory) && cfg.maxHistory >= 2 ? cfg.maxHistory : 4;
    let history = [];

    function prune(now) {
      history = history.filter(function (entry) { return (now - entry.ts) <= windowMs; });
    }

    function pushFrame(candidates, nowMs, localLookupFn) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      prune(now);
      const list = Array.isArray(candidates)
        ? candidates.filter(function (c) { return c && c.code; })
        : [];
      if (list.length === 0) {
        return { confirmed: null, tentative: null };
      }

      if (typeof localLookupFn === 'function') {
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          if (c.score < 0.45) continue;
          const hit = localLookupFn(c.code);
          if (hit && (hit.status === 'owned' || hit.status === 'hunt')) {
            history = [];
            return {
              confirmed: { code: c.code, tier: c.tier, score: c.score, reason: 'local-match' },
              tentative: null
            };
          }
        }
      }

      const top = list[0];
      history.push({ code: top.code, tier: top.tier, score: top.score, ts: now });
      if (history.length > maxHistory) {
        history = history.slice(history.length - maxHistory);
      }

      const matching = history.filter(function (h) { return h.code === top.code; });
      const avgScore = matching.reduce(function (sum, h) { return sum + h.score; }, 0) / matching.length;
      if (matching.length >= minFrames && avgScore >= minScore) {
        history = [];
        return {
          confirmed: {
            code: top.code,
            tier: top.tier,
            score: Number(avgScore.toFixed(4)),
            reason: 'consensus'
          },
          tentative: null
        };
      }

      return {
        confirmed: null,
        tentative: { code: top.code, score: top.score, hits: matching.length }
      };
    }

    function clear() {
      history = [];
    }

    return {
      pushFrame: pushFrame,
      clear: clear,
      getHistorySize: function () { return history.length; }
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
    extractSpineCatalogCandidates: extractSpineCatalogCandidates,
    createSpineConsensusBuffer: createSpineConsensusBuffer,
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
