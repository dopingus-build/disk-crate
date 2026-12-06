/**
 * @fileoverview Front-Cover visual matching (MobileCLIP-S0 index sync, adaptive capture,
 * candidate selection), Google Lens handoff, and sessionStorage draft controller
 * (`window.DiskCrate.scannerCoverFlow`).
 */
(function (root) {
  'use strict';

  const COVER_MODEL_VERSION = 'mobileclip-s0-fp16';
  const COVER_LENS_DRAFT_KEY = 'disk_crate_cover_lens_draft_v1';
  const COVER_LENS_DRAFT_TTL_MS = 30 * 60 * 1000;

  /**
   * Create a Cover matcher, Google Lens, and draft persistence controller.
   * @param {object} deps
   * @returns {object}
   */
  function createScannerCoverFlow(deps) {
    let lastCoverCapturedDataUrl = '';
    let lastCoverCapturedRgba = null;
    let lastCoverMatchResult = null;
    let coverIndexEntries = [];
    let coverSyncInFlight = false;

    function getSessionStorageSafe() {
      const ctx = deps.getContext();
      if (ctx.sessionStorageImpl) return ctx.sessionStorageImpl;
      const g = ctx.globalObj || deps.root;
      try {
        return g && g.sessionStorage ? g.sessionStorage : null;
      } catch (e) {
        return null;
      }
    }

    function clearCoverLensDraft() {
      const ss = getSessionStorageSafe();
      if (!ss || typeof ss.removeItem !== 'function') return;
      try {
        ss.removeItem(COVER_LENS_DRAFT_KEY);
      } catch (e) {}
    }

    function saveCoverLensDraft(overrideSummary) {
      const ss = getSessionStorageSafe();
      if (!ss || typeof ss.setItem !== 'function') return;
      if (!lastCoverCapturedDataUrl || lastCoverCapturedDataUrl.length > 220000) return;
      const lensInput = deps.getEl('scannerLensInput');
      const sumEl = deps.getEl('scannerCoverMatchSummary');
      const payload = {
        savedAt: Date.now(),
        dataUrl: lastCoverCapturedDataUrl,
        summary: overrideSummary !== undefined ? String(overrideSummary) : (sumEl ? String(sumEl.textContent || '') : ''),
        lensInput: lensInput ? String(lensInput.value || '') : ''
      };
      try {
        ss.setItem(COVER_LENS_DRAFT_KEY, JSON.stringify(payload));
      } catch (e) {}
    }

    function readCoverLensDraft() {
      const ss = getSessionStorageSafe();
      if (!ss || typeof ss.getItem !== 'function') return null;
      try {
        const raw = ss.getItem(COVER_LENS_DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        if (!parsed.savedAt || (Date.now() - Number(parsed.savedAt)) > COVER_LENS_DRAFT_TTL_MS) {
          clearCoverLensDraft();
          return null;
        }
        return parsed;
      } catch (e) {
        return null;
      }
    }

    function updateCoverIndexSummaryText() {
      deps.setCoverStatus(coverIndexEntries.length + ' indexed', false);
    }

    async function loadCoverIndexFromDb() {
      const ctx = deps.getContext();
      const db = ctx.db;
      if (!db || typeof db.getAllScannerCoverEntries !== 'function') {
        coverIndexEntries = [];
        updateCoverIndexSummaryText();
        return coverIndexEntries;
      }
      const all = await db.getAllScannerCoverEntries();
      coverIndexEntries = (Array.isArray(all) ? all : []).filter(function (e) {
        return e && e.modelVersion === COVER_MODEL_VERSION && e.vectors && e.vectors.full;
      });
      updateCoverIndexSummaryText();
      return coverIndexEntries;
    }

    async function rasterizeCoverUrlToRgba(url) {
      const ctx = deps.getContext();
      const g = ctx.globalObj || deps.root;
      const ImgCtor = g && g.Image;
      const urlApi = (g && g.URL) || URL;
      if (!url || typeof ImgCtor !== 'function' || typeof document === 'undefined') return null;

      let objectUrl = '';
      try {
        let imgSrc = String(url);
        if (imgSrc.indexOf('data:') !== 0) {
          const fetchFn = ctx.fetchImpl || g.fetch;
          const res = await fetchFn(imgSrc, { mode: 'cors' });
          if (!res || !res.ok) return null;
          const blob = await res.blob();
          objectUrl = urlApi.createObjectURL(blob);
          imgSrc = objectUrl;
        }
        const loadedImg = await new Promise(function (resolve) {
          const img = new ImgCtor();
          img.onload = function () { resolve(img); };
          img.onerror = function () { resolve(null); };
          img.src = imgSrc;
        });
        if (!loadedImg) return null;
        const offscreen = document.createElement('canvas');
        offscreen.width = 256;
        offscreen.height = 256;
        const octx = offscreen.getContext('2d', { willReadFrequently: true });
        octx.fillStyle = '#000000';
        octx.fillRect(0, 0, 256, 256);
        octx.drawImage(loadedImg, 0, 0, 256, 256);
        const imgData = octx.getImageData(0, 0, 256, 256);
        return { width: 256, height: 256, data: new Uint8ClampedArray(imgData.data) };
      } catch (e) {
        return null;
      } finally {
        if (objectUrl) urlApi.revokeObjectURL(objectUrl);
      }
    }

    async function syncCoverIndex(syncOpts) {
      if (coverSyncInFlight) return { ok: false, busy: true };
      const opts = syncOpts || {};
      const ctx = deps.getContext();
      const db = ctx.db;
      const decMod = deps.getDecodersMod();
      if (!db || typeof db.putScannerCoverEntry !== 'function' || !decMod || typeof ctx.getIndexableCovers !== 'function') {
        deps.setCoverStatus('Cover index database unavailable', true);
        return { ok: false, indexed: 0, total: 0, failed: 0 };
      }
      coverSyncInFlight = true;
      const syncBtn = deps.getEl('scannerSyncCoverIndexBtn');
      if (syncBtn) syncBtn.disabled = true;
      try {
        if (!deps.isWorkerCoverReady()) {
          await deps.initCoverInWorkerFromCache();
        }
        if (!deps.isWorkerCoverReady()) {
          deps.setCoverStatus('Download Front-Cover Matcher first', true);
          return { ok: false, indexed: 0, total: 0, failed: 0 };
        }

        let snapshot = ctx.getIndexableCovers();
        if (
          opts.resolveMissing !== false &&
          deps.isNavigatorOnline() &&
          typeof ctx.resolveCoverForIndex === 'function' &&
          Array.isArray(snapshot.missingReleases) &&
          snapshot.missingReleases.length > 0
        ) {
          for (let m = 0; m < snapshot.missingReleases.length; m++) {
            const miss = snapshot.missingReleases[m];
            deps.setCoverStatus('Resolving covers (' + (m + 1) + '/' + snapshot.missingReleases.length + ')...');
            try {
              await ctx.resolveCoverForIndex(miss.scope, miss.itemId);
            } catch (e) {}
          }
          snapshot = ctx.getIndexableCovers();
        }

        const existingList = await loadCoverIndexFromDb();
        const existingMap = new Map();
        existingList.forEach(function (entry) {
          existingMap.set(entry.entryKey, entry);
        });

        const covers = snapshot.covers || [];
        let newlyIndexed = 0;
        let cachedCount = 0;
        let failed = 0;

        for (let i = 0; i < covers.length; i++) {
          const c = covers[i];
          const prev = existingMap.get(c.entryKey);
          if (
            prev &&
            prev.coverUrl === c.coverUrl &&
            prev.modelVersion === COVER_MODEL_VERSION &&
            prev.vectors.full &&
            prev.vectors.right80 &&
            prev.vectors.top75
          ) {
            cachedCount++;
            continue;
          }

          deps.setCoverStatus('Indexing cover ' + (i + 1) + '/' + covers.length + '...');
          const rgba = await rasterizeCoverUrlToRgba(c.coverUrl);
          if (!rgba || !rgba.data) {
            failed++;
            continue;
          }
          const emb = await deps.requestCoverEmbed(rgba.data, rgba.width, rgba.height, ['full', 'right80', 'top75']);
          if (!emb || !emb.vectors.full) {
            failed++;
            continue;
          }
          await db.putScannerCoverEntry({
            entryKey: c.entryKey,
            scope: c.scope,
            itemId: c.itemId,
            title: c.title || '',
            artist: c.artist || '',
            catNo: c.catNo || '',
            variantLabel: c.variantLabel || '',
            coverUrl: c.coverUrl,
            modelVersion: COVER_MODEL_VERSION,
            vectors: {
              full: decMod.encodeInt8Base64(emb.vectors.full),
              right80: decMod.encodeInt8Base64(emb.vectors.right80),
              top75: decMod.encodeInt8Base64(emb.vectors.top75)
            },
            updatedAt: Date.now()
          });
          newlyIndexed++;
        }

        await loadCoverIndexFromDb();
        const relCount = snapshot.totalReleases || covers.length;
        const summaryMsg =
          coverIndexEntries.length +
          ' indexed (' + relCount + ' releases' +
          (failed > 0 ? ', ' + failed + ' skipped' : '') +
          ')';
        deps.setCoverStatus(summaryMsg, false);
        return {
          ok: true,
          indexed: newlyIndexed,
          cached: cachedCount,
          total: coverIndexEntries.length,
          failed: failed
        };
      } finally {
        coverSyncInFlight = false;
        if (syncBtn) syncBtn.disabled = false;
      }
    }

    async function captureSquareCoverFrame() {
      const dim = 256;
      const ctx = deps.getContext();
      if (typeof ctx.captureCoverFrame === 'function') {
        return ctx.captureCoverFrame(dim);
      }
      const videoEl = deps.getEl('scannerVideo');
      const canvasEl = deps.getEl('scannerCanvas');
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight || !canvasEl || typeof canvasEl.getContext !== 'function') {
        return null;
      }
      const box = deps.computeViewfinderVisibleBox(videoEl);
      const side = Math.min(box.vw, box.vh, Math.max(64, Math.round(Math.min(box.visW, box.visH) * 0.78)));
      const srcX = Math.max(0, Math.min(box.vw - side, Math.round(box.visX + (box.visW - side) / 2)));
      const srcY = Math.max(0, Math.min(box.vh - side, Math.round(box.visY + (box.visH - side) / 2)));
      canvasEl.width = dim;
      canvasEl.height = dim;
      const c2d = canvasEl.getContext('2d', { willReadFrequently: true });
      if (!c2d) return null;
      c2d.drawImage(videoEl, srcX, srcY, side, side, 0, 0, dim, dim);
      const imgData = c2d.getImageData(0, 0, dim, dim);
      const dataUrl = typeof canvasEl.toDataURL === 'function' ? canvasEl.toDataURL('image/jpeg', 0.82) : '';
      return {
        width: dim,
        height: dim,
        data: new Uint8ClampedArray(imgData.data),
        dataUrl: dataUrl
      };
    }

    function selectCoverCandidate(idx) {
      if (!lastCoverMatchResult || !Array.isArray(lastCoverMatchResult.topMatches)) return;
      const hit = lastCoverMatchResult.topMatches[idx];
      if (!hit) return;

      const listEl = deps.getEl('scannerCoverCandList');
      if (listEl && typeof listEl.querySelectorAll === 'function') {
        const btns = listEl.querySelectorAll('[data-cover-cand-idx]');
        for (let i = 0; i < btns.length; i++) {
          btns[i].classList.toggle('active', i === idx);
        }
      }

      const ctx = deps.getContext();
      const rawMatch = typeof ctx.lookupLocalItemById === 'function'
        ? ctx.lookupLocalItemById(hit.scope, hit.itemId)
        : { status: 'unknown', code: hit.catNo || hit.itemId };
      const localMatch = Object.assign({}, rawMatch, {
        matchedVia: Math.round(hit.score * 100) + '% visual (' + hit.matchedCrop + ')'
      });
      const norm = deps.normalizeCode(hit.catNo || hit.title || hit.itemId, hit.catNo ? { forceCodeType: 'catno' } : undefined);
      deps.hud.showResolvedMatch(norm, localMatch);
    }

    function renderCoverResults(summaryText, matches) {
      const boxEl = deps.getEl('scannerCoverResultsBox');
      if (!boxEl) return;
      boxEl.classList.remove('hidden');

      const imgEl = deps.getEl('scannerCoverSnapImg');
      if (imgEl) {
        if (lastCoverCapturedDataUrl) {
          imgEl.src = lastCoverCapturedDataUrl;
          if (imgEl.classList) imgEl.classList.remove('hidden');
        } else {
          if (typeof imgEl.removeAttribute === 'function') imgEl.removeAttribute('src');
          else imgEl.src = '';
          if (imgEl.classList) imgEl.classList.add('hidden');
        }
      }
      const addPhotoBtn = deps.getEl('scannerCoverAddPhotoBtn');
      if (addPhotoBtn && addPhotoBtn.classList) {
        addPhotoBtn.classList.toggle('hidden', !lastCoverCapturedDataUrl);
      }
      const sumEl = deps.getEl('scannerCoverMatchSummary');
      if (sumEl) sumEl.textContent = summaryText;

      const listEl = deps.getEl('scannerCoverCandList');
      if (listEl) {
        listEl.innerHTML = deps.getDomMod().buildCoverCandidatesHtml(matches);
      }
    }

    function resetCoverSnapResults() {
      lastCoverCapturedDataUrl = '';
      lastCoverCapturedRgba = null;
      lastCoverMatchResult = null;
      const box = deps.getEl('scannerCoverResultsBox');
      if (box && box.classList) box.classList.add('hidden');
      const candList = deps.getEl('scannerCoverCandList');
      if (candList) candList.innerHTML = '';
      const lensInput = deps.getEl('scannerLensInput');
      if (lensInput) lensInput.value = '';
      deps.setLensHint('');
    }

    async function handleSnapCover() {
      const decMod = deps.getDecodersMod();
      if (!deps.isWorkerCoverReady()) {
        await deps.initCoverInWorkerFromCache();
      }
      if (!deps.isWorkerCoverReady() || !decMod) {
        deps.setCoverStatus('Front-Cover Matcher not initialized', true);
        return { ok: false };
      }

      const snapBtn = deps.getEl('scannerSnapCoverBtn');
      if (snapBtn) snapBtn.disabled = true;
      deps.setReticleState('loading');
      try {
        const frame = await captureSquareCoverFrame();
        if (!frame || !frame.data) {
          deps.setCoverStatus('Camera frame unavailable', true);
          deps.setReticleState('idle');
          return { ok: false };
        }
        lastCoverCapturedDataUrl = frame.dataUrl || '';
        lastCoverCapturedRgba = frame;

        if (coverIndexEntries.length === 0) {
          lastCoverMatchResult = { topMatches: [], confidence: 'low', needsMultiCrop: false };
          deps.setReticleState('new', 1200);
          renderCoverResults('No cover vectors indexed — tap Sync Index or try Google Lens below.', []);
          deps.setCoverViewfinderCollapsed(true);
          saveCoverLensDraft();
          return { ok: true, matches: [] };
        }

        const pass1 = await deps.requestCoverEmbed(frame.data, frame.width, frame.height, ['full']);
        if (!pass1 || !pass1.vectors.full) {
          deps.setCoverStatus('Cover embedding failed', true);
          deps.setReticleState('idle');
          return { ok: false };
        }

        const queryVecs = { full: pass1.vectors.full };
        let ranked = decMod.rankCoverMatches(queryVecs, coverIndexEntries, { maxResults: 3 });
        let cropsUsed = 1;
        let totalMs = pass1.ms || 0;

        if (ranked.needsMultiCrop) {
          const pass2 = await deps.requestCoverEmbed(frame.data, frame.width, frame.height, ['right80', 'top75']);
          if (pass2) {
            queryVecs.right80 = pass2.vectors.right80;
            queryVecs.top75 = pass2.vectors.top75;
            ranked = decMod.rankCoverMatches(queryVecs, coverIndexEntries, { maxResults: 3 });
            cropsUsed = 3;
            totalMs += pass2.ms || 0;
          }
        }

        lastCoverMatchResult = ranked;
        const best = ranked.topMatches[0];
        const summary = best
          ? 'Top match: ' + Math.round(best.score * 100) + '% (' + ranked.confidence + ' · ' + cropsUsed + '-crop · ' + totalMs + 'ms)'
          : 'No match found (' + cropsUsed + '-crop · ' + totalMs + 'ms)';
        renderCoverResults(summary, ranked.topMatches);
        deps.setCoverViewfinderCollapsed(true);
        saveCoverLensDraft();

        if (best && (ranked.confidence === 'high' || ranked.confidence === 'medium')) {
          deps.triggerScanFeedback();
          selectCoverCandidate(0);
        } else {
          deps.setReticleState('new', 1200);
        }
        return {
          ok: true,
          cropsUsed: cropsUsed,
          confidence: ranked.confidence,
          matches: ranked.topMatches
        };
      } finally {
        if (snapBtn) snapBtn.disabled = false;
      }
    }

    function dataUrlToJpegBlob(dataUrl) {
      const parts = String(dataUrl || '').split(',');
      if (parts.length < 2) return null;
      const g = deps.getContext().globalObj || deps.root;
      const bin = atob(parts[1]);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return typeof g.File === 'function'
        ? new g.File([u8], 'disk-crate-cover.jpg', { type: 'image/jpeg' })
        : new Blob([u8], { type: 'image/jpeg' });
    }

    async function handleShareToLens() {
      if (!lastCoverCapturedDataUrl) {
        const frame = await captureSquareCoverFrame();
        if (frame && frame.dataUrl) {
          lastCoverCapturedDataUrl = frame.dataUrl;
          lastCoverCapturedRgba = frame;
        }
      }
      if (!lastCoverCapturedDataUrl) {
        deps.setLensHint('Capture a cover photo first using Scan Cover.');
        return { shared: false };
      }
      if (deps.getScanMode() === 'cover') {
        const resBox = deps.getEl('scannerCoverResultsBox');
        if (resBox && resBox.classList && resBox.classList.contains('hidden')) {
          renderCoverResults('Ready for Google Lens lookup.', (lastCoverMatchResult && lastCoverMatchResult.topMatches) || []);
        }
        deps.setCoverViewfinderCollapsed(true);
      }
      saveCoverLensDraft();

      const fileObj = dataUrlToJpegBlob(lastCoverCapturedDataUrl);
      const ctx = deps.getContext();
      const nav = ctx.navigatorImpl || (deps.root && deps.root.navigator) || null;
      if (fileObj && nav && typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [fileObj] }))) {
        try {
          await nav.share({ files: [fileObj], title: 'CD Cover' });
          deps.setLensHint('Shared to Google Lens — copy any result link or title back into the box below.');
          return { shared: true, method: 'web-share' };
        } catch (err) {
          if (err && err.name === 'AbortError') return { shared: false, cancelled: true };
        }
      }

      const g = ctx.globalObj || deps.root;
      const urlApi = g.URL || URL;
      if (fileObj && typeof document !== 'undefined') {
        const dlUrl = urlApi.createObjectURL(fileObj);
        const link = document.createElement('a');
        link.href = dlUrl;
        link.download = 'disk-crate-cover.jpg';
        link.click();
        urlApi.revokeObjectURL(dlUrl);
      }
      if (typeof g.open === 'function') {
        g.open('https://lens.google.com/', '_blank', 'noopener');
      }
      deps.setLensHint('Saved disk-crate-cover.jpg & opened lens.google.com — upload it to Lens, then paste a MusicBrainz, Apple Music, Spotify, Discogs, or title link below.');
      return { shared: true, method: 'desktop-fallback' };
    }

    async function handleLensPasteLookup() {
      const decMod = deps.getDecodersMod();
      const inputEl = deps.getEl('scannerLensInput');
      const raw = inputEl ? String(inputEl.value || '').trim() : '';
      const parsed = decMod.parseExternalReleaseInput(raw);

      if (parsed.kind === 'empty') {
        deps.setLensHint('Paste a link, album title, or catalog # from Google Lens.');
        return { ok: false, kind: 'empty' };
      }
      if (parsed.kind === 'opaque-url') {
        deps.setLensHint(parsed.message);
        return { ok: false, kind: 'opaque-url' };
      }

      deps.setLensHint('');
      if (parsed.kind === 'barcode' || parsed.kind === 'catno') {
        deps.hud.handleDetectedCode(parsed.code, 'lens-paste', { forceCodeType: parsed.kind });
        return { ok: true, kind: parsed.kind, code: parsed.code };
      }

      const ctx = deps.getContext();
      if (!deps.isNavigatorOnline() || typeof ctx.lookupExternalRelease !== 'function') {
        deps.setLensHint('External release lookup requires an internet connection.');
        return { ok: false, offline: true };
      }

      const syntheticCode = String(parsed.mbid || parsed.itunesId || parsed.query || raw);
      const norm = {
        code: syntheticCode,
        codeType: 'catno',
        format: 'LENS',
        isJapaneseJan: false,
        checksumValid: true
      };
      const token = deps.hud.startExternalLookup(syntheticCode, norm);
      const cands = await ctx.lookupExternalRelease(parsed);
      deps.hud.renderOnlineCandidatesIntoHud(syntheticCode, cands, token);
      if (cands.length === 0) {
        deps.setLensHint('No release match found — try pasting the catalog # or artist + title.');
      }
      return { ok: true, kind: parsed.kind, candidates: cands.length };
    }

    return {
      clearCoverLensDraft: clearCoverLensDraft,
      saveCoverLensDraft: saveCoverLensDraft,
      readCoverLensDraft: readCoverLensDraft,
      clearIndexEntries: function () { coverIndexEntries = []; },
      getCapturedDataUrl: function () { return lastCoverCapturedDataUrl; },
      setCapturedDataUrl: function (url) { lastCoverCapturedDataUrl = String(url || ''); },
      updateCoverIndexSummaryText: updateCoverIndexSummaryText,
      loadCoverIndexFromDb: loadCoverIndexFromDb,
      syncCoverIndex: syncCoverIndex,
      selectCoverCandidate: selectCoverCandidate,
      renderCoverResults: renderCoverResults,
      resetCoverSnapResults: resetCoverSnapResults,
      handleSnapCover: handleSnapCover,
      handleShareToLens: handleShareToLens,
      handleLensPasteLookup: handleLensPasteLookup
    };
  }

  const exported = {
    createScannerCoverFlow: createScannerCoverFlow
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerCoverFlow = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
