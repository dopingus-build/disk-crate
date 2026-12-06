/**
 * @fileoverview Lazily loaded Phase 3b Opt-In Camera Scanner UI (`window.DiskCrate.scannerUI`).
 * Handles opt-in download confirmation, Engine Manager (download/delete/wipe),
 * live getUserMedia viewfinder with native BarcodeDetector / zxing-wasm Web Worker decoding,
 * 2-second scan cooldown, online MusicBrainz/iTunes HUD enrichment, rapid Batch Queue tray,
 * strict resource teardown on close/background, and offline manual code lookup.
 */
(function (root) {
  'use strict';

  function createScannerUI(initOpts) {
    const baseOpts = initOpts || {};
    let modalCreated = false;
    let isOpen = false;
    let currentContext = Object.assign({}, baseOpts);
    let activeManager = null;
    let activeManifest = null;
    let activeWorker = null;
    let activeStream = null;
    let activeVideoTrack = null;
    let torchEnabled = false;
    let facingMode = 'environment';
    let sampleTimer = null;
    let frameInFlight = false;
    let squareReticle = false;
    let activePanel = 'gate';
    let lifecycleBound = false;

    let activeCaps = { getUserMedia: false, Worker: false, WebAssembly: false, caches: false, nativeEan13: false };
    let nativeDetector = null;
    let workerBarcodeEngine = 'manual-only';
    let scanMode = 'barcode';
    let spineOrientation = 'auto';
    let spineAutoAngleIdx = 0;
    let spineEmptyVerticalCount = 0;
    let spineVerticalFlip = false;
    let workerOcrReady = false;
    let workerOcrPromise = null;
    let spineOptInPending = false;
    let spineDebugOpen = false;
    let lastSpineCropMeta = null;
    let lastSpineDebugImg = null;
    let workerCoverReady = false;
    let workerCoverPromise = null;
    let coverOptInPending = false;
    const ZOOM_STORAGE_BARCODE = 'disk_crate_scanner_zoom_barcode';
    const ZOOM_STORAGE_SPINE = 'disk_crate_scanner_zoom_spine';
    const ZOOM_STORAGE_COVER = 'disk_crate_scanner_zoom_cover';
    let zoomEngine = 'digital';
    let zoomMin = 1;
    let zoomMax = 3;
    let zoomStep = 0.1;
    let currentZoom = 1;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let pendingInitResolve = null;
    let pendingOcrResolve = null;
    let pendingCoverResolve = null;
    const pendingEmbedResolvers = new Map();
    let embedRequestSeq = 0;
    let spineConsensus = null;
    let soundEnabled = false;
    let scanCooldown = null;
    let reticleFlashTimer = null;
    let cameraPausedReason = '';
    let coverViewfinderCollapsed = false;
    let scanPaused = false;
    let manualInputFocused = false;
    let lastPillCode = '';

    function getEl(id) {
      return typeof document !== 'undefined' ? document.getElementById(id) : null;
    }

    function resolveSiblingMod(ctxKey, nsKey, cjsPath) {
      if (currentContext[ctxKey]) return currentContext[ctxKey];
      const ns = root && (root.DiskCrate || root.CDHunt);
      if (ns && ns[nsKey]) return ns[nsKey];
      if (typeof require === 'function') {
        try { return require(cjsPath); } catch (e) {}
      }
      return null;
    }

    function getManagerMod() {
      return resolveSiblingMod('scannerManager', 'scannerManager', './scanner-manager.js');
    }

    function getDecodersMod() {
      return resolveSiblingMod('scannerDecoders', 'scannerDecoders', './scanner-decoders.js');
    }

    function getDomMod() {
      return resolveSiblingMod('scannerDom', 'scannerDom', './scanner-dom.js');
    }

    function normalizeCode(rawCode, normOpts) {
      const dec = getDecodersMod();
      if (dec && typeof dec.normalizeScannedCode === 'function') {
        return dec.normalizeScannedCode(rawCode, normOpts);
      }
      const clean = String(rawCode || '').trim();
      const digits = clean.replace(/[\s-]+/g, '');
      const forceCat = !!(normOpts && normOpts.forceCodeType === 'catno');
      const isBarcode = !forceCat && /^\d{8,14}$/.test(digits);
      return {
        code: isBarcode ? digits : clean.replace(/[～〜]/g, '~').toUpperCase(),
        codeType: isBarcode ? 'barcode' : (clean ? 'catno' : 'unknown'),
        format: isBarcode ? 'BARCODE' : (clean ? 'CATNO' : null),
        isJapaneseJan: false,
        checksumValid: true
      };
    }

    function normalizeBarcode(rawCode) {
      const dec = getDecodersMod();
      if (dec && typeof dec.normalizeScannedBarcode === 'function') {
        return dec.normalizeScannedBarcode(rawCode);
      }
      const digits = String(rawCode || '').replace(/[\s-]+/g, '').trim();
      return {
        valid: /^\d{8,14}$/.test(digits),
        code: digits,
        format: digits.length === 13 ? 'EAN-13' : 'BARCODE',
        isJapaneseJan: false
      };
    }

    function isNavigatorOnline() {
      const nav = currentContext.navigatorImpl || (root && root.navigator) || null;
      return !nav || nav.onLine !== false;
    }

    function triggerScanFeedback() {
      const nav = currentContext.navigatorImpl || (root && root.navigator) || null;
      if (nav && typeof nav.vibrate === 'function') {
        try { nav.vibrate(35); } catch (e) {}
      }
      if (!soundEnabled) return;
      const g = currentContext.globalObj || root || {};
      const AudioCtor = g.AudioContext || g.webkitAudioContext;
      if (typeof AudioCtor !== 'function') return;
      try {
        const ctx = new AudioCtor();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 880;
        gain.gain.value = 0.06;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        if (typeof osc.stop === 'function') osc.stop(ctx.currentTime + 0.06);
      } catch (e) {}
    }

    function stopCameraOnly() {
      frameInFlight = false;
      setReticleState('idle');
      setLightHint('');
      if (sampleTimer !== null) {
        clearInterval(sampleTimer);
        sampleTimer = null;
      }
      if (activeStream && typeof activeStream.getTracks === 'function') {
        activeStream.getTracks().forEach(function (track) {
          try { track.stop(); } catch (e) {}
        });
      }
      activeStream = null;
      activeVideoTrack = null;
      torchEnabled = false;
      zoomEngine = 'digital';
      zoomMin = 1;
      zoomMax = 3;
      zoomStep = 0.1;
      pinchStartDist = 0;

      const videoEl = getEl('scannerVideo');
      if (videoEl) {
        try { videoEl.srcObject = null; } catch (e) {}
        if (videoEl.style) videoEl.style.transform = '';
      }
      const torchBtn = getEl('scannerTorchBtn');
      if (torchBtn) {
        torchBtn.classList.add('hidden');
        torchBtn.classList.remove('btn-active-filter');
        torchBtn.textContent = '⚡';
      }
      const online = isNavigatorOnline();
      setLivePill(online ? 'idle' : 'offline', online ? 'Idle' : 'Offline');
    }

    function rejectPendingEmbeds() {
      pendingEmbedResolvers.forEach(function (resFn) {
        resFn(null);
      });
      pendingEmbedResolvers.clear();
    }

    function teardownWorkerAndCamera() {
      stopCameraOnly();
      cameraPausedReason = '';
      scanPaused = false;
      coverViewfinderCollapsed = false;
      manualInputFocused = false;
      lastPillCode = '';
      setPauseOverlayVisible(false);
      updateResumeScanBtn();
      nativeDetector = null;
      workerBarcodeEngine = 'manual-only';
      workerOcrReady = false;
      workerOcrPromise = null;
      spineOptInPending = false;
      workerCoverReady = false;
      workerCoverPromise = null;
      coverOptInPending = false;
      spineAutoAngleIdx = 0;
      spineEmptyVerticalCount = 0;
      spineVerticalFlip = false;
      lastSpineCropMeta = null;
      lastSpineDebugImg = null;
      if (spineConsensus && typeof spineConsensus.clear === 'function') spineConsensus.clear();
      if (pendingInitResolve) {
        const resFn = pendingInitResolve;
        pendingInitResolve = null;
        resFn(false);
      }
      if (pendingOcrResolve) {
        const resOcr = pendingOcrResolve;
        pendingOcrResolve = null;
        resOcr(false);
      }
      if (pendingCoverResolve) {
        const resCov = pendingCoverResolve;
        pendingCoverResolve = null;
        resCov(false);
      }
      rejectPendingEmbeds();
      if (activeWorker) {
        try {
          if (typeof activeWorker.postMessage === 'function') {
            activeWorker.postMessage({ type: 'shutdown' });
          }
        } catch (e) {}
        try {
          if (typeof activeWorker.terminate === 'function') {
            activeWorker.terminate();
          }
        } catch (e) {}
        activeWorker = null;
      }
    }

    let wipeArmed = false;
    let wipeArmTimer = null;

    function resetWipeArm() {
      if (typeof clearTimeout === 'function') clearTimeout(wipeArmTimer);
      wipeArmTimer = null;
      wipeArmed = false;
      const wipeBtn = getEl('scannerWipeBtn');
      if (wipeBtn) {
        wipeBtn.textContent = 'Wipe Scanner Engine & Cache';
        if (wipeBtn.classList) wipeBtn.classList.remove('btn-confirm-armed');
      }
    }

    function showPanel(panelName) {
      if (panelName !== 'manager') resetWipeArm();
      activePanel = panelName;
      const map = {
        gate: 'scannerGatePanel',
        viewfinder: 'scannerViewfinderPanel',
        manager: 'scannerManagerPanel'
      };
      Object.keys(map).forEach(function (k) {
        const el = getEl(map[k]);
        if (el) el.classList.toggle('hidden', k !== panelName);
      });
    }

    function setHudStatus(text) {
      const el = getEl('scannerHudStatus');
      if (el) el.textContent = text;
    }

    function setSpineLiveStatus(text, isError) {
      const el = getEl('scannerSpineLiveText');
      if (!el) return;
      el.textContent = text;
      el.classList.toggle('scanner-spine-live-err', !!isError);
    }

    function renderSpineDebugPanel(ocrBoxes, cands, cons, dbg, luma) {
      if (!spineDebugOpen || scanMode !== 'spine') return;
      getDomMod().renderSpineDebugPanel(
        getEl('scannerDebugCanvas'),
        getEl('scannerDebugText'),
        {
          debugImg: lastSpineDebugImg,
          cropMeta: lastSpineCropMeta,
          currentZoom: currentZoom,
          workerOcrReady: workerOcrReady,
          spineOrientation: spineOrientation
        },
        ocrBoxes, cands, cons, dbg, luma
      );
    }

    function setLivePill(state, label) {
      const pill = getEl('scannerLivePill');
      if (!pill) return;
      if (pill.classList) {
        pill.classList.remove('offline', 'idle');
        if (state === 'offline') pill.classList.add('offline');
        else if (state !== 'live') pill.classList.add('idle');
      }
      pill.textContent = label || (state === 'live' ? 'Live' : state === 'offline' ? 'Offline' : 'Idle');
    }

    function setLightHint(hint) {
      const el = getEl('scannerLightHint');
      if (!el) return;
      const msg = hint === 'low-light'
        ? 'Low light — try ⚡'
        : hint === 'glare'
          ? 'Glare — tilt disc'
          : '';
      el.textContent = msg;
      if (el.classList) el.classList.toggle('hidden', !msg);
    }

    function setCodePill(code, rawEditableCode) {
      const el = getEl('scannerCodePill');
      const text = String(code || '').trim();
      lastPillCode = rawEditableCode !== undefined ? String(rawEditableCode || '').trim() : text;
      if (!el) return;
      el.textContent = text;
      if (el.classList) el.classList.toggle('hidden', !text);
      const lbl = getEl('scannerReticleLabel');
      if (lbl && lbl.classList) lbl.classList.toggle('hidden', !!text);
    }

    function setCoverStatus(text, isError) {
      const el = getEl('scannerCoverIndexSummary');
      if (!el) return;
      el.textContent = text;
      if (el.classList) el.classList.toggle('scanner-spine-live-err', !!isError);
    }

    function setLensHint(text) {
      const el = getEl('scannerLensHint');
      if (!el) return;
      el.textContent = text || '';
      if (el.classList) el.classList.toggle('hidden', !text);
    }

    function setPauseOverlayVisible(visible, text) {
      const overlay = getEl('scannerPauseOverlay');
      const txtEl = getEl('scannerPauseText');
      if (txtEl && text !== undefined) txtEl.textContent = text;
      if (overlay && overlay.classList) overlay.classList.toggle('hidden', !visible);
    }

    function updateResumeScanBtn() {
      const btn = getEl('scannerResumeScanBtn');
      if (btn && btn.classList) {
        btn.classList.toggle('hidden', !(scanPaused && scanMode !== 'cover' && activePanel === 'viewfinder'));
      }
    }

    function setCoverViewfinderCollapsed(collapsed) {
      coverViewfinderCollapsed = Boolean(collapsed && scanMode === 'cover');
      const bar = getEl('scannerCoverCollapsedBar');
      if (bar && bar.classList) bar.classList.toggle('hidden', !coverViewfinderCollapsed);
      const vfWrap = getEl('scannerViewfinderWrap');
      if (vfWrap && vfWrap.classList) vfWrap.classList.toggle('hidden', coverViewfinderCollapsed);
      const zoomBar = getEl('scannerZoomBar');
      if (zoomBar && zoomBar.classList) zoomBar.classList.toggle('hidden', coverViewfinderCollapsed);
      const coverBar = getEl('scannerCoverActionBar');
      if (coverBar && coverBar.classList) {
        coverBar.classList.toggle('hidden', scanMode !== 'cover' || coverViewfinderCollapsed);
      }
      if (coverViewfinderCollapsed) {
        setPauseOverlayVisible(false);
        cameraPausedReason = 'cover-review';
        stopCameraOnly();
        setLivePill('idle', 'Paused');
      }
    }

    function setScanPaused(paused) {
      scanPaused = Boolean(paused);
      if (scanPaused) {
        frameInFlight = false;
        if (sampleTimer !== null) {
          clearInterval(sampleTimer);
          sampleTimer = null;
        }
        if (spineConsensus && typeof spineConsensus.clear === 'function') {
          spineConsensus.clear();
        }
        updateResumeScanBtn();
        setLivePill('idle', 'Paused');
      } else {
        updateResumeScanBtn();
        if (cameraPausedReason) {
          resumeCamera();
        } else if (isOpen && activePanel === 'viewfinder' && activeStream && scanMode !== 'cover') {
          startFrameSamplingLoop();
          setLivePill(isNavigatorOnline() ? 'live' : 'offline');
        }
      }
    }

    function pauseCameraInPlace(reason) {
      cameraPausedReason = reason || 'background';
      stopCameraOnly();
      setLivePill('idle', 'Paused');
      if (activePanel === 'viewfinder' && !coverViewfinderCollapsed) {
        setPauseOverlayVisible(true, 'Camera paused while away');
      }
    }

    async function resumeCamera() {
      const wasCollapsed = coverViewfinderCollapsed;
      cameraPausedReason = '';
      scanPaused = false;
      manualInputFocused = false;
      setPauseOverlayVisible(false);
      updateResumeScanBtn();
      if (coverViewfinderCollapsed) {
        coverViewfinderCollapsed = false;
        const bar = getEl('scannerCoverCollapsedBar');
        if (bar && bar.classList) bar.classList.add('hidden');
        const vfWrap = getEl('scannerViewfinderWrap');
        if (vfWrap && vfWrap.classList) vfWrap.classList.remove('hidden');
        const zoomBar = getEl('scannerZoomBar');
        if (zoomBar && zoomBar.classList) zoomBar.classList.remove('hidden');
        updateScanModeUi();
      }
      if (!isOpen || activePanel !== 'viewfinder') return false;
      if (!activeWorker) {
        await initScannerWorkerFromCache();
      }
      const started = await startCamera();
      if (wasCollapsed && scanMode === 'cover' && !workerCoverReady) {
        await switchScanMode('cover');
      }
      return started;
    }

    function beginCodeEdit(code) {
      if (scanMode !== 'cover') {
        setScanPaused(true);
      }
      const inputEl = getEl('scannerManualInput');
      if (!inputEl) return;
      const nextVal = String(code || '').trim();
      if (nextVal) {
        inputEl.value = nextVal;
      }
      manualInputFocused = true;
      if (typeof inputEl.focus === 'function') inputEl.focus();
      if (typeof inputEl.select === 'function') inputEl.select();
    }

    function getZoomStorageKey(mode) {
      if (mode === 'spine') return ZOOM_STORAGE_SPINE;
      if (mode === 'cover') return ZOOM_STORAGE_COVER;
      return ZOOM_STORAGE_BARCODE;
    }

    function readSavedZoom(mode) {
      const key = getZoomStorageKey(mode);
      const st = currentContext.storage;
      try {
        const valStr = st && typeof st.safeGetItem === 'function'
          ? st.safeGetItem(key)
          : st && typeof st.getItem === 'function'
            ? st.getItem(key)
            : (root && root.localStorage ? root.localStorage.getItem(key) : null);
        const raw = parseFloat(valStr);
        return Number.isFinite(raw) && raw > 0 ? raw : 1;
      } catch (e) {
        return 1;
      }
    }

    function writeSavedZoom(mode, val) {
      const key = getZoomStorageKey(mode);
      const st = currentContext.storage;
      try {
        const str = val.toFixed(1);
        if (st && typeof st.safeSetItem === 'function') st.safeSetItem(key, str);
        else if (st && typeof st.setItem === 'function') st.setItem(key, str);
        else if (root && root.localStorage) root.localStorage.setItem(key, str);
      } catch (e) {}
    }

    function formatZoomLabel(val) {
      return Number(val.toFixed(1)) + '×';
    }

    function clampZoom(val) {
      const n = Number.isFinite(val) ? val : 1;
      return Math.max(zoomMin, Math.min(zoomMax, Math.round(n * 10) / 10));
    }

    function updateZoomUi() {
      const label = formatZoomLabel(currentZoom);
      const zoomBtn = getEl('scannerZoomBtn');
      if (zoomBtn) {
        zoomBtn.textContent = label;
        zoomBtn.classList.toggle('btn-active-filter', currentZoom !== 1);
      }
      const valEl = getEl('scannerZoomValue');
      if (valEl) valEl.textContent = label;
      const sliderEl = getEl('scannerZoomSlider');
      if (sliderEl) {
        sliderEl.min = String(zoomMin);
        sliderEl.max = String(zoomMax);
        sliderEl.step = String(zoomStep);
        sliderEl.value = String(currentZoom);
      }
      const outBtn = getEl('scannerZoomOutBtn');
      if (outBtn) outBtn.disabled = currentZoom <= zoomMin + 0.01;
      const inBtn = getEl('scannerZoomInBtn');
      if (inBtn) inBtn.disabled = currentZoom >= zoomMax - 0.01;
    }

    function applyZoomLevel(rawLevel, opts) {
      currentZoom = clampZoom(rawLevel);
      if (!opts || opts.persist !== false) {
        writeSavedZoom(scanMode, currentZoom);
      }
      const videoEl = getEl('scannerVideo');
      if (zoomEngine === 'hardware' && activeVideoTrack && typeof activeVideoTrack.applyConstraints === 'function') {
        if (videoEl && videoEl.style) videoEl.style.transform = '';
        Promise.resolve(activeVideoTrack.applyConstraints({ advanced: [{ zoom: currentZoom }] })).catch(function () {});
      } else if (videoEl && videoEl.style) {
        videoEl.style.transform = currentZoom > 1 ? 'scale(' + currentZoom + ')' : '';
      }
      updateZoomUi();
    }

    function cycleZoomPreset() {
      const presets = [1, 2, 3].filter(function (p) { return p >= zoomMin && p <= zoomMax; });
      const list = presets.length >= 2 ? presets : [zoomMin, zoomMax];
      const next = list.find(function (p) { return p > currentZoom + 0.05; });
      applyZoomLevel(next !== undefined ? next : list[0]);
    }

    function setReticleState(kind, autoClearMs) {
      if (reticleFlashTimer !== null) {
        if (typeof clearTimeout === 'function') clearTimeout(reticleFlashTimer);
        reticleFlashTimer = null;
      }
      const ret = getEl('scannerReticle');
      if (!ret || !ret.classList) return;
      ret.classList.remove(
        'scanner-reticle--loading',
        'scanner-reticle--hunt',
        'scanner-reticle--owned',
        'scanner-reticle--new'
      );
      if (kind && kind !== 'idle') {
        ret.classList.add('scanner-reticle--' + kind);
        if (autoClearMs > 0 && typeof setTimeout === 'function') {
          reticleFlashTimer = setTimeout(function () {
            reticleFlashTimer = null;
            const cur = getEl('scannerReticle');
            if (cur && cur.classList) {
              cur.classList.remove(
                'scanner-reticle--loading',
                'scanner-reticle--hunt',
                'scanner-reticle--owned',
                'scanner-reticle--new'
              );
            }
          }, autoClearMs);
          if (reticleFlashTimer && typeof reticleFlashTimer.unref === 'function') {
            reticleFlashTimer.unref();
          }
        }
      }
    }

    function setCamError(msg) {
      const el = getEl('scannerCamError');
      const row = getEl('scannerCamErrorRow');
      if (el) {
        if (msg) {
          el.textContent = msg;
          el.classList.remove('hidden');
        } else {
          el.textContent = '';
          el.classList.add('hidden');
        }
      }
      if (row && row.classList) row.classList.toggle('hidden', !msg);
    }

    function getActiveSpineAngle() {
      if (spineOrientation === 'horizontal') return 0;
      if (spineOrientation === 'vertical') return spineVerticalFlip ? 90 : -90;
      return [0, 90, -90][spineAutoAngleIdx];
    }

    function updateScanModeUi() {
      const bcBtn = getEl('scannerModeBarcodeBtn');
      const spBtn = getEl('scannerModeSpineBtn');
      const covBtn = getEl('scannerModeCoverBtn');
      if (bcBtn && bcBtn.classList) bcBtn.classList.toggle('active', scanMode === 'barcode');
      if (spBtn && spBtn.classList) spBtn.classList.toggle('active', scanMode === 'spine');
      if (covBtn && covBtn.classList) covBtn.classList.toggle('active', scanMode === 'cover');

      const orientBtn = getEl('scannerSpineOrientBtn');
      if (orientBtn) {
        if (orientBtn.classList) orientBtn.classList.toggle('hidden', scanMode !== 'spine');
        orientBtn.textContent = spineOrientation === 'auto' ? '⟳' : spineOrientation === 'horizontal' ? '↔' : '↕';
        orientBtn.classList.toggle('btn-active-filter', scanMode === 'spine' && spineOrientation !== 'auto');
        if (typeof orientBtn.setAttribute === 'function') {
          const orientTitle = spineOrientation === 'auto'
            ? 'Auto-rotate text (0° / ±90°)'
            : spineOrientation === 'horizontal'
              ? 'Horizontal text lock (0°)'
              : 'Vertical text lock (±90°)';
          orientBtn.setAttribute('title', orientTitle);
          orientBtn.setAttribute('aria-label', orientTitle);
        }
      }

      const ret = getEl('scannerReticle');
      const lbl = getEl('scannerReticleLabel');
      if (ret && ret.classList) {
        ret.classList.toggle('scanner-reticle--square', scanMode === 'barcode' && squareReticle);
        ret.classList.toggle('scanner-reticle--cover', scanMode === 'cover');
        ret.classList.toggle('scanner-reticle--spine-auto', scanMode === 'spine' && spineOrientation === 'auto');
        ret.classList.toggle('scanner-reticle--spine-h', scanMode === 'spine' && spineOrientation === 'horizontal');
        ret.classList.toggle('scanner-reticle--spine-v', scanMode === 'spine' && spineOrientation === 'vertical');
      }
      if (lbl) {
        lbl.textContent = scanMode === 'cover'
          ? 'TOP · Align Front Cover'
          : scanMode === 'spine'
            ? (spineOrientation === 'auto' ? 'Align Catalog #' : spineOrientation === 'horizontal' ? 'Horizontal Text (0°)' : 'Vertical Text (±90°)')
            : (squareReticle ? 'Align Front Cover (Square Guide)' : 'Align Barcode');
        const codePill = getEl('scannerCodePill');
        if (lbl.classList) {
          lbl.classList.toggle('hidden', !!(codePill && codePill.classList && !codePill.classList.contains('hidden')));
        }
      }
      const liveBar = getEl('scannerSpineLiveBar');
      if (liveBar && liveBar.classList) liveBar.classList.toggle('hidden', scanMode !== 'spine');
      const collapsedCover = scanMode === 'cover' && coverViewfinderCollapsed;
      const collapsedBar = getEl('scannerCoverCollapsedBar');
      if (collapsedBar && collapsedBar.classList) collapsedBar.classList.toggle('hidden', !collapsedCover);
      const vfWrap = getEl('scannerViewfinderWrap');
      if (vfWrap && vfWrap.classList) vfWrap.classList.toggle('hidden', collapsedCover);
      const zoomBar = getEl('scannerZoomBar');
      if (zoomBar && zoomBar.classList) zoomBar.classList.toggle('hidden', collapsedCover);
      const coverBar = getEl('scannerCoverActionBar');
      if (coverBar && coverBar.classList) coverBar.classList.toggle('hidden', scanMode !== 'cover' || collapsedCover);
      const coverRes = getEl('scannerCoverResultsBox');
      if (coverRes && coverRes.classList) {
        coverRes.classList.toggle('hidden', scanMode !== 'cover' || !coverFlow.getCapturedDataUrl());
      }
      updateResumeScanBtn();
      const dbgPanel = getEl('scannerDebugPanel');
      if (dbgPanel && dbgPanel.classList) dbgPanel.classList.toggle('hidden', scanMode !== 'spine' || !spineDebugOpen);
      const dbgBtn = getEl('scannerDebugToggleBtn');
      if (dbgBtn) {
        dbgBtn.textContent = spineDebugOpen ? 'Debug ▴' : 'Debug ▾';
        if (typeof dbgBtn.setAttribute === 'function') dbgBtn.setAttribute('aria-expanded', spineDebugOpen ? 'true' : 'false');
      }
    }

    function updateModeToggleButtons() {
      const batchBtn = getEl('scannerBatchToggleBtn');
      const isBatch = hud.isBatchMode();
      if (batchBtn) {
        batchBtn.textContent = isBatch ? 'Batch: On' : 'Batch: Off';
        batchBtn.classList.toggle('btn-active-filter', isBatch);
      }
      const soundBtn = getEl('scannerSoundToggleBtn');
      if (soundBtn) {
        soundBtn.textContent = soundEnabled ? '🔊' : '🔇';
        if (typeof soundBtn.setAttribute === 'function') {
          soundBtn.setAttribute('aria-label', soundEnabled ? 'Sound On' : 'Sound Off');
          soundBtn.setAttribute('title', soundEnabled ? 'Sound On' : 'Sound Off');
        }
        soundBtn.classList.toggle('btn-active-filter', soundEnabled);
      }
      updateScanModeUi();
    }

    async function refreshManagerPanel() {
      const managerMod = getManagerMod();
      const fmt = managerMod ? managerMod.formatBytes : function (b) { return b + ' B'; };
      const caps = managerMod && typeof managerMod.detectCapabilities === 'function'
        ? await managerMod.detectCapabilities(currentContext.globalObj || root)
        : activeCaps;
      activeCaps = caps;

      const status = activeManager
        ? await activeManager.getPackStatus(activeManifest, { nativeEan13: !!caps.nativeEan13 })
        : { packs: [], installedBytes: 0 };

      const listEl = getEl('scannerManagerPacksList');
      if (listEl) {
        listEl.innerHTML = getDomMod().buildManagerPacksHtml(status.packs, fmt);
      }

      const footEl = getEl('scannerCacheFootprint');
      if (footEl) {
        footEl.textContent = 'Offline Scanner Cache: ' + fmt(status.installedBytes || 0);
      }

      const capsEl = getEl('scannerCapsText');
      if (capsEl) {
        const hasZxingPack = (status.packs || []).some(function (p) { return p.id === 'barcode-wasm' && p.available; });
        const barcodeCap = caps.nativeEan13
          ? 'Yes (0 MB)'
          : hasZxingPack
            ? 'No (ZXing WASM)'
            : 'Planned Fallback';
        capsEl.textContent =
          'Camera: ' + (caps.getUserMedia ? 'Supported' : 'Unavailable') +
          ' · EAN-13 Native: ' + barcodeCap +
          ' · WASM Worker: ' + (caps.Worker && caps.WebAssembly ? 'Ready' : 'Unsupported');
      }
    }

    async function initScannerWorkerFromCache() {
      if (!activeManager || !activeManifest) return false;
      if (activeWorker) return true;

      const reqPack = (activeManifest.packs || []).find(function (p) { return p && p.required && p.available !== false; });
      const wasmFile = reqPack && Array.isArray(reqPack.files) ? reqPack.files[0] : null;
      if (!wasmFile) return false;

      const wasmBytes = await activeManager.readCachedFileBytes(wasmFile.path, wasmFile.sha256);
      if (!wasmBytes) return false;

      const WorkerCtor = currentContext.WorkerCtor || (root && root.Worker);
      if (typeof WorkerCtor !== 'function') {
        setHudStatus('Worker API unavailable — manual code lookup active');
        return false;
      }

      const managerMod = getManagerMod();
      const caps = managerMod && typeof managerMod.detectCapabilities === 'function'
        ? await managerMod.detectCapabilities(currentContext.globalObj || root)
        : activeCaps;
      activeCaps = caps;

      nativeDetector = null;
      if (caps.nativeEan13) {
        const gObj = currentContext.globalObj || root;
        const DetectorCtor = (gObj && gObj.BarcodeDetector) || (typeof BarcodeDetector === 'function' ? BarcodeDetector : null);
        if (typeof DetectorCtor === 'function') {
          try {
            nativeDetector = new DetectorCtor({ formats: ['ean_13', 'ean_8', 'upc_a'] });
          } catch (e) {
            nativeDetector = null;
          }
        }
      }

      let barcodeJsBytes = null;
      let barcodeWasmBytes = null;
      const bcPack = (activeManifest.packs || []).find(function (p) {
        return p && p.id === 'barcode-wasm' && p.available !== false && Array.isArray(p.files) && p.files.length >= 2;
      });
      if (!nativeDetector && bcPack) {
        const jsFile = bcPack.files.find(function (f) { return String(f.path).endsWith('.js'); });
        const bcWasmFile = bcPack.files.find(function (f) { return String(f.path).endsWith('.wasm'); });
        if (jsFile && bcWasmFile) {
          barcodeJsBytes = await activeManager.readCachedFileBytes(jsFile.path, jsFile.sha256);
          barcodeWasmBytes = await activeManager.readCachedFileBytes(bcWasmFile.path, bcWasmFile.sha256);
        }
      }

      const workerUrl = currentContext.workerUrl || './js/scanner-worker.js';
      const worker = new WorkerCtor(workerUrl);
      activeWorker = worker;

      return new Promise(function (resolve) {
        pendingInitResolve = resolve;

        worker.onmessage = function (ev) {
          const msg = ev && ev.data ? ev.data : {};
          if (msg.type === 'ready') {
            workerBarcodeEngine = msg.barcodeEngine || (nativeDetector ? 'native-barcode-detector' : 'manual-only');
            const engineNote = workerBarcodeEngine === 'zxing-wasm'
              ? ' · ZXing Barcode Ready'
              : workerBarcodeEngine === 'native-barcode-detector'
                ? ' · Native Barcode Ready'
                : '';
            setHudStatus('WASM Shell v' + (msg.engineVersion || 1) + ' Ready (ping ' + (msg.ping || 301) + ')' + engineNote);
            setLivePill(isNavigatorOnline() ? 'live' : 'offline');
            if (pendingInitResolve) {
              const fn = pendingInitResolve;
              pendingInitResolve = null;
              fn(true);
            }
          } else if (msg.type === 'ocr-ready') {
            workerOcrReady = true;
            setHudStatus('PP-OCRv4 Spine OCR Ready (' + (msg.provider || 'wasm') + ')');
            setSpineLiveStatus('PP-OCRv4 Ready — aim spine inside strip');
            if (pendingOcrResolve) {
              const fnOcr = pendingOcrResolve;
              pendingOcrResolve = null;
              fnOcr(true);
            }
          } else if (msg.type === 'cover-ready') {
            workerCoverReady = true;
            setHudStatus('MobileCLIP-S0 Cover Matcher Ready (' + (msg.provider || 'wasm') + ')');
            coverFlow.updateCoverIndexSummaryText();
            if (pendingCoverResolve) {
              const fnCov = pendingCoverResolve;
              pendingCoverResolve = null;
              fnCov(true);
            }
          } else if (msg.type === 'cover-embedded') {
            const embResolve = pendingEmbedResolvers.get(msg.requestId);
            if (embResolve) {
              pendingEmbedResolvers.delete(msg.requestId);
              embResolve({
                vectors: msg.vectors || {},
                dims: msg.dims || 0,
                ms: msg.ms || 0
              });
            }
          } else if (msg.type === 'frame-result') {
            frameInFlight = false;
            if (scanPaused || cameraPausedReason) return;
            const cntEl = getEl('scannerFrameCounter');
            if (cntEl) cntEl.textContent = String(msg.framesProcessed || 0) + ' frames';
            if (msg.mode === 'spine') {
              setHudStatus('Spine OCR Live (' + spineOrientation + ') · ' + (msg.hint || 'ready') + ' (luma ' + (msg.luma !== undefined ? msg.luma : 0) + ')');
            } else {
              const decoderTag = msg.barcodeEngine === 'zxing-wasm'
                ? 'ZXing'
                : nativeDetector
                  ? 'Native'
                  : 'Shell';
              setHudStatus(
                'WASM Live (' + decoderTag + ') · ' + (msg.hint || 'ready') + ' (luma ' + (msg.luma !== undefined ? msg.luma : 0) + ')'
              );
            }
            setLightHint(msg.hint);
            setLivePill(isNavigatorOnline() ? 'live' : 'offline');

            if (msg.mode === 'spine') {
              const ocrBoxes = Array.isArray(msg.ocrBoxes) ? msg.ocrBoxes : [];
              const decMod = getDecodersMod();
              const cands = decMod && typeof decMod.extractSpineCatalogCandidates === 'function'
                ? decMod.extractSpineCatalogCandidates(ocrBoxes)
                : [];
              const dbg = msg.ocrDebug || { detW: 0, detH: 0, detMaxProb: 0, rawBoxCount: 0, recBoxCount: ocrBoxes.length, ms: 0 };
              const angleNow = getActiveSpineAngle();
              const cons = spineConsensus ? spineConsensus.pushFrame(cands, Date.now(), currentContext.lookupCodeLocally) : null;
              let spineAutoPaused = false;
              if (cons && cons.confirmed) {
                hud.handleDetectedCode(cons.confirmed.code, 'spine-ocr', {
                  fromLiveCamera: true,
                  forceCodeType: 'catno',
                  skipBatchEnqueue: true
                });
                setCodePill(cons.confirmed.code, cons.confirmed.code);
                spineAutoPaused = true;
              } else if (cons && cons.tentative) {
                setCodePill('Reading: ' + cons.tentative.code + '…', cons.tentative.code);
              } else {
                const pillEl = getEl('scannerCodePill');
                if (pillEl && pillEl.textContent.indexOf('Reading:') === 0) {
                  setCodePill(hud.getLastHudCode());
                }
              }
              const unconfirmableRead = cands.length === 0 || (
                !(cons && cons.confirmed) &&
                (cands[0].score < 0.55 || (cons && cons.tentative && cons.tentative.hits >= 2))
              );
              if (unconfirmableRead && (spineOrientation === 'auto' || spineOrientation === 'vertical')) {
                spineEmptyVerticalCount++;
                const flipThresh = spineOrientation === 'auto' && cands.length === 0 ? 1 : 2;
                if (spineEmptyVerticalCount >= flipThresh) {
                  spineEmptyVerticalCount = 0;
                  if (spineOrientation === 'auto') spineAutoAngleIdx = (spineAutoAngleIdx + 1) % 3;
                  else spineVerticalFlip = !spineVerticalFlip;
                  if (spineConsensus) spineConsensus.clear();
                }
              } else {
                spineEmptyVerticalCount = 0;
              }
              const boxPreview = ocrBoxes.slice(0, 3).map(function (b) { return '"' + b.text + '"'; }).join(' ');
              const unit = ocrBoxes.length === 1 ? ' box' : ' boxes';
              const summaryText = ocrBoxes.length
                ? dbg.ms + 'ms · ' + ocrBoxes.length + unit + ' · ' + boxPreview + (cands.length ? ' → ' + cands[0].code : ' (no catno)')
                : dbg.ms + 'ms · 0 boxes (det ' + dbg.detMaxProb + ', ' + angleNow + '°)';
              setSpineLiveStatus(spineAutoPaused ? summaryText + ' · Paused' : summaryText);
              renderSpineDebugPanel(ocrBoxes, cands, cons, dbg, Math.round(msg.luma || 0));
              if (spineAutoPaused) {
                setScanPaused(true);
              }
            } else {
              const matches = Array.isArray(msg.matches) ? msg.matches : [];
              matches.forEach(function (m) {
                if (m && m.code) {
                  hud.handleDetectedCode(m.code, m.source || 'zxing-wasm', { fromLiveCamera: true });
                }
              });
            }
          } else if (msg.type === 'error') {
            frameInFlight = false;
            const errTxt = msg.error || 'Unknown error';
            setHudStatus('Worker Error: ' + errTxt);
            rejectPendingWorkerOps(errTxt, 'Worker error: ');
          }
        };

        function rejectPendingWorkerOps(errTxt, prefix) {
          if (scanMode === 'spine') setSpineLiveStatus(prefix + errTxt, true);
          else if (scanMode === 'cover') setCoverStatus(prefix + errTxt, true);
          if (pendingInitResolve) {
            const fnErr = pendingInitResolve;
            pendingInitResolve = null;
            fnErr(false);
          }
          if (pendingOcrResolve) {
            const fnOcrErr = pendingOcrResolve;
            pendingOcrResolve = null;
            fnOcrErr(false);
          }
          if (pendingCoverResolve) {
            const fnCovErr = pendingCoverResolve;
            pendingCoverResolve = null;
            fnCovErr(false);
          }
          rejectPendingEmbeds();
        }

        worker.onerror = function (err) {
          frameInFlight = false;
          const failTxt = err && err.message ? err.message : 'Load error';
          setHudStatus('Worker Failed: ' + failTxt);
          rejectPendingWorkerOps(failTxt, 'Worker failed: ');
        };

        const initMsg = {
          type: 'init',
          wasmBytes: new Uint8Array(wasmBytes.slice(0)),
          nativeEan13: !!caps.nativeEan13
        };
        if (barcodeJsBytes && barcodeWasmBytes) {
          initMsg.barcodeJsBytes = new Uint8Array(barcodeJsBytes.slice(0));
          initMsg.barcodeWasmBytes = new Uint8Array(barcodeWasmBytes.slice(0));
        }
        worker.postMessage(initMsg);
      });
    }

    async function readOrtRuntimeBytes(packs) {
      const ortPack = packs.find(function (p) { return p && p.id === 'onnx-runtime' && p.available !== false; });
      if (!ortPack) return null;
      const ortFiles = ortPack.files;
      const ortJsFile = ortFiles.find(function (f) { return String(f.path).endsWith('.js'); });
      const ortWasmFile = ortFiles.find(function (f) { return String(f.path).endsWith('.wasm'); });
      if (!ortJsFile || !ortWasmFile) return null;
      const pair = await Promise.all([
        activeManager.readCachedFileBytes(ortJsFile.path, ortJsFile.sha256),
        activeManager.readCachedFileBytes(ortWasmFile.path, ortWasmFile.sha256)
      ]);
      if (!pair[0] || !pair[1]) return null;
      return { ortJsBytes: pair[0], ortWasmBytes: pair[1] };
    }

    async function initOcrInWorkerFromCache() {
      if (workerOcrReady) return true;
      if (workerOcrPromise) return workerOcrPromise;
      if (!activeManager || !activeManifest || !activeWorker) return false;

      const packs = activeManifest.packs;
      const ocrPack = packs.find(function (p) { return p && p.id === 'catno-ocr' && p.available !== false; });
      if (!ocrPack) return false;

      workerOcrPromise = (async function () {
        const ort = await readOrtRuntimeBytes(packs);
        const ocrFiles = ocrPack.files;
        const detFile = ocrFiles.find(function (f) { return String(f.path).indexOf('_det') !== -1; });
        const recFile = ocrFiles.find(function (f) { return String(f.path).indexOf('_rec') !== -1; });
        const dictFile = ocrFiles.find(function (f) { return String(f.path).endsWith('.txt'); });
        if (!ort || !detFile || !recFile || !dictFile) return false;

        const loaded = await Promise.all([
          activeManager.readCachedFileBytes(detFile.path, detFile.sha256),
          activeManager.readCachedFileBytes(recFile.path, recFile.sha256),
          activeManager.readCachedFileBytes(dictFile.path, dictFile.sha256)
        ]);
        if (loaded.some(function (b) { return !b; })) return false;

        const dictText = new TextDecoder().decode(new Uint8Array(loaded[2]));
        return new Promise(function (resolve) {
          pendingOcrResolve = resolve;
          activeWorker.postMessage({
            type: 'init-ocr',
            ortJsBytes: new Uint8Array(ort.ortJsBytes.slice(0)),
            ortWasmBytes: new Uint8Array(ort.ortWasmBytes.slice(0)),
            detModelBytes: new Uint8Array(loaded[0].slice(0)),
            recModelBytes: new Uint8Array(loaded[1].slice(0)),
            dictText: dictText
          });
        });
      })().finally(function () {
        workerOcrPromise = null;
      });
      return workerOcrPromise;
    }

    async function initCoverInWorkerFromCache() {
      if (workerCoverReady) return true;
      if (workerCoverPromise) return workerCoverPromise;
      if (!activeManager || !activeManifest || !activeWorker) return false;

      const packs = activeManifest.packs;
      const coverPack = packs.find(function (p) { return p && p.id === 'cover-embed' && p.available !== false; });
      if (!coverPack) return false;

      workerCoverPromise = (async function () {
        const ort = await readOrtRuntimeBytes(packs);
        const coverModelFile = (coverPack.files || []).find(function (f) { return String(f.path).endsWith('.onnx'); });
        if (!ort || !coverModelFile) return false;

        const modelBytes = await activeManager.readCachedFileBytes(coverModelFile.path, coverModelFile.sha256);
        if (!modelBytes) return false;

        return new Promise(function (resolve) {
          pendingCoverResolve = resolve;
          activeWorker.postMessage({
            type: 'init-cover',
            ortJsBytes: new Uint8Array(ort.ortJsBytes.slice(0)),
            ortWasmBytes: new Uint8Array(ort.ortWasmBytes.slice(0)),
            coverModelBytes: new Uint8Array(modelBytes.slice(0))
          });
        });
      })().finally(function () {
        workerCoverPromise = null;
      });
      return workerCoverPromise;
    }

    function requestCoverEmbed(pixels, width, height, crops) {
      if (!activeWorker || !workerCoverReady || !pixels) return Promise.resolve(null);
      const reqId = ++embedRequestSeq;
      const copy = new Uint8ClampedArray(pixels);
      return new Promise(function (resolve) {
        pendingEmbedResolvers.set(reqId, resolve);
        const msg = {
          type: 'embed-cover',
          requestId: reqId,
          pixels: copy,
          width: width,
          height: height,
          crops: crops || ['full']
        };
        activeWorker.postMessage(msg, [copy.buffer]);
      });
    }

    function setModeOptInOverlay(overlayId, textId, btnId, visible, text, enableBtnVisible) {
      const overlay = getEl(overlayId);
      const txtEl = getEl(textId);
      const btnEl = getEl(btnId);
      if (txtEl && text !== undefined) txtEl.textContent = text;
      if (btnEl && btnEl.classList && enableBtnVisible !== undefined) {
        btnEl.classList.toggle('hidden', !enableBtnVisible);
      }
      if (overlay && overlay.classList) overlay.classList.toggle('hidden', !visible);
    }

    function setSpineOptInOverlay(visible, text, enableBtnVisible) {
      setModeOptInOverlay('scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', visible, text, enableBtnVisible);
    }

    function setCoverOptInOverlay(visible, text, enableBtnVisible) {
      setModeOptInOverlay('scannerCoverOptInOverlay', 'scannerCoverOptInText', 'scannerEnableCoverBtn', visible, text, enableBtnVisible);
    }

    async function switchScanMode(nextMode) {
      const mode = nextMode === 'spine' ? 'spine' : nextMode === 'cover' ? 'cover' : 'barcode';
      const prevMode = scanMode;
      scanMode = mode;
      scanPaused = false;
      if (mode !== prevMode) {
        const manInput = getEl('scannerManualInput');
        if (manInput && !manualInputFocused) {
          manInput.value = '';
        }
        lastPillCode = '';
        setCodePill('');
        if (mode !== 'cover') {
          coverFlow.clearCoverLensDraft();
        }
      }
      manualInputFocused = false;
      if (mode !== 'cover' && coverViewfinderCollapsed) {
        coverViewfinderCollapsed = false;
      }
      spineAutoAngleIdx = 0;
      spineEmptyVerticalCount = 0;
      if (spineConsensus && typeof spineConsensus.clear === 'function') spineConsensus.clear();
      setSpineOptInOverlay(false);
      setCoverOptInOverlay(false);
      if (mode !== 'spine') spineOptInPending = false;
      if (mode !== 'cover') coverOptInPending = false;
      updateScanModeUi();
      if (mode !== 'cover' && cameraPausedReason === 'cover-review') {
        await resumeCamera();
      }
      applyZoomLevel(readSavedZoom(mode), { persist: false });

      if (mode === 'barcode') {
        if (sampleTimer !== null || activeStream) startFrameSamplingLoop();
        return { ok: true, mode: 'barcode' };
      }

      if (mode === 'cover') {
        startFrameSamplingLoop();
        await coverFlow.loadCoverIndexFromDb();
      }

      const isCover = mode === 'cover';
      const modeLabel = isCover ? 'Front-Cover Matcher' : 'Spine OCR';
      const setStatus = isCover ? setCoverStatus : setSpineLiveStatus;
      const setOverlay = isCover ? setCoverOptInOverlay : setSpineOptInOverlay;
      const setPending = function (val) {
        if (isCover) coverOptInPending = val;
        else spineOptInPending = val;
      };

      if (!activeManager || !activeManifest) {
        setPending(true);
        setStatus(modeLabel + ' manifest unavailable offline', true);
        setOverlay(true, modeLabel + ' manifest unavailable offline — enter manually below.', false);
        return { ok: false, unavailable: true };
      }

      const managerMod = getManagerMod();
      const fmt = managerMod ? managerMod.formatBytes : function (b) { return b + ' B'; };
      const status = await activeManager.getPackStatus(activeManifest, { nativeEan13: !!activeCaps.nativeEan13 });
      const packId = isCover ? 'cover-embed' : 'catno-ocr';
      const modePack = (status.packs || []).find(function (p) { return p && p.id === packId; });

      if (!modePack || !modePack.available) {
        setPending(true);
        setStatus(modeLabel + ' pack not published', true);
        setOverlay(true, modeLabel + ' pack is not published in this manifest.', false);
        return { ok: false, unavailable: true };
      }

      if (!modePack.installed || !modePack.dependenciesInstalled) {
        setPending(true);
        setStatus(modeLabel + ' download required');
        setOverlay(
          true,
          'Download & SHA-256 verify offline ' + modeLabel + ' (' + fmt(modePack.effectiveBytes) + ')?',
          true
        );
        return { ok: false, optInRequired: true, bytes: modePack.effectiveBytes };
      }

      setPending(false);
      setOverlay(false);
      setHudStatus('Loading ' + modeLabel + '...');
      setStatus('Loading ' + modeLabel + '...');
      if (isCover) {
        await initCoverInWorkerFromCache();
        if (!workerCoverReady) {
          setCoverStatus('Front-Cover Matcher failed to initialize — open Engine Manager or retry', true);
        }
        return { ok: workerCoverReady, mode: 'cover' };
      }
      await initOcrInWorkerFromCache();
      if (!workerOcrReady) {
        setSpineLiveStatus('Spine OCR failed to initialize — open Engine Manager or retry', true);
      }
      if (sampleTimer !== null || activeStream) startFrameSamplingLoop();
      return { ok: workerOcrReady, mode: 'spine' };
    }

    async function enablePackMode(cfg) {
      if (!activeManager || !activeManifest) return;
      const btn = getEl(cfg.btnId);
      if (btn) btn.disabled = true;
      cfg.setStatus('Downloading & verifying ' + cfg.title + '...');
      cfg.setOverlay(true, 'Downloading & verifying ' + cfg.title + '...', true);
      try {
        const res = await activeManager.downloadPack(cfg.packId, activeManifest);
        if (!res.ok) {
          cfg.setStatus(res.error || cfg.downloadFailMsg, true);
          cfg.setOverlay(true, res.error || cfg.downloadFailMsg, true);
          return;
        }
        cfg.clearPending();
        cfg.setOverlay(false);
        cfg.setStatus('Loading ' + cfg.title + '...');
        await cfg.initFn();
        if (!cfg.isReady()) {
          cfg.setStatus(cfg.initFailMsg, true);
        }
        if (cfg.afterInit) cfg.afterInit();
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function handleEnableSpineOcr() {
      return enablePackMode({
        btnId: 'scannerEnableSpineOcrBtn',
        packId: 'catno-ocr',
        title: 'PP-OCRv4 Spine OCR',
        downloadFailMsg: 'Spine OCR download failed',
        initFailMsg: 'Spine OCR failed to initialize — open Engine Manager or retry',
        setStatus: setSpineLiveStatus,
        setOverlay: setSpineOptInOverlay,
        clearPending: function () { spineOptInPending = false; },
        initFn: initOcrInWorkerFromCache,
        isReady: function () { return workerOcrReady; },
        afterInit: function () {
          if (sampleTimer !== null || activeStream) startFrameSamplingLoop();
        }
      });
    }

    function handleEnableCoverEmbed() {
      return enablePackMode({
        btnId: 'scannerEnableCoverBtn',
        packId: 'cover-embed',
        title: 'MobileCLIP-S0 Cover Matcher',
        downloadFailMsg: 'Front-Cover Matcher download failed',
        initFailMsg: 'Front-Cover Matcher failed to initialize — open Engine Manager or retry',
        setStatus: setCoverStatus,
        setOverlay: setCoverOptInOverlay,
        clearPending: function () { coverOptInPending = false; },
        initFn: initCoverInWorkerFromCache,
        isReady: function () { return workerCoverReady; }
      });
    }

    async function enterViewfinderSafely() {
      showPanel('viewfinder');
      hud.renderBatchTray();
      try {
        await initScannerWorkerFromCache();
        await startCamera();
        if (scanMode === 'spine' || scanMode === 'cover') {
          await switchScanMode(scanMode);
        }
      } catch (err) {
        teardownWorkerAndCamera();
        showPanel('gate');
        const gateErr = getEl('scannerGateError');
        if (gateErr) {
          gateErr.textContent =
            (err && err.message ? err.message : 'Cached scanner asset corrupted') +
            ' — click Download & Enable Scanner to repair.';
          gateErr.classList.remove('hidden');
        }
      }
    }

    function computeViewfinderVisibleBox(videoEl) {
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      let visW = vw;
      let visH = vh;
      const cw = videoEl.clientWidth || 0;
      const ch = videoEl.clientHeight || 0;
      if (cw > 0 && ch > 0) {
        const coverScale = Math.max(cw / vw, ch / vh);
        visW = Math.min(vw, cw / coverScale);
        visH = Math.min(vh, ch / coverScale);
      }
      const digitalZoom = zoomEngine === 'digital' && currentZoom > 1 ? currentZoom : 1;
      if (digitalZoom > 1) {
        visW = visW / digitalZoom;
        visH = visH / digitalZoom;
      }
      return {
        vw: vw,
        vh: vh,
        visX: (vw - visW) / 2,
        visY: (vh - visH) / 2,
        visW: visW,
        visH: visH
      };
    }

    async function processFrameTick() {
      if (!isOpen || activePanel !== 'viewfinder' || !activeWorker || frameInFlight || scanPaused || cameraPausedReason) return;
      if (scanMode === 'cover') return;
      if (scanMode === 'spine' && (spineOptInPending || !workerOcrReady)) return;
      const videoEl = getEl('scannerVideo');
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

      frameInFlight = true;
      let sampleLuma = 128;
      let pixelBuf = null;
      let frameW = 64;
      let frameH = 48;
      const canvasEl = getEl('scannerCanvas');

      try {
        if (canvasEl && typeof canvasEl.getContext === 'function') {
          try {
            const box = computeViewfinderVisibleBox(videoEl);
            const vw = box.vw;
            const vh = box.vh;
            const visX = box.visX;
            const visY = box.visY;
            const visW = box.visW;
            const visH = box.visH;
            let srcW;
            let srcH;
            const angleDeg = scanMode === 'spine' ? getActiveSpineAngle() : 0;
            if (scanMode === 'spine') {
              if (spineOrientation === 'auto') {
                srcW = Math.min(vw, Math.max(64, Math.round(visW * 0.72)));
                srcH = Math.min(vh, Math.max(64, Math.round(visH * 0.68)));
                const autoScale = Math.min(1, 480 / Math.max(srcW, srcH));
                const scaledW = Math.max(96, Math.round(srcW * autoScale));
                const scaledH = Math.max(64, Math.round(srcH * autoScale));
                frameW = angleDeg === 0 ? scaledW : scaledH;
                frameH = angleDeg === 0 ? scaledH : scaledW;
              } else if (spineOrientation === 'vertical') {
                srcW = Math.min(vw, Math.max(48, Math.round(visW * 0.3)));
                srcH = Math.min(vh, Math.round(visH * 0.84));
                frameW = Math.min(640, Math.max(128, srcH));
                frameH = Math.min(224, Math.max(64, Math.round(frameW * (srcW / srcH))));
              } else {
                srcW = Math.min(vw, Math.round(visW * 0.88));
                srcH = Math.min(vh, Math.max(48, Math.round(visH * 0.28)));
                frameW = Math.min(640, Math.max(128, srcW));
                frameH = Math.min(224, Math.max(64, Math.round(frameW * (srcH / srcW))));
              }
            } else {
              srcW = Math.min(vw, Math.max(48, squareReticle ? Math.round(Math.min(visW, visH) * 0.8) : Math.round(visW * 0.85)));
              srcH = Math.min(vh, Math.max(48, squareReticle ? srcW : Math.round(visH * 0.55)));
              frameW = squareReticle ? Math.min(480, Math.max(64, srcW)) : Math.min(640, Math.max(64, srcW));
              frameH = squareReticle ? frameW : Math.min(360, Math.max(48, srcH));
            }
            const srcX = Math.max(0, Math.min(vw - srcW, Math.round(visX + (visW - srcW) / 2)));
            const srcY = Math.max(0, Math.min(vh - srcH, Math.round(visY + (visH - srcH) / 2)));
            if (scanMode === 'spine') {
              lastSpineCropMeta = {
                vw: vw,
                vh: vh,
                visW: Math.round(visW),
                visH: Math.round(visH),
                srcW: srcW,
                srcH: srcH,
                frameW: frameW,
                frameH: frameH,
                angle: angleDeg,
                zoom: currentZoom,
                zoomMode: zoomEngine === 'hardware' ? 'hw' : 'dig'
              };
            }
            canvasEl.width = frameW;
            canvasEl.height = frameH;
            const ctx = canvasEl.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              try {
                if (scanMode === 'spine' && angleDeg !== 0 && typeof ctx.save === 'function' && typeof ctx.rotate === 'function') {
                  ctx.save();
                  ctx.translate(frameW / 2, frameH / 2);
                  ctx.rotate((angleDeg * Math.PI) / 180);
                  ctx.drawImage(videoEl, srcX, srcY, srcW, srcH, -frameH / 2, -frameW / 2, frameH, frameW);
                  ctx.restore();
                } else {
                  ctx.drawImage(videoEl, srcX, srcY, srcW, srcH, 0, 0, frameW, frameH);
                }
              } catch (drawErr) {
                ctx.drawImage(videoEl, 0, 0, frameW, frameH);
              }
              const imgData = ctx.getImageData(0, 0, frameW, frameH);
              const data = imgData && imgData.data;
              if (data && data.length >= 4) {
                let sum = 0;
                let n = 0;
                for (let i = 0; i + 2 < data.length; i += 16) {
                  sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                  n++;
                }
                if (n > 0) sampleLuma = sum / n;
                const needsPixels = scanMode === 'spine' || (workerBarcodeEngine === 'zxing-wasm' && !nativeDetector);
                if (needsPixels && data.length >= frameW * frameH * 4) {
                  pixelBuf = data;
                }
              }
            }
          } catch (e) {
            // Keep default telemetry luma on synthetic contexts without full 2d canvas support
          }
        }

        if (scanMode === 'barcode' && nativeDetector && canvasEl && typeof nativeDetector.detect === 'function') {
          try {
            const detected = await nativeDetector.detect(canvasEl);
            const list = Array.isArray(detected) ? detected : [];
            for (let i = 0; i < list.length; i++) {
              const rawVal = list[i] && list[i].rawValue;
              if (!rawVal) continue;
              const norm = normalizeBarcode(rawVal);
              if (norm.valid) {
                hud.handleDetectedCode(norm.code, 'native-barcode', { fromLiveCamera: true });
              }
            }
          } catch (detErr) {
            // Fall through silently when canvas/video frame isn't readable yet
          }
        }

        if (!isOpen || !activeWorker) {
          frameInFlight = false;
          return;
        }

        const msg = {
          type: 'frame',
          mode: scanMode,
          orientation: spineOrientation,
          width: frameW,
          height: frameH,
          timestamp: Date.now(),
          sampleLuma: sampleLuma
        };
        if (pixelBuf) {
          if (scanMode === 'spine' && spineDebugOpen) {
            lastSpineDebugImg = { width: frameW, height: frameH, data: new Uint8ClampedArray(pixelBuf) };
          }
          msg.pixels = pixelBuf;
          const transfer = typeof ArrayBuffer !== 'undefined' && pixelBuf.buffer instanceof ArrayBuffer
            ? [pixelBuf.buffer]
            : null;
          if (transfer) activeWorker.postMessage(msg, transfer);
          else activeWorker.postMessage(msg);
        } else {
          activeWorker.postMessage(msg);
        }
      } catch (outerErr) {
        frameInFlight = false;
      }
    }

    function startFrameSamplingLoop() {
      if (sampleTimer !== null) {
        clearInterval(sampleTimer);
        sampleTimer = null;
      }
      frameInFlight = false;
      if (scanMode === 'cover') return;
      sampleTimer = setInterval(processFrameTick, scanMode === 'spine' ? 450 : 333);
    }

    async function startCamera() {
      stopCameraOnly();
      setCamError('');

      const nav = currentContext.navigatorImpl || (root && root.navigator) || null;
      const md = nav && nav.mediaDevices;
      if (!md || typeof md.getUserMedia !== 'function') {
        setLightHint('');
        setLivePill(isNavigatorOnline() ? 'idle' : 'offline', isNavigatorOnline() ? 'No Cam' : 'Offline');
        setCamError('Camera API unavailable here — enter barcode or catalog # below.');
        return false;
      }

      try {
        const stream = await md.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          }
        });

        if (!isOpen || activePanel !== 'viewfinder' || cameraPausedReason || coverViewfinderCollapsed) {
          if (stream && typeof stream.getTracks === 'function') {
            stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
          }
          return false;
        }

        activeStream = stream;
        const tracks = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
        activeVideoTrack = tracks[0] || null;

        const videoEl = getEl('scannerVideo');
        if (videoEl) {
          videoEl.srcObject = stream;
          if (typeof videoEl.play === 'function') {
            try { await videoEl.play(); } catch (e) {}
          }
        }

        const torchBtn = getEl('scannerTorchBtn');
        if (activeVideoTrack && typeof activeVideoTrack.getCapabilities === 'function') {
          try {
            const trackCaps = activeVideoTrack.getCapabilities() || {};
            if (torchBtn) torchBtn.classList.toggle('hidden', !trackCaps.torch);
            if (Array.isArray(trackCaps.focusMode) && trackCaps.focusMode.indexOf('continuous') !== -1 && typeof activeVideoTrack.applyConstraints === 'function') {
              Promise.resolve(activeVideoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] })).catch(function () {});
            }
            const zCap = trackCaps.zoom;
            if (zCap && typeof zCap.max === 'number' && zCap.max > (Number(zCap.min) || 1)) {
              zoomEngine = 'hardware';
              zoomMin = Math.max(0.5, Number(zCap.min) || 1);
              zoomMax = Math.min(5, Math.max(zoomMin, Number(zCap.max)));
              zoomStep = zCap.step > 0 && zCap.step <= 0.5 ? zCap.step : 0.1;
            }
          } catch (e) {
            if (torchBtn) torchBtn.classList.add('hidden');
          }
        }

        applyZoomLevel(readSavedZoom(scanMode), { persist: false });
        setLivePill(isNavigatorOnline() ? 'live' : 'offline');
        startFrameSamplingLoop();
        return true;
      } catch (err) {
        setLightHint('');
        setLivePill(isNavigatorOnline() ? 'idle' : 'offline', isNavigatorOnline() ? 'No Cam' : 'Offline');
        const errName = (err && err.name) || '';
        const errMsg = errName === 'NotAllowedError'
          ? 'Camera permission denied. Allow camera access or use manual lookup below.'
          : 'No live camera detected (' + ((err && err.message) || errName || 'unavailable') + ') — use manual lookup below.';
        setCamError(errMsg);
        return false;
      }
    }

    async function toggleTorch() {
      if (!activeVideoTrack || typeof activeVideoTrack.applyConstraints !== 'function') return;
      const next = !torchEnabled;
      try {
        await activeVideoTrack.applyConstraints({ advanced: [{ torch: next }] });
        torchEnabled = next;
        const torchBtn = getEl('scannerTorchBtn');
        if (torchBtn) {
          torchBtn.textContent = torchEnabled ? '⚡ On' : '⚡';
          torchBtn.classList.toggle('btn-active-filter', torchEnabled);
          if (typeof torchBtn.setAttribute === 'function') {
            torchBtn.setAttribute('aria-pressed', torchEnabled ? 'true' : 'false');
          }
        }
      } catch (e) {
        if (typeof currentContext.showToast === 'function') {
          currentContext.showToast('Torch unavailable on this camera');
        }
      }
    }

    async function handleConfirmDownload() {
      const btn = getEl('scannerConfirmDownloadBtn');
      const statusEl = getEl('scannerGateError');
      if (statusEl) {
        statusEl.textContent = '';
        statusEl.classList.add('hidden');
      }
      if (btn) btn.disabled = true;
      try {
        if (!activeManifest) {
          activeManifest = await activeManager.fetchManifest();
        }
        const dlRes = typeof activeManager.downloadRequiredPacks === 'function'
          ? await activeManager.downloadRequiredPacks(activeManifest, { nativeEan13: !!activeCaps.nativeEan13 })
          : await activeManager.downloadAllAvailablePacks(activeManifest);
        if (!dlRes.ok) {
          if (statusEl) {
            statusEl.textContent = dlRes.error || 'Download failed';
            statusEl.classList.remove('hidden');
          }
          return;
        }
        if (typeof currentContext.showToast === 'function') {
          currentContext.showToast('Scanner runtime verified & cached offline');
        }
        await enterViewfinderSafely();
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function ensureModalDom() {
      if (modalCreated || typeof document === 'undefined') return;
      modalCreated = true;

      let backdrop = getEl('scannerModal');
      if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'scannerModal';
        backdrop.className = 'modal-backdrop';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-labelledby', 'scannerModalHeading');
        backdrop.innerHTML = getDomMod().buildScannerModalHtml();
        document.body.appendChild(backdrop);
      }

      const closeBtn = getEl('closeScannerModalBtn');
      const cancelGateBtn = getEl('scannerCancelGateBtn');
      if (closeBtn) closeBtn.addEventListener('click', close);
      if (cancelGateBtn) cancelGateBtn.addEventListener('click', close);

      backdrop.addEventListener('click', function (e) {
        if (e && e.target === backdrop) close();
      });

      const confirmBtn = getEl('scannerConfirmDownloadBtn');
      if (confirmBtn) confirmBtn.addEventListener('click', handleConfirmDownload);

      const openMgrBtn = getEl('scannerOpenManagerBtn');
      const topMgrBtn = getEl('scannerViewManagerBtn');
      function openManagerView() {
        stopCameraOnly();
        showPanel('manager');
        hud.renderBatchTray();
        refreshManagerPanel();
      }
      if (openMgrBtn) openMgrBtn.addEventListener('click', openManagerView);
      if (topMgrBtn) topMgrBtn.addEventListener('click', openManagerView);

      const backToScanBtn = getEl('scannerBackToScanBtn');
      if (backToScanBtn) {
        backToScanBtn.addEventListener('click', async function () {
          const st = activeManager
            ? await activeManager.getPackStatus(activeManifest, { nativeEan13: !!activeCaps.nativeEan13 })
            : { ready: false };
          if (st.ready) {
            await enterViewfinderSafely();
          } else {
            showPanel('gate');
          }
        });
      }

      const startCamBtn = getEl('scannerStartCamBtn');
      if (startCamBtn) startCamBtn.addEventListener('click', startCamera);

      const switchCamBtn = getEl('scannerSwitchCamBtn');
      if (switchCamBtn) {
        switchCamBtn.addEventListener('click', function () {
          facingMode = facingMode === 'environment' ? 'user' : 'environment';
          startCamera();
        });
      }

      const torchBtn = getEl('scannerTorchBtn');
      if (torchBtn) torchBtn.addEventListener('click', toggleTorch);

      const zoomBtn = getEl('scannerZoomBtn');
      if (zoomBtn) zoomBtn.addEventListener('click', cycleZoomPreset);
      const zoomOutBtn = getEl('scannerZoomOutBtn');
      if (zoomOutBtn) zoomOutBtn.addEventListener('click', function () { applyZoomLevel(currentZoom - 0.5); });
      const zoomInBtn = getEl('scannerZoomInBtn');
      if (zoomInBtn) zoomInBtn.addEventListener('click', function () { applyZoomLevel(currentZoom + 0.5); });
      const zoomSlider = getEl('scannerZoomSlider');
      if (zoomSlider) {
        zoomSlider.addEventListener('input', function () { applyZoomLevel(parseFloat(zoomSlider.value)); });
      }
      const vfWrap = getEl('scannerViewfinderWrap');
      if (vfWrap) {
        const pinchDist = function (touches) {
          return Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);
        };
        vfWrap.addEventListener('touchstart', function (ev) {
          const t = ev && ev.touches;
          if (t && t.length === 2) {
            pinchStartDist = pinchDist(t);
            pinchStartZoom = currentZoom;
          }
        });
        vfWrap.addEventListener('touchmove', function (ev) {
          const t = ev && ev.touches;
          if (t && t.length === 2 && pinchStartDist > 10) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            applyZoomLevel(pinchStartZoom * (pinchDist(t) / pinchStartDist), { persist: false });
          }
        });
        const finishPinch = function () {
          if (pinchStartDist > 0) {
            pinchStartDist = 0;
            writeSavedZoom(scanMode, currentZoom);
          }
        };
        vfWrap.addEventListener('touchend', finishPinch);
        vfWrap.addEventListener('touchcancel', finishPinch);
      }

      const batchToggleBtn = getEl('scannerBatchToggleBtn');
      if (batchToggleBtn) {
        batchToggleBtn.addEventListener('click', function () {
          hud.toggleBatchMode();
          updateModeToggleButtons();
          hud.renderBatchTray();
        });
      }

      const soundToggleBtn = getEl('scannerSoundToggleBtn');
      if (soundToggleBtn) {
        soundToggleBtn.addEventListener('click', function () {
          soundEnabled = !soundEnabled;
          updateModeToggleButtons();
        });
      }

      const guideBtn = getEl('scannerGuideToggleBtn');
      if (guideBtn) {
        guideBtn.addEventListener('click', function () {
          squareReticle = !squareReticle;
          updateScanModeUi();
          guideBtn.textContent = squareReticle ? 'Guide: Square Cover' : 'Guide: Barcode / Spine';
        });
      }

      const modeBarcodeBtn = getEl('scannerModeBarcodeBtn');
      const modeSpineBtn = getEl('scannerModeSpineBtn');
      const modeCoverBtn = getEl('scannerModeCoverBtn');
      if (modeBarcodeBtn) modeBarcodeBtn.addEventListener('click', function () { return switchScanMode('barcode'); });
      if (modeSpineBtn) modeSpineBtn.addEventListener('click', function () { return switchScanMode('spine'); });
      if (modeCoverBtn) modeCoverBtn.addEventListener('click', function () { return switchScanMode('cover'); });

      const spineOrientBtn = getEl('scannerSpineOrientBtn');
      if (spineOrientBtn) {
        spineOrientBtn.addEventListener('click', function () {
          spineOrientation = spineOrientation === 'auto'
            ? 'horizontal'
            : spineOrientation === 'horizontal'
              ? 'vertical'
              : 'auto';
          spineAutoAngleIdx = 0;
          spineEmptyVerticalCount = 0;
          spineVerticalFlip = false;
          if (spineConsensus && typeof spineConsensus.clear === 'function') spineConsensus.clear();
          updateScanModeUi();
        });
      }

      const enableSpineBtn = getEl('scannerEnableSpineOcrBtn');
      const cancelSpineBtn = getEl('scannerCancelSpineOcrBtn');
      if (enableSpineBtn) enableSpineBtn.addEventListener('click', handleEnableSpineOcr);
      if (cancelSpineBtn) cancelSpineBtn.addEventListener('click', function () { return switchScanMode('barcode'); });

      const enableCoverBtn = getEl('scannerEnableCoverBtn');
      const cancelCoverBtn = getEl('scannerCancelCoverBtn');
      if (enableCoverBtn) enableCoverBtn.addEventListener('click', handleEnableCoverEmbed);
      if (cancelCoverBtn) cancelCoverBtn.addEventListener('click', function () { return switchScanMode('barcode'); });

      const snapCoverBtn = getEl('scannerSnapCoverBtn');
      if (snapCoverBtn) snapCoverBtn.addEventListener('click', coverFlow.handleSnapCover);
      const syncCoverBtn = getEl('scannerSyncCoverIndexBtn');
      if (syncCoverBtn) syncCoverBtn.addEventListener('click', function () { return coverFlow.syncCoverIndex(); });

      const coverAddPhotoBtn = getEl('scannerCoverAddPhotoBtn');
      if (coverAddPhotoBtn) {
        coverAddPhotoBtn.addEventListener('click', function () {
          if (typeof currentContext.openAddReleaseWithCover === 'function') {
            const photo = coverFlow.getCapturedDataUrl();
            close();
            currentContext.openAddReleaseWithCover(null, '', photo);
          }
        });
      }

      const coverCandList = getEl('scannerCoverCandList');
      if (coverCandList) {
        coverCandList.addEventListener('click', function (e) {
          const rawTarget = e && e.target;
          const btn = rawTarget && typeof rawTarget.closest === 'function'
            ? rawTarget.closest('[data-cover-cand-idx]')
            : rawTarget;
          const idxAttr = btn && typeof btn.getAttribute === 'function' ? btn.getAttribute('data-cover-cand-idx') : null;
          if (idxAttr !== null) {
            coverFlow.selectCoverCandidate(parseInt(idxAttr, 10));
          }
        });
      }

      const shareLensBtn = getEl('scannerShareLensBtn');
      if (shareLensBtn) shareLensBtn.addEventListener('click', coverFlow.handleShareToLens);
      const lensLookupBtn = getEl('scannerLensLookupBtn');
      const lensInput = getEl('scannerLensInput');
      if (lensLookupBtn) lensLookupBtn.addEventListener('click', coverFlow.handleLensPasteLookup);
      if (lensInput) {
        lensInput.addEventListener('input', function () {
          const resBox = getEl('scannerCoverResultsBox');
          if (resBox && resBox.classList && !resBox.classList.contains('hidden')) {
            coverFlow.saveCoverLensDraft();
          }
        });
        lensInput.addEventListener('keydown', function (e) {
          if (e && e.key === 'Enter') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            return coverFlow.handleLensPasteLookup();
          }
        });
      }

      const debugToggleBtn = getEl('scannerDebugToggleBtn');
      if (debugToggleBtn) {
        debugToggleBtn.addEventListener('click', function () {
          spineDebugOpen = !spineDebugOpen;
          if (!spineDebugOpen) lastSpineDebugImg = null;
          updateScanModeUi();
        });
      }

      const batchDefaultsToggleBtn = getEl('scannerBatchDefaultsToggleBtn');
      if (batchDefaultsToggleBtn) {
        batchDefaultsToggleBtn.addEventListener('click', hud.toggleBatchDefaults);
      }

      const clearBatchBtn = getEl('scannerClearBatchBtn');
      if (clearBatchBtn) {
        clearBatchBtn.addEventListener('click', hud.clearBatchQueue);
      }

      const commitBatchBtn = getEl('scannerCommitBatchBtn');
      if (commitBatchBtn) {
        commitBatchBtn.addEventListener('click', hud.commitBatchQueue);
      }

      const batchListEl = getEl('scannerBatchList');
      if (batchListEl) {
        batchListEl.addEventListener('click', hud.handleBatchListClick);
        batchListEl.addEventListener('change', hud.handleBatchListChange);
      }

      const preDlBtn = getEl('scannerPreDownloadAllBtn');
      if (preDlBtn) {
        preDlBtn.addEventListener('click', async function () {
          if (!activeManager) return;
          resetWipeArm();
          const res = await activeManager.downloadAllAvailablePacks(activeManifest);
          if (!res.ok && typeof currentContext.showToast === 'function') {
            currentContext.showToast(res.error || 'Pack download failed');
          } else if (res.ok && typeof currentContext.showToast === 'function') {
            currentContext.showToast('Scanner packs verified & cached');
          }
          await refreshManagerPanel();
        });
      }

      const wipeBtn = getEl('scannerWipeBtn');
      if (wipeBtn) {
        wipeBtn.addEventListener('click', async function () {
          if (!activeManager) return;
          if (!wipeArmed) {
            wipeArmed = true;
            wipeBtn.textContent = 'Confirm Wipe? (Clears cached models)';
            if (wipeBtn.classList) wipeBtn.classList.add('btn-confirm-armed');
            if (typeof clearTimeout === 'function') clearTimeout(wipeArmTimer);
            if (typeof setTimeout === 'function') {
              wipeArmTimer = setTimeout(resetWipeArm, 4500);
            }
            if (typeof currentContext.showToast === 'function') {
              currentContext.showToast('Click "Confirm Wipe?" again to delete cached scanner models');
            }
            return;
          }
          resetWipeArm();
          hud.clearOnlineCache();
          coverFlow.clearIndexEntries();
          coverFlow.resetCoverSnapResults();
          await activeManager.wipeAll({ onBeforeWipe: teardownWorkerAndCamera });
          setHudStatus('Scanner Wiped (0 KB cached)');
          await refreshManagerPanel();
          if (typeof currentContext.showToast === 'function') {
            currentContext.showToast('Wiped Scanner Engine & Cache');
          }
        });
      }

      const packsList = getEl('scannerManagerPacksList');
      if (packsList) {
        packsList.addEventListener('click', async function (e) {
          const rawTarget = e && e.target;
          const t = rawTarget && typeof rawTarget.closest === 'function'
            ? rawTarget.closest('[data-scanner-dl], [data-scanner-del]')
            : rawTarget;
          if (!t || !activeManager || typeof t.getAttribute !== 'function') return;
          resetWipeArm();
          const dlId = t.getAttribute('data-scanner-dl');
          const delId = t.getAttribute('data-scanner-del');
          if (dlId) {
            const res = await activeManager.downloadPack(dlId, activeManifest);
            if (!res.ok && typeof currentContext.showToast === 'function') {
              currentContext.showToast(res.error || 'Pack download failed');
            }
            await refreshManagerPanel();
          } else if (delId) {
            if (delId === 'engine-shell' || delId === 'barcode-wasm' || delId === 'onnx-runtime' || delId === 'catno-ocr' || delId === 'cover-embed') {
              teardownWorkerAndCamera();
            }
            await activeManager.deletePack(delId, activeManifest);
            await refreshManagerPanel();
          }
        });
      }

      const manualBtn = getEl('scannerManualSubmitBtn');
      const manualInput = getEl('scannerManualInput');
      const resumeScanBtn = getEl('scannerResumeScanBtn');
      const resumeCamBtn = getEl('scannerResumeCamBtn');
      const retakeCoverBtn = getEl('scannerRetakeCoverBtn');
      const collapsedBarcodeBtn = getEl('scannerCollapsedToBarcodeBtn');
      const collapsedSpineBtn = getEl('scannerCollapsedToSpineBtn');
      const codePillBtn = getEl('scannerCodePill');
      if (manualBtn) manualBtn.addEventListener('click', hud.runManualLookup);
      if (manualInput) {
        manualInput.addEventListener('focus', function () {
          manualInputFocused = true;
          if (scanMode !== 'cover' && activePanel === 'viewfinder') {
            setScanPaused(true);
          }
        });
        manualInput.addEventListener('blur', function () {
          manualInputFocused = false;
        });
        manualInput.addEventListener('keydown', function (e) {
          if (e && e.key === 'Enter') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            hud.runManualLookup();
          }
        });
      }
      if (resumeScanBtn) resumeScanBtn.addEventListener('click', function () { setScanPaused(false); });
      if (resumeCamBtn) resumeCamBtn.addEventListener('click', resumeCamera);
      if (retakeCoverBtn) {
        retakeCoverBtn.addEventListener('click', function () {
          coverFlow.clearCoverLensDraft();
          coverFlow.resetCoverSnapResults();
          return resumeCamera();
        });
      }
      if (collapsedBarcodeBtn) collapsedBarcodeBtn.addEventListener('click', function () { return switchScanMode('barcode'); });
      if (collapsedSpineBtn) collapsedSpineBtn.addEventListener('click', function () { return switchScanMode('spine'); });
      if (codePillBtn) {
        codePillBtn.addEventListener('click', function () {
          const targetCode = lastPillCode || hud.getLastHudCode();
          if (targetCode) beginCodeEdit(targetCode);
        });
      }

      const manualResult = getEl('scannerManualResult');
      if (manualResult) {
        manualResult.addEventListener('error', hud.handleManualResultError, true);
        manualResult.addEventListener('click', hud.handleManualResultClick);
      }

      if (!lifecycleBound && typeof document !== 'undefined') {
        lifecycleBound = true;
        document.addEventListener('keydown', function (e) {
          if (isOpen && e && e.key === 'Escape') close();
        });
        document.addEventListener('visibilitychange', function () {
          if (isOpen && document.visibilityState === 'hidden') {
            pauseCameraInPlace('background');
          }
        });
        if (root && typeof root.addEventListener === 'function') {
          root.addEventListener('pagehide', function () {
            if (isOpen) close({ preserveCoverDraft: true });
          });
        }
      }
    }

    function getModalFocusMgr() {
      const ns = root && (root.DiskCrate || root.CDHunt);
      return (currentContext && currentContext.modalFocus) ||
        (ns && ns.appRender && ns.appRender.sharedModalFocus) ||
        null;
    }

    async function open(opts) {
      currentContext = Object.assign({}, baseOpts, opts || {});
      ensureModalDom();

      const managerMod = getManagerMod();
      if (!managerMod) {
        throw new Error('scanner-manager.js must load before scanner-ui.js');
      }

      const decMod = getDecodersMod();
      if (decMod) {
        scanCooldown = decMod.createScanCooldown(2000);
        if (typeof decMod.createSpineConsensusBuffer === 'function') {
          spineConsensus = decMod.createSpineConsensusBuffer();
        }
      }
      hud.resetForOpen(decMod, currentContext.appMode === 'collection');

      const incomingLens = String(currentContext.initialLensQuery || '').trim();
      const savedDraft = coverFlow.readCoverLensDraft();
      const manInputEl = getEl('scannerManualInput');
      if (manInputEl) manInputEl.value = '';
      scanMode = 'barcode';
      cameraPausedReason = '';
      coverViewfinderCollapsed = false;
      scanPaused = false;
      manualInputFocused = false;
      lastPillCode = '';
      setPauseOverlayVisible(false);
      spineOrientation = 'auto';
      spineAutoAngleIdx = 0;
      spineEmptyVerticalCount = 0;
      spineVerticalFlip = false;
      spineOptInPending = false;
      spineDebugOpen = false;
      lastSpineCropMeta = null;
      lastSpineDebugImg = null;
      coverOptInPending = false;
      coverFlow.clearIndexEntries();
      setSpineOptInOverlay(false);
      setCoverOptInOverlay(false);
      coverFlow.resetCoverSnapResults();
      setCodePill('');
      setLightHint('');
      setReticleState('idle');
      setLivePill(isNavigatorOnline() ? 'idle' : 'offline', isNavigatorOnline() ? 'Idle' : 'Offline');
      currentZoom = clampZoom(readSavedZoom('barcode'));
      updateZoomUi();
      updateModeToggleButtons();

      activeManager =
        currentContext.manager ||
        managerMod.createScannerManager({
          baseUrl: currentContext.baseUrl,
          locationSearch: currentContext.locationSearch,
          config: currentContext.config,
          locationHref: currentContext.locationHref,
          fetchImpl: currentContext.fetchImpl,
          cachesImpl: currentContext.cachesImpl,
          cryptoImpl: currentContext.cryptoImpl,
          storage: currentContext.storage,
          db: currentContext.db
        });

      const modal = getEl('scannerModal');
      if (modal) modal.classList.add('open');
      isOpen = true;

      const gateErr = getEl('scannerGateError');
      if (gateErr) gateErr.classList.add('hidden');
      const manRes = getEl('scannerManualResult');
      if (manRes) manRes.classList.add('hidden');

      activeCaps = typeof managerMod.detectCapabilities === 'function'
        ? await managerMod.detectCapabilities(currentContext.globalObj || root)
        : { getUserMedia: false, Worker: false, WebAssembly: false, caches: false, nativeEan13: false };

      try {
        activeManifest = await activeManager.fetchManifest();
      } catch (err) {
        activeManifest = null;
      }

      const status = await activeManager.getPackStatus(activeManifest, { nativeEan13: !!activeCaps.nativeEan13 });
      const sizeEl = getEl('scannerGateSizeText');
      if (sizeEl) {
        if (activeManifest) {
          const reqCount = status.packs.filter(function (p) { return p.required; }).length;
          sizeEl.textContent =
            'Required pack download: ' + managerMod.formatBytes(status.requiredBytes) +
            ' (' + reqCount + (reqCount === 1 ? ' pack' : ' packs') + ', SHA-256 verified)';
        } else {
          sizeEl.textContent = 'Manifest unreachable offline — manual code lookup below works 100% offline.';
        }
      }

      if (incomingLens || (savedDraft && savedDraft.dataUrl)) {
        if (savedDraft && savedDraft.dataUrl) {
          coverFlow.setCapturedDataUrl(savedDraft.dataUrl);
        }
        scanMode = 'cover';
        updateModeToggleButtons();
        if (status.ready) {
          showPanel('viewfinder');
          hud.renderBatchTray();
          updateScanModeUi();
          setCoverViewfinderCollapsed(true);
        } else {
          showPanel('gate');
          hud.renderBatchTray();
        }
        const restoredSummary = incomingLens
          ? 'Shared link received — resolving below.'
          : ((savedDraft && savedDraft.summary) || 'Restored captured cover.');
        coverFlow.renderCoverResults(restoredSummary, []);
        const lensInputEl = getEl('scannerLensInput');
        if (lensInputEl) {
          lensInputEl.value = incomingLens || (savedDraft && savedDraft.lensInput) || '';
        }
        coverFlow.saveCoverLensDraft(restoredSummary);
        if (incomingLens) {
          await coverFlow.handleLensPasteLookup();
        }
      } else if (status.ready) {
        await enterViewfinderSafely();
      } else {
        showPanel('gate');
        hud.renderBatchTray();
      }
      const mf = getModalFocusMgr();
      if (mf && modal) {
        mf.openModal(modal, {
          initialFocusEl: getEl('closeScannerModalBtn'),
          triggerEl: currentContext.triggerEl,
          onEscape: close
        });
      }
    }

    function close(closeOpts) {
      resetWipeArm();
      if (!(closeOpts && closeOpts.preserveCoverDraft)) {
        coverFlow.clearCoverLensDraft();
      }
      isOpen = false;
      setReticleState('idle');
      setLightHint('');
      setCodePill('');
      setLivePill('idle', 'Idle');
      teardownWorkerAndCamera();
      const modal = getEl('scannerModal');
      if (modal) modal.classList.remove('open');
      const mf = getModalFocusMgr();
      if (mf && modal) {
        mf.closeModal(modal, { restoreFocus: !(closeOpts && closeOpts.skipFocusRestore) });
      }
    }

    const hudMod = resolveSiblingMod('scannerHud', 'scannerHud', './scanner-hud.js');
    const coverFlowMod = resolveSiblingMod('scannerCoverFlow', 'scannerCoverFlow', './scanner-cover-flow.js');
    if (!hudMod || typeof hudMod.createScannerHud !== 'function' || !coverFlowMod || typeof coverFlowMod.createScannerCoverFlow !== 'function') {
      throw new Error('scanner-hud.js, scanner-cover-flow.js, and scanner-dom.js must load before scanner-ui.js');
    }

    let coverFlow = null;
    const hud = hudMod.createScannerHud({
      getEl: getEl,
      getContext: function () { return currentContext; },
      getDomMod: getDomMod,
      getDecodersMod: getDecodersMod,
      normalizeCode: normalizeCode,
      isNavigatorOnline: isNavigatorOnline,
      triggerScanFeedback: triggerScanFeedback,
      setReticleState: setReticleState,
      setCodePill: setCodePill,
      setScanPaused: setScanPaused,
      beginCodeEdit: beginCodeEdit,
      getScanMode: function () { return scanMode; },
      getActivePanel: function () { return activePanel; },
      isManualInputFocused: function () { return manualInputFocused; },
      clearPillAndFocusState: function () { manualInputFocused = false; lastPillCode = ''; },
      getScanCooldown: function () { return scanCooldown; },
      isCoverCollapsed: function () { return coverViewfinderCollapsed; },
      isCameraPaused: function () { return Boolean(cameraPausedReason); },
      isScanPaused: function () { return scanPaused; },
      resumeCamera: resumeCamera,
      clearCoverLensDraft: function () { coverFlow.clearCoverLensDraft(); },
      resetCoverSnapResults: function () { coverFlow.resetCoverSnapResults(); },
      closeScanner: close
    });

    coverFlow = coverFlowMod.createScannerCoverFlow({
      root: root,
      getEl: getEl,
      getContext: function () { return currentContext; },
      getDomMod: getDomMod,
      getDecodersMod: getDecodersMod,
      normalizeCode: normalizeCode,
      isNavigatorOnline: isNavigatorOnline,
      triggerScanFeedback: triggerScanFeedback,
      setReticleState: setReticleState,
      setCoverStatus: setCoverStatus,
      setLensHint: setLensHint,
      setCoverViewfinderCollapsed: setCoverViewfinderCollapsed,
      computeViewfinderVisibleBox: computeViewfinderVisibleBox,
      getScanMode: function () { return scanMode; },
      isWorkerCoverReady: function () { return workerCoverReady; },
      initCoverInWorkerFromCache: initCoverInWorkerFromCache,
      requestCoverEmbed: requestCoverEmbed,
      hud: hud
    });

    return {
      open: open,
      close: close,
      isOpen: function () { return isOpen; },
      getActiveWorker: function () { return activeWorker; },
      getManager: function () { return activeManager; },
      getBatchQueue: function () { return hud.getBatchQueue(); },
      handleDetectedCode: hud.handleDetectedCode,
      processFrameTick: processFrameTick,
      switchScanMode: switchScanMode,
      syncCoverIndex: coverFlow.syncCoverIndex,
      handleSnapCover: coverFlow.handleSnapCover,
      handleShareToLens: coverFlow.handleShareToLens,
      handleLensPasteLookup: coverFlow.handleLensPasteLookup
    };
  }

  const defaultInstance = createScannerUI();
  const exported = {
    createScannerUI: createScannerUI,
    open: defaultInstance.open,
    close: defaultInstance.close,
    isOpen: defaultInstance.isOpen,
    getActiveWorker: defaultInstance.getActiveWorker,
    getManager: defaultInstance.getManager,
    getBatchQueue: defaultInstance.getBatchQueue,
    handleDetectedCode: defaultInstance.handleDetectedCode,
    processFrameTick: defaultInstance.processFrameTick,
    switchScanMode: defaultInstance.switchScanMode,
    syncCoverIndex: defaultInstance.syncCoverIndex,
    handleSnapCover: defaultInstance.handleSnapCover,
    handleShareToLens: defaultInstance.handleShareToLens,
    handleLensPasteLookup: defaultInstance.handleLensPasteLookup
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerUI = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
