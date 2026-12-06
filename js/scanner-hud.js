/**
 * @fileoverview Scanner Spotlight HUD, MusicBrainz/iTunes enrichment, and Batch Queue
 * tray controller (`window.DiskCrate.scannerHud`).
 */
(function (root) {
  'use strict';

  /**
   * Create a scanner HUD and batch queue state manager bound to scanner UI deps.
   * @param {object} deps
   * @returns {object}
   */
  function createScannerHud(deps) {
    let batchMode = false;
    let batchDefaultsOpen = false;
    let batchQueue = null;
    let lastHudCode = '';
    let lastHudLookupToken = 0;
    let lastHudLookupState = 'idle';
    let lastResolvedCandidates = [];
    let lastHudMatchSnapshot = null;
    const onlineLookupCache = new Map();

    function buildCard(norm, match, viaLabel, cand, extraOpts) {
      const ctx = deps.getContext();
      return deps.getDomMod().buildMatchCardHtml(
        norm,
        match,
        viaLabel,
        cand,
        Object.assign(
          {
            hasBatchQueue: Boolean(batchQueue),
            getLocalCoverUrl: ctx.getLocalCoverUrl
          },
          extraOpts || {}
        )
      );
    }

    function resolveThumb(targetMode, itemId, cand, itemRecord, opts) {
      const ctx = deps.getContext();
      return deps.getDomMod().resolveThumbInfo(
        targetMode,
        itemId,
        cand,
        itemRecord,
        Object.assign({ getLocalCoverUrl: ctx.getLocalCoverUrl }, opts || {})
      );
    }

    function renderBatchTray() {
      const trayEl = deps.getEl('scannerBatchTray');
      if (!trayEl) return;
      if (!batchQueue) {
        trayEl.classList.add('hidden');
        return;
      }
      const entries = batchQueue.getEntries();
      const summary = batchQueue.getSummary();
      const shouldShow = entries.length > 0 || (batchMode && deps.getActivePanel() === 'viewfinder');
      trayEl.classList.toggle('hidden', !shouldShow);

      const defaultsRow = deps.getEl('scannerBatchDefaultsRow');
      if (defaultsRow && defaultsRow.classList) {
        defaultsRow.classList.toggle('hidden', !batchDefaultsOpen);
      }
      const defaultsBtn = deps.getEl('scannerBatchDefaultsToggleBtn');
      if (defaultsBtn) {
        defaultsBtn.textContent = batchDefaultsOpen ? 'Options ▴' : 'Options ▾';
      }

      const summaryEl = deps.getEl('scannerBatchSummary');
      if (summaryEl) {
        const parts = [summary.total + ' queued'];
        if (summary.ownedWarnings > 0) parts.push(summary.ownedWarnings + ' already owned');
        if (summary.huntMatches > 0) parts.push(summary.huntMatches + ' on hunt');
        if (summary.pendingLookups > 0) parts.push(summary.pendingLookups + ' resolving');
        summaryEl.textContent = parts.join(' · ');
      }

      const commitBtn = deps.getEl('scannerCommitBatchBtn');
      if (commitBtn) {
        commitBtn.disabled = summary.readyToAdd === 0;
        commitBtn.textContent = 'Add All (' + summary.readyToAdd + ')';
      }

      const listEl = deps.getEl('scannerBatchList');
      if (!listEl) return;
      if (entries.length === 0) {
        listEl.innerHTML = '<div class="preset-sub">Point camera at a CD barcode to queue releases for batch save.</div>';
        return;
      }
      listEl.innerHTML = deps.getDomMod().buildBatchListHtml(entries);
    }

    function matchCandidateLocally(cand, rawCode) {
      if (!cand || typeof cand !== 'object') {
        return { status: 'unknown', code: String(rawCode || '') };
      }
      const ctx = deps.getContext();
      if (typeof ctx.lookupCandidateLocally === 'function') {
        const direct = ctx.lookupCandidateLocally(cand, rawCode);
        if (direct && (direct.status === 'owned' || direct.status === 'hunt')) {
          return direct;
        }
      }
      if (typeof ctx.lookupCodeLocally === 'function') {
        const probes = [cand.catNo]
          .concat(Array.isArray(cand.catNos) ? cand.catNos : [])
          .concat([cand.barcode])
          .filter(Boolean);
        for (let i = 0; i < probes.length; i++) {
          const res = ctx.lookupCodeLocally(probes[i]);
          if (res && (res.status === 'owned' || res.status === 'hunt')) {
            return Object.assign({}, res, { matchedVia: res.matchedVia || probes[i] });
          }
        }
      }
      return { status: 'unknown', code: String(rawCode || '') };
    }

    function hydrateMatchedCoverAsync(targetMode, itemId, token, codeSnapshot) {
      const ctx = deps.getContext();
      if (!targetMode || !itemId || typeof ctx.resolveLocalCover !== 'function' || !deps.isNavigatorOnline()) return;
      const domMod = deps.getDomMod();
      function applyResolvedCover(resolvedUrl) {
        if (token !== lastHudLookupToken || lastHudCode !== codeSnapshot) return;
        const primaryEl = deps.getEl('scannerHudPrimaryCard');
        const resultEl = deps.getEl('scannerManualResult');
        const thumbEl =
          (primaryEl && typeof primaryEl.querySelector === 'function' ? primaryEl.querySelector('[data-scanner-thumb]') : null) ||
          (resultEl && typeof resultEl.querySelector === 'function' ? resultEl.querySelector('[data-scanner-thumb]') : null);
        if (thumbEl) {
          thumbEl.className = 'scanner-thumb';
          thumbEl.innerHTML = resolvedUrl
            ? '<img src="' + domMod.escHtml(resolvedUrl) + '" alt="Cover art" loading="lazy" />'
            : '<span>💿</span>';
          return;
        }
        if (lastHudMatchSnapshot && primaryEl) {
          const snap = lastHudMatchSnapshot;
          primaryEl.innerHTML = buildCard(snap.norm, snap.match, snap.viaLabel, snap.cand, {
            candIdx: snap.candIdx,
            skipCoverHydrate: true,
            resolvedCoverUrl: resolvedUrl || ''
          });
        }
      }
      Promise.resolve()
        .then(function () { return ctx.resolveLocalCover(targetMode, itemId); })
        .then(function (resolvedUrl) {
          applyResolvedCover(resolvedUrl ? String(resolvedUrl) : '');
        })
        .catch(function () {
          applyResolvedCover('');
        });
    }

    function renderOnlineCandidatesIntoHud(code, candidates, token) {
      if (token !== lastHudLookupToken || lastHudCode !== code) return;
      lastHudLookupState = 'resolved';
      lastResolvedCandidates = Array.isArray(candidates) ? candidates : [];

      const candMatches = lastResolvedCandidates.slice(0, 3).map(function (c) {
        return { cand: c, localCheck: matchCandidateLocally(c, code) };
      });
      const firstLocalIdx = candMatches.findIndex(function (m) {
        return m.localCheck && (m.localCheck.status === 'owned' || m.localCheck.status === 'hunt');
      });

      const norm = deps.normalizeCode(code);
      const primaryEl = deps.getEl('scannerHudPrimaryCard');
      const ctx = deps.getContext();
      const canHydrateCover = typeof ctx.resolveLocalCover === 'function' && deps.isNavigatorOnline();
      if (firstLocalIdx >= 0) {
        const hit = candMatches[firstLocalIdx];
        const viaLabel = hit.localCheck.matchedVia || hit.cand.catNo || '';
        const mode = hit.localCheck.status;
        const rec = hit.localCheck.owned || hit.localCheck.hunt;
        deps.setReticleState(mode, 1200);
        lastHudMatchSnapshot = { norm: norm, match: hit.localCheck, viaLabel: viaLabel, cand: hit.cand, candIdx: firstLocalIdx };
        if (primaryEl) {
          primaryEl.innerHTML = buildCard(
            norm,
            hit.localCheck,
            viaLabel,
            hit.cand,
            { candIdx: firstLocalIdx, canHydrateCover: canHydrateCover }
          );
        }
        if (rec && rec.id && canHydrateCover && !resolveThumb(mode, rec.id, hit.cand, rec).url) {
          hydrateMatchedCoverAsync(mode, rec.id, token, code);
        }
      } else if (candMatches.length > 0) {
        deps.setReticleState('new', 1200);
        lastHudMatchSnapshot = { norm: norm, match: { status: 'unknown', code: norm.code }, viaLabel: '', cand: candMatches[0].cand, candIdx: 0 };
        if (primaryEl) {
          primaryEl.innerHTML = buildCard(
            norm,
            { status: 'unknown', code: norm.code },
            '',
            candMatches[0].cand,
            { candIdx: 0 }
          );
        }
      } else {
        deps.setReticleState('new', 1200);
        lastHudMatchSnapshot = { norm: norm, match: { status: 'unknown', code: norm.code }, viaLabel: '', cand: null, candIdx: null };
        if (primaryEl) {
          primaryEl.innerHTML = buildCard(norm, { status: 'unknown', code: norm.code }, '', null, {});
        }
      }

      const drawer = deps.getEl('scannerDetailsDrawer');
      const summaryEl = deps.getEl('scannerDetailsSummary');
      if (drawer && drawer.classList) {
        drawer.classList.toggle('hidden', candMatches.length === 0);
      }
      if (summaryEl) {
        summaryEl.textContent = 'MusicBrainz details & editions (' + candMatches.length + ')';
      }

      const onlineBox = deps.getEl('scannerHudOnlineStatus');
      if (!onlineBox) return;

      if (lastResolvedCandidates.length === 0) {
        onlineBox.innerHTML = '<div class="preset-sub">No MusicBrainz / iTunes match found — add or queue code manually.</div>';
        return;
      }
      onlineBox.innerHTML = deps.getDomMod().buildOnlineCandidatesHtml(candMatches, code, Boolean(batchQueue));
    }

    function renderHudMatchCard(norm, match, loadingOnline) {
      const resultEl = deps.getEl('scannerManualResult');
      if (!resultEl) return;

      lastHudCode = norm.code;
      lastResolvedCandidates = [];
      deps.setCodePill(norm.code);
      resultEl.classList.remove('hidden');

      if (match.status === 'owned' || match.status === 'hunt') {
        deps.setReticleState(match.status, 1200);
      } else {
        deps.setReticleState(loadingOnline ? 'loading' : 'new', loadingOnline ? 0 : 1200);
      }

      const ctx = deps.getContext();
      const canHydrateCover = typeof ctx.resolveLocalCover === 'function' && deps.isNavigatorOnline();
      lastHudMatchSnapshot = { norm: norm, match: match, viaLabel: match.matchedVia || '', cand: null, candIdx: null };
      const primaryHtml = buildCard(norm, match, match.matchedVia, null, {
        loadingOnline: !!loadingOnline,
        canHydrateCover: canHydrateCover
      });
      resultEl.innerHTML =
        '<div id="scannerHudPrimaryCard">' +
          primaryHtml +
        '</div>' +
        '<details id="scannerDetailsDrawer" class="scanner-more-details hidden">' +
          '<summary id="scannerDetailsSummary">MusicBrainz details &amp; editions</summary>' +
          '<div id="scannerHudOnlineStatus" class="scanner-cand-list"></div>' +
        '</details>';
      const primaryEl = deps.getEl('scannerHudPrimaryCard');
      if (primaryEl && !(typeof resultEl.contains === 'function' && resultEl.contains(primaryEl))) {
        primaryEl.innerHTML = primaryHtml;
      }
      if ((match.status === 'owned' && match.owned) || (match.status === 'hunt' && match.hunt)) {
        const matchedRec = match.owned || match.hunt;
        if (matchedRec && matchedRec.id && canHydrateCover && !resolveThumb(match.status, matchedRec.id, null, matchedRec).url) {
          hydrateMatchedCoverAsync(match.status, matchedRec.id, lastHudLookupToken, norm.code);
        }
      }
    }

    function refreshCurrentHud() {
      if (!lastHudCode) return;
      const code = lastHudCode;
      const norm = deps.normalizeCode(code);
      const ctx = deps.getContext();
      const match = typeof ctx.lookupCodeLocally === 'function'
        ? ctx.lookupCodeLocally(norm.code)
        : { status: 'unknown', code: norm.code };
      if (lastResolvedCandidates.length > 0) {
        renderOnlineCandidatesIntoHud(code, lastResolvedCandidates, lastHudLookupToken);
        if (match.status === 'owned' || match.status === 'hunt') {
          const primaryEl = deps.getEl('scannerHudPrimaryCard');
          const firstCand = lastResolvedCandidates[0];
          const rec = match.owned || match.hunt;
          const canHydrateCover = typeof ctx.resolveLocalCover === 'function' && deps.isNavigatorOnline();
          lastHudMatchSnapshot = { norm: norm, match: match, viaLabel: match.matchedVia || '', cand: firstCand, candIdx: 0 };
          if (primaryEl) {
            deps.setReticleState(match.status, 1200);
            primaryEl.innerHTML = buildCard(norm, match, match.matchedVia, firstCand, {
              candIdx: 0,
              canHydrateCover: canHydrateCover
            });
          }
          if (rec && rec.id && canHydrateCover && !resolveThumb(match.status, rec.id, firstCand, rec).url) {
            hydrateMatchedCoverAsync(match.status, rec.id, lastHudLookupToken, code);
          }
        }
        return;
      }
      renderHudMatchCard(norm, match, false);
    }

    function enrichUnknownScan(norm, token, queuedEntryKey) {
      const ctx = deps.getContext();
      const onlineBox = deps.getEl('scannerHudOnlineStatus');
      if (onlineLookupCache.has(norm.code)) {
        const cachedList = onlineLookupCache.get(norm.code);
        if (queuedEntryKey && batchQueue) {
          batchQueue.setLookupState(queuedEntryKey, 'resolved', cachedList, ctx.lookupCodeLocally, ctx.lookupCandidateLocally);
          renderBatchTray();
        }
        renderOnlineCandidatesIntoHud(norm.code, cachedList, token);
        return Promise.resolve(cachedList);
      }

      if (typeof ctx.lookupReleaseOnline !== 'function' || !deps.isNavigatorOnline()) {
        lastHudLookupState = 'resolved';
        const isOffline = !deps.isNavigatorOnline();
        const primaryEl = deps.getEl('scannerHudPrimaryCard');
        if (primaryEl) {
          primaryEl.innerHTML = buildCard(norm, { status: 'unknown', code: norm.code }, '', null, { offline: isOffline });
        }
        deps.setReticleState('new', 1200);
        if (onlineBox) {
          onlineBox.innerHTML = '<div class="preset-sub">Offline — enter metadata manually or queue code for later enrichment.</div>';
        }
        return Promise.resolve([]);
      }
      if (onlineBox) {
        onlineBox.innerHTML = '<div class="preset-sub">Searching MusicBrainz &amp; iTunes...</div>';
      }
      if (queuedEntryKey && batchQueue) {
        batchQueue.setLookupState(queuedEntryKey, 'loading', []);
        renderBatchTray();
      }
      const lookupArg = norm.codeType === 'catno' ? { codeType: 'catno' } : undefined;
      return Promise.resolve(ctx.lookupReleaseOnline(norm.code, lookupArg))
        .then(function (candidates) {
          const list = Array.isArray(candidates) ? candidates : [];
          if (list.length > 0) {
            onlineLookupCache.set(norm.code, list);
          }
          if (queuedEntryKey && batchQueue) {
            batchQueue.setLookupState(queuedEntryKey, 'resolved', list, ctx.lookupCodeLocally, ctx.lookupCandidateLocally);
            renderBatchTray();
          }
          renderOnlineCandidatesIntoHud(norm.code, list, token);
          return list;
        })
        .catch(function () {
          if (queuedEntryKey && batchQueue) {
            batchQueue.setLookupState(queuedEntryKey, 'error', []);
            renderBatchTray();
          }
          if (token === lastHudLookupToken && lastHudCode === norm.code) {
            lastHudLookupState = 'error';
            const primaryEl = deps.getEl('scannerHudPrimaryCard');
            if (primaryEl) {
              primaryEl.innerHTML = buildCard(norm, { status: 'unknown', code: norm.code }, '', null, {});
            }
            deps.setReticleState('new', 1200);
            const box = deps.getEl('scannerHudOnlineStatus');
            if (box) box.innerHTML = '<div class="preset-sub">Online lookup unavailable — add or queue manually.</div>';
          }
          return [];
        });
    }

    function handleDetectedCode(rawCode, source, opts) {
      const options = opts || {};
      const norm = deps.normalizeCode(rawCode, options.forceCodeType ? { forceCodeType: options.forceCodeType } : undefined);
      if (!norm.code) return false;
      const scanCooldown = deps.getScanCooldown();

      if (options.fromLiveCamera) {
        if (norm.code === lastHudCode && (lastHudLookupState === 'loading' || lastHudLookupState === 'resolved')) {
          if (scanCooldown) scanCooldown.shouldAccept(norm.code);
          return false;
        }
        if (scanCooldown && !scanCooldown.shouldAccept(norm.code)) {
          return false;
        }
        deps.triggerScanFeedback();
        const inputEl = deps.getEl('scannerManualInput');
        const isEditing = deps.isManualInputFocused() || (typeof document !== 'undefined' && document.activeElement === inputEl);
        if (inputEl && !isEditing) inputEl.value = norm.code;
      }

      const ctx = deps.getContext();
      const match = typeof ctx.lookupCodeLocally === 'function'
        ? ctx.lookupCodeLocally(norm.code)
        : { status: 'unknown', code: norm.code };

      lastHudLookupToken++;
      const token = lastHudLookupToken;
      const isUnknown = match.status === 'unknown';
      lastHudLookupState = isUnknown ? 'loading' : 'resolved';
      renderHudMatchCard(norm, match, isUnknown);

      let queuedKey = null;
      if (options.fromLiveCamera && !options.skipBatchEnqueue && batchMode && batchQueue) {
        const qRes = batchQueue.enqueue({
          code: norm.code,
          codeType: norm.codeType,
          source: source || 'camera',
          localMatch: match
        });
        if (qRes.added && qRes.entry) {
          queuedKey = qRes.entry.key;
        }
        renderBatchTray();
      }

      if (isUnknown) {
        enrichUnknownScan(norm, token, queuedKey);
      }
      return true;
    }

    function clearHudResult() {
      lastHudLookupToken++;
      lastHudCode = '';
      lastHudLookupState = 'idle';
      lastResolvedCandidates = [];
      lastHudMatchSnapshot = null;
      deps.clearPillAndFocusState();
      deps.setCodePill('');
      deps.setReticleState('idle');
      const scanCooldown = deps.getScanCooldown();
      if (scanCooldown && typeof scanCooldown.clear === 'function') {
        scanCooldown.clear();
      }
      const inputEl = deps.getEl('scannerManualInput');
      if (inputEl) inputEl.value = '';
      const resultEl = deps.getEl('scannerManualResult');
      if (resultEl) {
        resultEl.innerHTML = '';
        resultEl.classList.add('hidden');
      }
      deps.clearCoverLensDraft();
      deps.resetCoverSnapResults();
      if (deps.isCoverCollapsed() || deps.isCameraPaused()) {
        deps.resumeCamera();
      } else if (deps.isScanPaused()) {
        deps.setScanPaused(false);
      }
    }

    function runManualLookup() {
      const inputEl = deps.getEl('scannerManualInput');
      const resultEl = deps.getEl('scannerManualResult');
      if (!inputEl || !resultEl) return;
      const code = inputEl.value.trim();
      if (!code) {
        clearHudResult();
        return;
      }
      if (deps.getScanMode() !== 'cover') {
        deps.setScanPaused(true);
      }
      handleDetectedCode(code, 'manual', { fromLiveCamera: false });
    }

    async function commitBatchQueue() {
      const ctx = deps.getContext();
      if (!batchQueue || typeof ctx.commitScannedBatch !== 'function') return;
      const shopEl = deps.getEl('scannerBatchShop');
      const dateEl = deps.getEl('scannerBatchDate');
      const catEl = deps.getEl('scannerBatchCategory');
      const built = batchQueue.buildOwnedDrafts({
        purchaseShop: shopEl ? shopEl.value.trim() : '',
        purchaseDate: dateEl ? dateEl.value.trim() : '',
        category: catEl ? catEl.value.trim() : ''
      });
      if (!built || built.drafts.length === 0) return;

      const btn = deps.getEl('scannerCommitBatchBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await ctx.commitScannedBatch(built.drafts);
        if (res && res.ok) {
          batchQueue.removeMany(built.committedKeys);
          renderBatchTray();
        }
      } finally {
        if (btn) btn.disabled = batchQueue.getSummary().readyToAdd === 0;
      }
    }

    function handleManualResultError(e) {
      const img = e && e.target;
      if (!img || img.tagName !== 'IMG' || !img.parentNode) return;
      const fbMode = typeof img.getAttribute === 'function' ? img.getAttribute('data-cover-fallback-mode') : '';
      const fbId = typeof img.getAttribute === 'function' ? img.getAttribute('data-cover-fallback-id') : '';
      const ctx = deps.getContext();
      if (fbMode && fbId && typeof ctx.resolveLocalCover === 'function' && deps.isNavigatorOnline()) {
        img.parentNode.className = 'scanner-thumb scanner-thumb--loading';
        img.parentNode.innerHTML = deps.getDomMod().buildLoadingThumbInnerHtml();
        hydrateMatchedCoverAsync(fbMode, fbId, lastHudLookupToken, lastHudCode);
        return;
      }
      img.parentNode.innerHTML = '<span>💿</span>';
    }

    async function handleManualResultClick(e) {
      const btn = e && e.target && (typeof e.target.closest === 'function'
        ? e.target.closest('[data-scanner-clear], [data-scanner-edit-code], [data-scanner-jump], [data-scanner-add], [data-scanner-acquire], [data-scanner-found-add], [data-scanner-quick-add], [data-scanner-add-hunt], [data-scanner-add-hunt-code], [data-scanner-queue], [data-scanner-queue-cand], [data-scanner-edit-cand]')
        : e.target);
      if (!btn || typeof btn.getAttribute !== 'function') return;

      if (btn.getAttribute('data-scanner-clear')) {
        clearHudResult();
        return;
      }
      const editCodeVal = btn.getAttribute('data-scanner-edit-code');
      if (editCodeVal) {
        deps.beginCodeEdit(editCodeVal);
        return;
      }

      const ctx = deps.getContext();
      const jumpMode = btn.getAttribute('data-scanner-jump');
      const targetId = btn.getAttribute('data-target-id');
      const addCode = btn.getAttribute('data-scanner-add');
      const acquireId = btn.getAttribute('data-scanner-acquire');
      const foundAddHuntId = btn.getAttribute('data-scanner-found-add');
      const quickAddIdx = btn.getAttribute('data-scanner-quick-add');
      const addHuntIdx = btn.getAttribute('data-scanner-add-hunt');
      const addHuntCode = btn.getAttribute('data-scanner-add-hunt-code');
      const queueCode = btn.getAttribute('data-scanner-queue');
      const queueCandIdx = btn.getAttribute('data-scanner-queue-cand');
      const editCandIdx = btn.getAttribute('data-scanner-edit-cand');

      async function runAndRefresh(fn) {
        btn.disabled = true;
        try {
          await fn();
          refreshCurrentHud();
          renderBatchTray();
        } finally {
          btn.disabled = false;
        }
      }

      if (jumpMode && targetId && typeof ctx.onJumpToItem === 'function') {
        deps.closeScanner();
        ctx.onJumpToItem(jumpMode, targetId);
      } else if (foundAddHuntId && typeof ctx.foundAndAddHuntItem === 'function') {
        const candIdxAttr = btn.getAttribute('data-cand-idx');
        const cand = candIdxAttr !== null
          ? (lastResolvedCandidates[parseInt(candIdxAttr, 10)] || null)
          : (lastResolvedCandidates[0] || null);
        await runAndRefresh(function () { return ctx.foundAndAddHuntItem(foundAddHuntId, cand, lastHudCode); });
      } else if (quickAddIdx !== null && typeof ctx.quickAddReleaseFromScanner === 'function') {
        const cand = lastResolvedCandidates[parseInt(quickAddIdx, 10)] || null;
        await runAndRefresh(function () { return ctx.quickAddReleaseFromScanner(cand, lastHudCode); });
      } else if (addHuntIdx !== null && typeof ctx.addScannedItemToHunt === 'function') {
        const cand = lastResolvedCandidates[parseInt(addHuntIdx, 10)] || null;
        await runAndRefresh(function () { return ctx.addScannedItemToHunt(cand, lastHudCode); });
      } else if (addHuntCode && typeof ctx.addScannedItemToHunt === 'function') {
        await runAndRefresh(function () { return ctx.addScannedItemToHunt(null, addHuntCode); });
      } else if (acquireId && typeof ctx.onMarkHuntAcquired === 'function') {
        ctx.onMarkHuntAcquired(acquireId);
        refreshCurrentHud();
        renderBatchTray();
      } else if (queueCode && batchQueue) {
        const norm = deps.normalizeCode(queueCode);
        const match = typeof ctx.lookupCodeLocally === 'function'
          ? ctx.lookupCodeLocally(norm.code)
          : { status: 'unknown', code: norm.code };
        batchQueue.enqueue({ code: norm.code, codeType: norm.codeType, source: 'manual', localMatch: match });
        renderBatchTray();
      } else if (queueCandIdx !== null && batchQueue) {
        const c = lastResolvedCandidates[parseInt(queueCandIdx, 10)];
        const norm = deps.normalizeCode(lastHudCode);
        const match = typeof ctx.lookupCodeLocally === 'function'
          ? ctx.lookupCodeLocally(norm.code)
          : { status: 'unknown', code: norm.code };
        const qRes = batchQueue.enqueue({ code: norm.code, codeType: norm.codeType, source: 'online-match', localMatch: match });
        if (qRes.entry && c) {
          batchQueue.setLookupState(qRes.entry.key, 'resolved', [c], ctx.lookupCodeLocally, ctx.lookupCandidateLocally);
        }
        renderBatchTray();
      } else if (editCandIdx !== null && typeof ctx.openAddReleaseWithCandidate === 'function') {
        const cand = lastResolvedCandidates[parseInt(editCandIdx, 10)];
        deps.closeScanner();
        ctx.openAddReleaseWithCandidate(cand, lastHudCode);
      } else if (addCode && typeof ctx.openAddReleaseWithCode === 'function') {
        deps.closeScanner();
        ctx.openAddReleaseWithCode(addCode);
      }
    }

    function handleBatchListClick(e) {
      if (!batchQueue) return;
      const rawTarget = e && e.target;
      const rmBtn = rawTarget && typeof rawTarget.closest === 'function'
        ? rawTarget.closest('[data-batch-remove]')
        : rawTarget;
      const rmKey = rmBtn && typeof rmBtn.getAttribute === 'function' ? rmBtn.getAttribute('data-batch-remove') : null;
      if (rmKey) {
        batchQueue.remove(rmKey);
        renderBatchTray();
      }
    }

    function handleBatchListChange(e) {
      if (!batchQueue) return;
      const target = e && e.target;
      const dupKey = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-batch-dup') : null;
      if (dupKey) {
        batchQueue.setIncludeOwnedDuplicate(dupKey, !!target.checked);
        renderBatchTray();
      }
    }

    function resetForOpen(decMod, isCollectionMode) {
      if (decMod && !batchQueue) batchQueue = decMod.createScanBatchQueue();
      batchMode = Boolean(isCollectionMode);
      batchDefaultsOpen = false;
      lastHudLookupState = 'idle';
      lastHudCode = '';
      lastResolvedCandidates = [];
      lastHudMatchSnapshot = null;
      onlineLookupCache.clear();
    }

    return {
      resetForOpen: resetForOpen,
      clearOnlineCache: function () { onlineLookupCache.clear(); },
      getBatchQueue: function () { return batchQueue; },
      isBatchMode: function () { return batchMode; },
      toggleBatchMode: function () { batchMode = !batchMode; return batchMode; },
      toggleBatchDefaults: function () { batchDefaultsOpen = !batchDefaultsOpen; renderBatchTray(); },
      clearBatchQueue: function () { if (batchQueue) batchQueue.clear(); renderBatchTray(); },
      getLastHudCode: function () { return lastHudCode; },
      startExternalLookup: function (code, norm) {
        lastHudLookupToken++;
        const token = lastHudLookupToken;
        lastHudCode = code;
        lastHudLookupState = 'loading';
        renderHudMatchCard(norm, { status: 'unknown', code: code }, true);
        return token;
      },
      showResolvedMatch: function (norm, localMatch) {
        lastHudLookupToken++;
        lastHudLookupState = 'resolved';
        renderHudMatchCard(norm, localMatch, false);
      },
      renderBatchTray: renderBatchTray,
      commitBatchQueue: commitBatchQueue,
      renderOnlineCandidatesIntoHud: renderOnlineCandidatesIntoHud,
      renderHudMatchCard: renderHudMatchCard,
      refreshCurrentHud: refreshCurrentHud,
      handleDetectedCode: handleDetectedCode,
      runManualLookup: runManualLookup,
      clearHudResult: clearHudResult,
      handleManualResultError: handleManualResultError,
      handleManualResultClick: handleManualResultClick,
      handleBatchListClick: handleBatchListClick,
      handleBatchListChange: handleBatchListChange
    };
  }

  const exported = {
    createScannerHud: createScannerHud
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerHud = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
