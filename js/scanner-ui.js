/**
 * @fileoverview Lazily loaded Phase 3b Opt-In Camera Scanner UI (`window.DiskCrate.scannerUI`).
 * Handles opt-in download confirmation, Engine Manager (download/delete/wipe),
 * live getUserMedia viewfinder with native BarcodeDetector / zxing-wasm Web Worker decoding,
 * 2-second scan cooldown, online MusicBrainz/iTunes HUD enrichment, rapid Batch Queue tray,
 * strict resource teardown on close/background, and offline manual code lookup.
 */
(function (root) {
  'use strict';

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function createScannerUI(initOpts) {
    const baseOpts = initOpts || {};
    let modalCreated = false;
    let isOpen = false;
    let currentContext = {};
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
    let lastCoverCapturedDataUrl = '';
    let lastCoverCapturedRgba = null;
    let lastCoverMatchResult = null;
    let coverIndexEntries = [];
    let coverSyncInFlight = false;
    const COVER_MODEL_VERSION = 'mobileclip-s0-fp16';
    const COVER_LENS_DRAFT_KEY = 'disk_crate_cover_lens_draft_v1';
    const COVER_LENS_DRAFT_TTL_MS = 30 * 60 * 1000;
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
    let batchMode = false;
    let soundEnabled = false;
    let scanCooldown = null;
    let batchQueue = null;
    let lastHudCode = '';
    let lastHudLookupToken = 0;
    let lastHudLookupState = 'idle';
    let lastResolvedCandidates = [];
    let lastHudMatchSnapshot = null;
    let reticleFlashTimer = null;
    let batchDefaultsOpen = false;
    let cameraPausedReason = '';
    let coverViewfinderCollapsed = false;
    let scanPaused = false;
    let manualInputFocused = false;
    let lastPillCode = '';
    const onlineLookupCache = new Map();

    function getEl(id) {
      return typeof document !== 'undefined' ? document.getElementById(id) : null;
    }

    function getSessionStorageSafe() {
      if (currentContext.sessionStorageImpl) return currentContext.sessionStorageImpl;
      const g = currentContext.globalObj || root;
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
      const lensInput = getEl('scannerLensInput');
      const sumEl = getEl('scannerCoverMatchSummary');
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

    function getManagerMod() {
      return (
        currentContext.scannerManager ||
        (root && root.DiskCrate && root.DiskCrate.scannerManager) ||
        null
      );
    }

    function getDecodersMod() {
      if (currentContext.scannerDecoders) return currentContext.scannerDecoders;
      if (root && root.DiskCrate && root.DiskCrate.scannerDecoders) return root.DiskCrate.scannerDecoders;
      if (typeof require === 'function') {
        try { return require('./scanner-decoders.js'); } catch (e) {}
      }
      return null;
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

    function showPanel(panelName) {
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
      const dbgCanvas = getEl('scannerDebugCanvas');
      if (dbgCanvas && lastSpineDebugImg) {
        dbgCanvas.width = lastSpineDebugImg.width;
        dbgCanvas.height = lastSpineDebugImg.height;
        const dctx = dbgCanvas.getContext('2d');
        if (dctx && typeof dctx.putImageData === 'function') {
          const id = dctx.createImageData(lastSpineDebugImg.width, lastSpineDebugImg.height);
          id.data.set(lastSpineDebugImg.data);
          dctx.putImageData(id, 0, 0);
          dctx.strokeStyle = '#22c55e';
          dctx.lineWidth = 2;
          ocrBoxes.forEach(function (b) {
            dctx.strokeRect(b.box.x, b.box.y, b.box.w, b.box.h);
          });
          dctx.font = 'bold 10px monospace';
          ocrBoxes.forEach(function (b) {
            const rect = b.box;
            const lw = Math.max(30, b.text.length * 6 + 6);
            const ly = rect.y >= 13 ? rect.y - 12 : rect.y + 1;
            dctx.fillStyle = 'rgba(0,0,0,0.78)';
            dctx.fillRect(rect.x, ly, lw, 12);
            dctx.fillStyle = '#4ade80';
            dctx.fillText(b.text, rect.x + 3, ly + 9);
          });
        }
      }
      const pre = getEl('scannerDebugText');
      if (!pre) return;
      const meta = lastSpineCropMeta || { vw: 0, vh: 0, visW: 0, visH: 0, srcW: 0, srcH: 0, frameW: 0, frameH: 0, angle: 0, zoom: currentZoom, zoomMode: 'dig' };
      const lines = [
        'ocr:' + (workerOcrReady ? 'ready' : 'off') + ' orient:' + spineOrientation + ' rot:' + meta.angle + '° zoom:' + meta.zoom + 'x(' + meta.zoomMode + ') luma:' + luma + ' ms:' + dbg.ms,
        'crop vid:' + meta.vw + 'x' + meta.vh + ' vis:' + meta.visW + 'x' + meta.visH + ' src:' + meta.srcW + 'x' + meta.srcH + ' strip:' + meta.frameW + 'x' + meta.frameH + ' det:' + dbg.detW + 'x' + dbg.detH,
        'detMax:' + dbg.detMaxProb + ' rawBoxes:' + dbg.rawBoxCount + ' recBoxes:' + dbg.recBoxCount,
        'OCR: ' + (ocrBoxes.length
          ? ocrBoxes.map(function (b) {
              const r = b.box;
              return '"' + b.text + '"(' + b.score + ')[' + r.x + ',' + r.y + ',' + r.w + 'x' + r.h + ']';
            }).join(' | ')
          : 'none'),
        'Cands: ' + (cands.length
          ? cands.map(function (c) { return c.code + '[' + c.tier + ' ' + c.score + ' ' + c.stitched + ']'; }).join(', ')
          : 'none'),
        'Consensus: ' + (cons && cons.confirmed
          ? 'Confirmed ' + cons.confirmed.code + ' (' + cons.confirmed.reason + ')'
          : cons && cons.tentative
            ? 'Tentative ' + cons.tentative.code + ' (' + cons.tentative.hits + ')'
            : 'waiting')
      ];
      pre.textContent = lines.join('\n');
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
        coverRes.classList.toggle('hidden', scanMode !== 'cover' || !lastCoverCapturedDataUrl);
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
      if (batchBtn) {
        batchBtn.textContent = batchMode ? 'Batch: On' : 'Batch: Off';
        batchBtn.classList.toggle('btn-active-filter', batchMode);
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

    function renderBatchTray() {
      const trayEl = getEl('scannerBatchTray');
      if (!trayEl) return;
      if (!batchQueue) {
        trayEl.classList.add('hidden');
        return;
      }
      const entries = batchQueue.getEntries();
      const summary = batchQueue.getSummary();
      const shouldShow = entries.length > 0 || (batchMode && activePanel === 'viewfinder');
      trayEl.classList.toggle('hidden', !shouldShow);

      const defaultsRow = getEl('scannerBatchDefaultsRow');
      if (defaultsRow && defaultsRow.classList) {
        defaultsRow.classList.toggle('hidden', !batchDefaultsOpen);
      }
      const defaultsBtn = getEl('scannerBatchDefaultsToggleBtn');
      if (defaultsBtn) {
        defaultsBtn.textContent = batchDefaultsOpen ? 'Options ▴' : 'Options ▾';
      }

      const summaryEl = getEl('scannerBatchSummary');
      if (summaryEl) {
        const parts = [summary.total + ' queued'];
        if (summary.ownedWarnings > 0) parts.push(summary.ownedWarnings + ' already owned');
        if (summary.huntMatches > 0) parts.push(summary.huntMatches + ' on hunt');
        if (summary.pendingLookups > 0) parts.push(summary.pendingLookups + ' resolving');
        summaryEl.textContent = parts.join(' · ');
      }

      const commitBtn = getEl('scannerCommitBatchBtn');
      if (commitBtn) {
        commitBtn.disabled = summary.readyToAdd === 0;
        commitBtn.textContent = 'Add All (' + summary.readyToAdd + ')';
      }

      const listEl = getEl('scannerBatchList');
      if (!listEl) return;
      if (entries.length === 0) {
        listEl.innerHTML = '<div class="preset-sub">Point camera at a CD barcode to queue releases for batch save.</div>';
        return;
      }

      listEl.innerHTML = entries.map(function (entry) {
        let badgeHtml = '<span class="scanner-stage-badge">Ready</span>';
        let titleHtml = escHtml(entry.code);
        let subHtml = escHtml(entry.format || entry.codeType || 'SCAN');
        let extraHtml = '';

        if (entry.localStatus === 'owned' && entry.ownedItem) {
          badgeHtml = '<span class="tag-sky tag-owned">Already Owned</span>';
          titleHtml = escHtml(entry.ownedItem.artist + ' — ' + entry.ownedItem.title);
          subHtml = escHtml([entry.ownedItem.catNo, entry.code].filter(Boolean).join(' · '));
          extraHtml =
            '<label class="scanner-batch-dup-label">' +
              '<input type="checkbox" data-batch-dup="' + escHtml(entry.key) + '"' + (entry.includeOwnedDuplicate ? ' checked' : '') + ' /> Include duplicate' +
            '</label>';
        } else if (entry.localStatus === 'hunt' && entry.huntItem) {
          badgeHtml = '<span class="tag-sky">On Hunt List</span>';
          titleHtml = escHtml(entry.huntItem.artist + ' — ' + entry.huntItem.title);
          subHtml = escHtml([entry.huntItem.regCatNo || entry.huntItem.catalog, entry.code].filter(Boolean).join(' · '));
        } else if (entry.lookupStatus === 'loading') {
          badgeHtml = '<span class="scanner-stage-badge scanner-stage-badge--loading"><span class="scanner-spinner-sm" aria-hidden="true"></span>Resolving…</span>';
        } else if (entry.candidates && entry.candidates.length > 0) {
          const cand = entry.candidates[entry.selectedCandidateIndex] || entry.candidates[0];
          const trLen = Array.isArray(cand.tracks) ? cand.tracks.length : 0;
          badgeHtml = '<span class="tag-sky tag-success">' + escHtml(trLen > 0 ? trLen + ' tracks' : 'Resolved') + '</span>';
          titleHtml = escHtml((cand.artist || 'Unknown Artist') + ' — ' + (cand.title || entry.code));
          subHtml = escHtml([cand.catNo, cand.editionLabel, entry.code].filter(Boolean).join(' · '));
        } else {
          badgeHtml = '<span class="scanner-stage-badge planned">Code Only</span>';
        }

        return (
          '<div class="scanner-batch-row" data-batch-key="' + escHtml(entry.key) + '">' +
            '<div class="scanner-batch-info">' +
              '<div class="scanner-pack-title">' + badgeHtml + ' <span>' + titleHtml + '</span></div>' +
              '<div class="preset-sub">' + subHtml + '</div>' +
              extraHtml +
            '</div>' +
            '<button type="button" class="btn" data-batch-remove="' + escHtml(entry.key) + '" aria-label="Remove queued scan">✕</button>' +
          '</div>'
        );
      }).join('');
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
        if (!status.packs || status.packs.length === 0) {
          listEl.innerHTML = '<div class="preset-sub">Unable to load manifest online. Download packs while connected or wipe cache.</div>';
        } else {
          listEl.innerHTML = status.packs.map(function (p) {
            const stateBadge = p.installed
              ? '<span class="tag-sky tag-success">Verified · ' + escHtml(fmt(p.cachedBytes)) + '</span>'
              : p.available
                ? '<span class="scanner-stage-badge">' + escHtml(fmt(p.totalBytes)) + '</span>'
                : '<span class="scanner-stage-badge planned">Stage ' + escHtml(p.stage) + ' Planned</span>';

            const dlBytes = p.effectiveBytes !== undefined ? p.effectiveBytes : p.totalBytes;
            const actionBtn = !p.available
              ? '<button type="button" class="btn" disabled>Coming in ' + escHtml(p.stage) + '</button>'
              : p.installed
                ? '<button type="button" class="btn" data-scanner-del="' + escHtml(p.id) + '">Remove</button>'
                : '<button type="button" class="btn btn-primary" data-scanner-dl="' + escHtml(p.id) + '">Download (' + escHtml(fmt(dlBytes)) + ')</button>';

            return (
              '<div class="scanner-pack-item" data-pack-id="' + escHtml(p.id) + '">' +
                '<div class="scanner-pack-info">' +
                  '<div class="scanner-pack-title">' +
                    '<span>' + escHtml(p.title) + '</span>' +
                    stateBadge +
                  '</div>' +
                  '<div class="scanner-pack-desc">' + escHtml(p.description) + '</div>' +
                '</div>' +
                '<div class="scanner-pack-actions">' + actionBtn + '</div>' +
              '</div>'
            );
          }).join('');
        }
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
            setCoverStatus(coverIndexEntries.length + ' indexed — tap Scan Cover');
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
                handleDetectedCode(cons.confirmed.code, 'spine-ocr', {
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
                  setCodePill(lastHudCode);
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
                  handleDetectedCode(m.code, m.source || 'zxing-wasm', { fromLiveCamera: true });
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
          clearCoverLensDraft();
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
        await loadCoverIndexFromDb();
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
      renderBatchTray();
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
                handleDetectedCode(norm.code, 'native-barcode', { fromLiveCamera: true });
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

    function updateCoverIndexSummaryText() {
      setCoverStatus(coverIndexEntries.length + ' indexed', false);
    }

    async function loadCoverIndexFromDb() {
      const db = currentContext.db;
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
      const g = currentContext.globalObj || root;
      const ImgCtor = g && g.Image;
      const urlApi = (g && g.URL) || URL;
      if (!url || typeof ImgCtor !== 'function' || typeof document === 'undefined') return null;

      let objectUrl = '';
      try {
        let imgSrc = String(url);
        if (imgSrc.indexOf('data:') !== 0) {
          const fetchFn = currentContext.fetchImpl || g.fetch;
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
      const db = currentContext.db;
      const decMod = getDecodersMod();
      if (!db || typeof db.putScannerCoverEntry !== 'function' || !decMod || typeof currentContext.getIndexableCovers !== 'function') {
        setCoverStatus('Cover index database unavailable', true);
        return { ok: false, indexed: 0, total: 0, failed: 0 };
      }
      coverSyncInFlight = true;
      const syncBtn = getEl('scannerSyncCoverIndexBtn');
      if (syncBtn) syncBtn.disabled = true;
      try {
        if (!workerCoverReady) {
          await initCoverInWorkerFromCache();
        }
        if (!workerCoverReady) {
          setCoverStatus('Download Front-Cover Matcher first', true);
          return { ok: false, indexed: 0, total: 0, failed: 0 };
        }

        let snapshot = currentContext.getIndexableCovers();
        if (
          opts.resolveMissing !== false &&
          isNavigatorOnline() &&
          typeof currentContext.resolveCoverForIndex === 'function' &&
          Array.isArray(snapshot.missingReleases) &&
          snapshot.missingReleases.length > 0
        ) {
          for (let m = 0; m < snapshot.missingReleases.length; m++) {
            const miss = snapshot.missingReleases[m];
            setCoverStatus('Resolving covers (' + (m + 1) + '/' + snapshot.missingReleases.length + ')...');
            try {
              await currentContext.resolveCoverForIndex(miss.scope, miss.itemId);
            } catch (e) {}
          }
          snapshot = currentContext.getIndexableCovers();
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

          setCoverStatus('Indexing cover ' + (i + 1) + '/' + covers.length + '...');
          const rgba = await rasterizeCoverUrlToRgba(c.coverUrl);
          if (!rgba || !rgba.data) {
            failed++;
            continue;
          }
          const emb = await requestCoverEmbed(rgba.data, rgba.width, rgba.height, ['full', 'right80', 'top75']);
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
        setCoverStatus(summaryMsg, false);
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
      if (typeof currentContext.captureCoverFrame === 'function') {
        return currentContext.captureCoverFrame(dim);
      }
      const videoEl = getEl('scannerVideo');
      const canvasEl = getEl('scannerCanvas');
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight || !canvasEl || typeof canvasEl.getContext !== 'function') {
        return null;
      }
      const box = computeViewfinderVisibleBox(videoEl);
      const side = Math.min(box.vw, box.vh, Math.max(64, Math.round(Math.min(box.visW, box.visH) * 0.78)));
      const srcX = Math.max(0, Math.min(box.vw - side, Math.round(box.visX + (box.visW - side) / 2)));
      const srcY = Math.max(0, Math.min(box.vh - side, Math.round(box.visY + (box.visH - side) / 2)));
      canvasEl.width = dim;
      canvasEl.height = dim;
      const ctx = canvasEl.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(videoEl, srcX, srcY, side, side, 0, 0, dim, dim);
      const imgData = ctx.getImageData(0, 0, dim, dim);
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

      const listEl = getEl('scannerCoverCandList');
      if (listEl && typeof listEl.querySelectorAll === 'function') {
        const btns = listEl.querySelectorAll('[data-cover-cand-idx]');
        for (let i = 0; i < btns.length; i++) {
          btns[i].classList.toggle('active', i === idx);
        }
      }

      const rawMatch = typeof currentContext.lookupLocalItemById === 'function'
        ? currentContext.lookupLocalItemById(hit.scope, hit.itemId)
        : { status: 'unknown', code: hit.catNo || hit.itemId };
      const localMatch = Object.assign({}, rawMatch, {
        matchedVia: Math.round(hit.score * 100) + '% visual (' + hit.matchedCrop + ')'
      });
      const norm = normalizeCode(hit.catNo || hit.title || hit.itemId, hit.catNo ? { forceCodeType: 'catno' } : undefined);
      lastHudLookupToken++;
      lastHudLookupState = 'resolved';
      renderHudMatchCard(norm, localMatch, false);
    }

    function renderCoverResults(summaryText, matches) {
      const boxEl = getEl('scannerCoverResultsBox');
      if (!boxEl) return;
      boxEl.classList.remove('hidden');

      const imgEl = getEl('scannerCoverSnapImg');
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
      const addPhotoBtn = getEl('scannerCoverAddPhotoBtn');
      if (addPhotoBtn && addPhotoBtn.classList) {
        addPhotoBtn.classList.toggle('hidden', !lastCoverCapturedDataUrl);
      }
      const sumEl = getEl('scannerCoverMatchSummary');
      if (sumEl) sumEl.textContent = summaryText;

      const listEl = getEl('scannerCoverCandList');
      if (listEl) {
        listEl.innerHTML = matches.map(function (m, idx) {
          const badge = m.scope === 'owned'
            ? '<span class="tag-sky tag-owned">Owned</span>'
            : '<span class="tag-sky">Hunt</span>';
          const thumbHtml = m.coverUrl
            ? '<img class="scanner-cover-cand-thumb" src="' + escHtml(m.coverUrl) + '" alt="" />'
            : '<span class="scanner-cover-cand-thumb" aria-hidden="true">💿</span>';
          const sub = [m.catNo, m.variantLabel, Math.round(m.score * 100) + '% (' + m.matchedCrop + ')'].filter(Boolean).join(' · ');
          return (
            '<button type="button" class="scanner-cover-cand-btn' + (idx === 0 ? ' active' : '') + '" data-cover-cand-idx="' + idx + '">' +
              thumbHtml +
              '<div class="scanner-cover-cand-meta">' +
                '<div>' + badge + ' <strong>' + escHtml((m.artist ? m.artist + ' — ' : '') + (m.title || m.itemId)) + '</strong></div>' +
                '<div class="preset-sub">' + escHtml(sub) + '</div>' +
              '</div>' +
            '</button>'
          );
        }).join('');
      }
    }

    async function handleSnapCover() {
      const decMod = getDecodersMod();
      if (!workerCoverReady) {
        await initCoverInWorkerFromCache();
      }
      if (!workerCoverReady || !decMod) {
        setCoverStatus('Front-Cover Matcher not initialized', true);
        return { ok: false };
      }

      const snapBtn = getEl('scannerSnapCoverBtn');
      if (snapBtn) snapBtn.disabled = true;
      setReticleState('loading');
      try {
        const frame = await captureSquareCoverFrame();
        if (!frame || !frame.data) {
          setCoverStatus('Camera frame unavailable', true);
          setReticleState('idle');
          return { ok: false };
        }
        lastCoverCapturedDataUrl = frame.dataUrl || '';
        lastCoverCapturedRgba = frame;

        if (coverIndexEntries.length === 0) {
          lastCoverMatchResult = { topMatches: [], confidence: 'low', needsMultiCrop: false };
          setReticleState('new', 1200);
          renderCoverResults('No cover vectors indexed — tap Sync Index or try Google Lens below.', []);
          setCoverViewfinderCollapsed(true);
          saveCoverLensDraft();
          return { ok: true, matches: [] };
        }

        const pass1 = await requestCoverEmbed(frame.data, frame.width, frame.height, ['full']);
        if (!pass1 || !pass1.vectors.full) {
          setCoverStatus('Cover embedding failed', true);
          setReticleState('idle');
          return { ok: false };
        }

        const queryVecs = { full: pass1.vectors.full };
        let ranked = decMod.rankCoverMatches(queryVecs, coverIndexEntries, { maxResults: 3 });
        let cropsUsed = 1;
        let totalMs = pass1.ms || 0;

        if (ranked.needsMultiCrop) {
          const pass2 = await requestCoverEmbed(frame.data, frame.width, frame.height, ['right80', 'top75']);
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
        setCoverViewfinderCollapsed(true);
        saveCoverLensDraft();

        if (best && (ranked.confidence === 'high' || ranked.confidence === 'medium')) {
          triggerScanFeedback();
          selectCoverCandidate(0);
        } else {
          setReticleState('new', 1200);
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
      const g = currentContext.globalObj || root;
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
        setLensHint('Capture a cover photo first using Scan Cover.');
        return { shared: false };
      }
      if (scanMode === 'cover') {
        const resBox = getEl('scannerCoverResultsBox');
        if (resBox && resBox.classList && resBox.classList.contains('hidden')) {
          renderCoverResults('Ready for Google Lens lookup.', (lastCoverMatchResult && lastCoverMatchResult.topMatches) || []);
        }
        setCoverViewfinderCollapsed(true);
      }
      saveCoverLensDraft();

      const fileObj = dataUrlToJpegBlob(lastCoverCapturedDataUrl);
      const nav = currentContext.navigatorImpl || (root && root.navigator) || null;
      if (fileObj && nav && typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [fileObj] }))) {
        try {
          await nav.share({ files: [fileObj], title: 'CD Cover' });
          setLensHint('Shared to Google Lens — copy any result link or title back into the box below.');
          return { shared: true, method: 'web-share' };
        } catch (err) {
          if (err && err.name === 'AbortError') return { shared: false, cancelled: true };
        }
      }

      const g = currentContext.globalObj || root;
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
      setLensHint('Saved disk-crate-cover.jpg & opened lens.google.com — upload it to Lens, then paste a MusicBrainz, Apple Music, Spotify, Discogs, or title link below.');
      return { shared: true, method: 'desktop-fallback' };
    }

    async function handleLensPasteLookup() {
      const decMod = getDecodersMod();
      const inputEl = getEl('scannerLensInput');
      const raw = inputEl ? String(inputEl.value || '').trim() : '';
      const parsed = decMod.parseExternalReleaseInput(raw);

      if (parsed.kind === 'empty') {
        setLensHint('Paste a link, album title, or catalog # from Google Lens.');
        return { ok: false, kind: 'empty' };
      }
      if (parsed.kind === 'opaque-url') {
        setLensHint(parsed.message);
        return { ok: false, kind: 'opaque-url' };
      }

      setLensHint('');
      if (parsed.kind === 'barcode' || parsed.kind === 'catno') {
        handleDetectedCode(parsed.code, 'lens-paste', { forceCodeType: parsed.kind });
        return { ok: true, kind: parsed.kind, code: parsed.code };
      }

      if (!isNavigatorOnline() || typeof currentContext.lookupExternalRelease !== 'function') {
        setLensHint('External release lookup requires an internet connection.');
        return { ok: false, offline: true };
      }

      lastHudLookupToken++;
      const token = lastHudLookupToken;
      const syntheticCode = String(parsed.mbid || parsed.itunesId || parsed.query || raw);
      lastHudCode = syntheticCode;
      lastHudLookupState = 'loading';
      const norm = {
        code: syntheticCode,
        codeType: 'catno',
        format: 'LENS',
        isJapaneseJan: false,
        checksumValid: true
      };
      renderHudMatchCard(norm, { status: 'unknown', code: syntheticCode }, true);
      const cands = await currentContext.lookupExternalRelease(parsed);
      renderOnlineCandidatesIntoHud(syntheticCode, cands, token);
      if (cands.length === 0) {
        setLensHint('No release match found — try pasting the catalog # or artist + title.');
      }
      return { ok: true, kind: parsed.kind, candidates: cands.length };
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

    function matchCandidateLocally(cand, rawCode) {
      if (!cand || typeof cand !== 'object') {
        return { status: 'unknown', code: String(rawCode || '') };
      }
      if (typeof currentContext.lookupCandidateLocally === 'function') {
        const direct = currentContext.lookupCandidateLocally(cand, rawCode);
        if (direct && (direct.status === 'owned' || direct.status === 'hunt')) {
          return direct;
        }
      }
      if (typeof currentContext.lookupCodeLocally === 'function') {
        const probes = [cand.catNo]
          .concat(Array.isArray(cand.catNos) ? cand.catNos : [])
          .concat([cand.barcode])
          .filter(Boolean);
        for (let i = 0; i < probes.length; i++) {
          const res = currentContext.lookupCodeLocally(probes[i]);
          if (res && (res.status === 'owned' || res.status === 'hunt')) {
            return Object.assign({}, res, { matchedVia: res.matchedVia || probes[i] });
          }
        }
      }
      return { status: 'unknown', code: String(rawCode || '') };
    }

    function resolveThumbInfo(targetMode, itemId, cand, itemRecord, opts) {
      if (opts && opts.skipCoverHydrate) {
        return { url: opts.resolvedCoverUrl ? String(opts.resolvedCoverUrl) : '', isGuessedMbid: false };
      }
      if (targetMode && itemId && typeof currentContext.getLocalCoverUrl === 'function') {
        const localUrl = currentContext.getLocalCoverUrl(targetMode, itemId);
        if (localUrl) return { url: localUrl, isGuessedMbid: false };
      }
      if (cand && cand.coverUrl) {
        return { url: String(cand.coverUrl), isGuessedMbid: false };
      }
      if (cand && cand.mbid) {
        return {
          url: 'https://coverartarchive.org/release/' + encodeURIComponent(String(cand.mbid)) + '/front-500',
          isGuessedMbid: Boolean(targetMode && itemId)
        };
      }
      if (itemRecord && itemRecord.mbid) {
        return {
          url: 'https://coverartarchive.org/release/' + encodeURIComponent(String(itemRecord.mbid)) + '/front-500',
          isGuessedMbid: Boolean(targetMode && itemId)
        };
      }
      return { url: '', isGuessedMbid: false };
    }

    function buildLoadingThumbInnerHtml() {
      return (
        '<span class="scanner-spin-ring"></span>' +
        '<svg class="scanner-spin-disc" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">' +
          '<circle cx="12" cy="12" r="9" />' +
          '<circle cx="12" cy="12" r="2.6" />' +
          '<path d="M12 3a9 9 0 0 1 6.36 2.64" stroke-linecap="round" />' +
        '</svg>'
      );
    }

    function buildThumbHtml(thumbUrl, altText, thumbOpts) {
      const opts = thumbOpts || {};
      if (thumbUrl) {
        const fbAttrs = opts.fallbackMode && opts.fallbackId
          ? ' data-cover-fallback-mode="' + escHtml(opts.fallbackMode) + '" data-cover-fallback-id="' + escHtml(opts.fallbackId) + '"'
          : '';
        return (
          '<div class="scanner-thumb" data-scanner-thumb="1">' +
            '<img src="' + escHtml(thumbUrl) + '" alt="' + escHtml(altText || 'Cover art') + '" loading="lazy"' + fbAttrs + ' />' +
          '</div>'
        );
      }
      if (opts.pendingCover) {
        return '<div class="scanner-thumb scanner-thumb--loading" data-scanner-thumb="1" aria-hidden="true">' + buildLoadingThumbInnerHtml() + '</div>';
      }
      return '<div class="scanner-thumb" data-scanner-thumb="1" aria-hidden="true"><span>💿</span></div>';
    }

    function buildLoadingThumbHtml() {
      return '<div class="scanner-thumb scanner-thumb--loading" aria-hidden="true">' + buildLoadingThumbInnerHtml() + '</div>';
    }

    function resetCoverSnapResults() {
      lastCoverCapturedDataUrl = '';
      lastCoverCapturedRgba = null;
      lastCoverMatchResult = null;
      const box = getEl('scannerCoverResultsBox');
      if (box && box.classList) box.classList.add('hidden');
      const candList = getEl('scannerCoverCandList');
      if (candList) candList.innerHTML = '';
      const lensInput = getEl('scannerLensInput');
      if (lensInput) lensInput.value = '';
      setLensHint('');
    }

    function clearHudResult() {
      lastHudLookupToken++;
      lastHudCode = '';
      lastHudLookupState = 'idle';
      lastResolvedCandidates = [];
      lastHudMatchSnapshot = null;
      lastPillCode = '';
      manualInputFocused = false;
      setCodePill('');
      setReticleState('idle');
      if (scanCooldown && typeof scanCooldown.clear === 'function') {
        scanCooldown.clear();
      }
      const inputEl = getEl('scannerManualInput');
      if (inputEl) inputEl.value = '';
      const resultEl = getEl('scannerManualResult');
      if (resultEl) {
        resultEl.innerHTML = '';
        resultEl.classList.add('hidden');
      }
      clearCoverLensDraft();
      resetCoverSnapResults();
      if (coverViewfinderCollapsed || cameraPausedReason) {
        resumeCamera();
      } else if (scanPaused) {
        setScanPaused(false);
      }
    }

    function buildMatchCardHtml(norm, match, viaLabel, cand, opts) {
      const options = opts || {};
      const clearBtnHtml = '<button type="button" class="btn scanner-clear-btn" data-scanner-clear="1" aria-label="Scan next">Scan Next</button>';
      const editCodeBtnHtml = '<button type="button" class="btn scanner-clear-btn" data-scanner-edit-code="' + escHtml(norm.code) + '" aria-label="Edit code">Edit</button>';
      const topActionsHtml = '<div class="scanner-hero-actions-top">' + editCodeBtnHtml + clearBtnHtml + '</div>';
      const queueBtnHtml = batchQueue
        ? '<button type="button" class="btn" data-scanner-queue="' + escHtml(norm.code) + '">+ Queue</button>'
        : '';
      const viaNote = viaLabel && viaLabel !== norm.code
        ? ' · via ' + escHtml(viaLabel)
        : '';

      if (match.status === 'owned' && match.owned) {
        const ownedThumbInfo = resolveThumbInfo('owned', match.owned.id, cand, match.owned, options);
        const ownedThumb = buildThumbHtml(
          ownedThumbInfo.url,
          match.owned.artist + ' — ' + match.owned.title,
          {
            pendingCover: !ownedThumbInfo.url && Boolean(options.canHydrateCover),
            fallbackMode: ownedThumbInfo.isGuessedMbid ? 'owned' : '',
            fallbackId: ownedThumbInfo.isGuessedMbid ? match.owned.id : ''
          }
        );
        return (
          '<div class="scanner-hero-card scanner-hero-card--owned">' +
            '<div class="scanner-hero-top">' +
              ownedThumb +
              '<div class="scanner-hero-body">' +
                '<div class="scanner-hero-head">' +
                  '<span class="tag-sky tag-owned">Already Owned</span>' +
                '</div>' +
                '<strong>' + escHtml(match.owned.artist + ' — ' + match.owned.title) + '</strong>' +
                '<div class="preset-sub">' + escHtml(match.owned.catNo) + viaNote + '</div>' +
              '</div>' +
              topActionsHtml +
            '</div>' +
            '<div class="scanner-match-actions">' +
              '<button type="button" class="btn btn-primary" data-scanner-jump="owned" data-target-id="' + escHtml(match.owned.id) + '">View in Collection</button>' +
            '</div>' +
          '</div>'
        );
      }

      if (match.status === 'hunt' && match.hunt) {
        const huntThumbInfo = resolveThumbInfo('hunt', match.hunt.id, cand, match.hunt, options);
        const huntThumb = buildThumbHtml(
          huntThumbInfo.url,
          match.hunt.artist + ' — ' + match.hunt.title,
          {
            pendingCover: !huntThumbInfo.url && Boolean(options.canHydrateCover),
            fallbackMode: huntThumbInfo.isGuessedMbid ? 'hunt' : '',
            fallbackId: huntThumbInfo.isGuessedMbid ? match.hunt.id : ''
          }
        );
        const acquireBtn = match.acquired
          ? ''
          : '<button type="button" class="btn" data-scanner-acquire="' + escHtml(match.hunt.id) + '">✓ Mark Acquired</button>';
        const candAttr = options.candIdx !== null && options.candIdx !== undefined
          ? ' data-cand-idx="' + escHtml(options.candIdx) + '"'
          : '';
        const foundAddBtn = '<button type="button" class="btn btn-primary" data-scanner-found-add="' + escHtml(match.hunt.id) + '"' + candAttr + '>Found &amp; Add</button>';
        return (
          '<div class="scanner-hero-card scanner-hero-card--hunt">' +
            '<div class="scanner-hero-top">' +
              huntThumb +
              '<div class="scanner-hero-body">' +
                '<div class="scanner-hero-head">' +
                  '<span class="tag-sky">' + (match.acquired ? 'On Hunt List · Acquired ✓' : 'On Hunt List') + '</span>' +
                '</div>' +
                '<strong>' + escHtml(match.hunt.artist + ' — ' + match.hunt.title) + '</strong>' +
                '<div class="preset-sub">' + escHtml([match.hunt.regCatNo || match.hunt.catalog, match.hunt.price, match.hunt.filing].filter(Boolean).join(' · ')) + viaNote + '</div>' +
              '</div>' +
              topActionsHtml +
            '</div>' +
            '<div class="scanner-match-actions">' +
              acquireBtn +
              foundAddBtn +
              queueBtnHtml +
              '<button type="button" class="btn" data-scanner-jump="hunt" data-target-id="' + escHtml(match.hunt.id) + '">Open ↗</button>' +
            '</div>' +
          '</div>'
        );
      }

      if (options.loadingOnline) {
        return (
          '<div class="scanner-hero-card scanner-hero-card--loading">' +
            '<div class="scanner-hero-top">' +
              buildLoadingThumbHtml() +
              '<div class="scanner-hero-body">' +
                '<div class="scanner-hero-head">' +
                  '<span class="scanner-stage-badge scanner-stage-badge--loading"><span class="scanner-spinner-sm" aria-hidden="true"></span>Looking up…</span>' +
                '</div>' +
                '<strong>Checking <code>' + escHtml(norm.code) + '</code></strong>' +
                '<div class="preset-sub">Searching MusicBrainz &amp; iTunes…</div>' +
              '</div>' +
              topActionsHtml +
            '</div>' +
            '<div class="scanner-match-actions">' +
              queueBtnHtml +
              '<button type="button" class="btn" data-scanner-add="' + escHtml(norm.code) + '">Manual Add</button>' +
            '</div>' +
          '</div>'
        );
      }

      if (cand) {
        const idx = options.candIdx || 0;
        const candThumbInfo = resolveThumbInfo('', '', cand, null, options);
        const candThumb = buildThumbHtml(
          candThumbInfo.url,
          (cand.artist || 'Unknown Artist') + ' — ' + (cand.title || norm.code)
        );
        const trCount = Array.isArray(cand.tracks) ? cand.tracks.length : 0;
        const trackBadge = trCount > 0
          ? '<span class="scanner-stage-badge">' + escHtml(trCount + ' tracks') + '</span>'
          : '';
        const queueCandBtn = batchQueue
          ? '<button type="button" class="btn" data-scanner-queue-cand="' + idx + '">+ Queue</button>'
          : '';
        return (
          '<div class="scanner-hero-card scanner-hero-card--new">' +
            '<div class="scanner-hero-top">' +
              candThumb +
              '<div class="scanner-hero-body">' +
                '<div class="scanner-hero-head">' +
                  '<span class="tag-sky tag-success">New Release</span>' +
                  trackBadge +
                '</div>' +
                '<strong>' + escHtml((cand.artist || 'Unknown Artist') + ' — ' + (cand.title || norm.code)) + '</strong>' +
                '<div class="preset-sub">' + escHtml([cand.catNo, cand.editionLabel, cand.barcode || norm.code].filter(Boolean).join(' · ')) + '</div>' +
              '</div>' +
              topActionsHtml +
            '</div>' +
            '<div class="scanner-match-actions">' +
              '<button type="button" class="btn btn-primary" data-scanner-quick-add="' + idx + '">+ Collection</button>' +
              '<button type="button" class="btn" data-scanner-edit-cand="' + idx + '">Edit &amp; Add</button>' +
              '<button type="button" class="btn" data-scanner-add-hunt="' + idx + '">+ Hunt</button>' +
              queueCandBtn +
            '</div>' +
          '</div>'
        );
      }

      const offlineNote = options.offline
        ? 'Offline — enter metadata manually or save code to Hunt.'
        : 'No local or online match for ' + escHtml(norm.code) + '.';
      return (
        '<div class="scanner-hero-card scanner-hero-card--new">' +
          '<div class="scanner-hero-top">' +
            buildThumbHtml('', norm.code) +
            '<div class="scanner-hero-body">' +
              '<div class="scanner-hero-head">' +
                '<span class="scanner-stage-badge planned">' + (options.offline ? 'Offline' : 'Not Found') + '</span>' +
              '</div>' +
              '<strong>Code <code>' + escHtml(norm.code) + '</code></strong>' +
              '<div class="preset-sub">' + offlineNote + '</div>' +
            '</div>' +
            topActionsHtml +
          '</div>' +
          '<div class="scanner-match-actions">' +
            queueBtnHtml +
            '<button type="button" class="btn" data-scanner-add-hunt-code="' + escHtml(norm.code) + '">+ Hunt</button>' +
            '<button type="button" class="btn btn-primary" data-scanner-add="' + escHtml(norm.code) + '">+ Collection</button>' +
          '</div>' +
        '</div>'
      );
    }

    function hydrateMatchedCoverAsync(targetMode, itemId, token, codeSnapshot) {
      if (!targetMode || !itemId || typeof currentContext.resolveLocalCover !== 'function' || !isNavigatorOnline()) return;
      function applyResolvedCover(resolvedUrl) {
        if (token !== lastHudLookupToken || lastHudCode !== codeSnapshot) return;
        const primaryEl = getEl('scannerHudPrimaryCard');
        const resultEl = getEl('scannerManualResult');
        const thumbEl =
          (primaryEl && typeof primaryEl.querySelector === 'function' ? primaryEl.querySelector('[data-scanner-thumb]') : null) ||
          (resultEl && typeof resultEl.querySelector === 'function' ? resultEl.querySelector('[data-scanner-thumb]') : null);
        if (thumbEl) {
          thumbEl.className = 'scanner-thumb';
          thumbEl.innerHTML = resolvedUrl
            ? '<img src="' + escHtml(resolvedUrl) + '" alt="Cover art" loading="lazy" />'
            : '<span>💿</span>';
          return;
        }
        if (lastHudMatchSnapshot && primaryEl) {
          const snap = lastHudMatchSnapshot;
          const updatedHtml = buildMatchCardHtml(snap.norm, snap.match, snap.viaLabel, snap.cand, {
            candIdx: snap.candIdx,
            skipCoverHydrate: true,
            resolvedCoverUrl: resolvedUrl || ''
          });
          primaryEl.innerHTML = updatedHtml;
        }
      }
      Promise.resolve()
        .then(function () { return currentContext.resolveLocalCover(targetMode, itemId); })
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

      const norm = normalizeCode(code);
      const primaryEl = getEl('scannerHudPrimaryCard');
      const canHydrateCover = typeof currentContext.resolveLocalCover === 'function' && isNavigatorOnline();
      if (firstLocalIdx >= 0) {
        const hit = candMatches[firstLocalIdx];
        const viaLabel = hit.localCheck.matchedVia || hit.cand.catNo || '';
        const mode = hit.localCheck.status;
        const rec = hit.localCheck.owned || hit.localCheck.hunt;
        setReticleState(mode, 1200);
        lastHudMatchSnapshot = { norm: norm, match: hit.localCheck, viaLabel: viaLabel, cand: hit.cand, candIdx: firstLocalIdx };
        if (primaryEl) {
          primaryEl.innerHTML = buildMatchCardHtml(
            norm,
            hit.localCheck,
            viaLabel,
            hit.cand,
            { candIdx: firstLocalIdx, canHydrateCover: canHydrateCover }
          );
        }
        if (rec && rec.id && canHydrateCover && !resolveThumbInfo(mode, rec.id, hit.cand, rec).url) {
          hydrateMatchedCoverAsync(mode, rec.id, token, code);
        }
      } else if (candMatches.length > 0) {
        setReticleState('new', 1200);
        lastHudMatchSnapshot = { norm: norm, match: { status: 'unknown', code: norm.code }, viaLabel: '', cand: candMatches[0].cand, candIdx: 0 };
        if (primaryEl) {
          primaryEl.innerHTML = buildMatchCardHtml(
            norm,
            { status: 'unknown', code: norm.code },
            '',
            candMatches[0].cand,
            { candIdx: 0 }
          );
        }
      } else {
        setReticleState('new', 1200);
        lastHudMatchSnapshot = { norm: norm, match: { status: 'unknown', code: norm.code }, viaLabel: '', cand: null, candIdx: null };
        if (primaryEl) {
          primaryEl.innerHTML = buildMatchCardHtml(norm, { status: 'unknown', code: norm.code }, '', null, {});
        }
      }

      const drawer = getEl('scannerDetailsDrawer');
      const summaryEl = getEl('scannerDetailsSummary');
      if (drawer && drawer.classList) {
        drawer.classList.toggle('hidden', candMatches.length === 0);
      }
      if (summaryEl) {
        summaryEl.textContent = 'MusicBrainz details & editions (' + candMatches.length + ')';
      }

      const onlineBox = getEl('scannerHudOnlineStatus');
      if (!onlineBox) return;

      if (lastResolvedCandidates.length === 0) {
        onlineBox.innerHTML = '<div class="preset-sub">No MusicBrainz / iTunes match found — add or queue code manually.</div>';
        return;
      }

      onlineBox.innerHTML = candMatches.map(function (entry, idx) {
        const c = entry.cand;
        const localCheck = entry.localCheck;
        let statusBadge = '';
        let extraBtns = '';

        if (localCheck && localCheck.status === 'owned' && localCheck.owned) {
          statusBadge = '<span class="tag-sky tag-owned">Already Owned (' + escHtml(localCheck.owned.catNo) + ')</span> ';
        } else if (localCheck && localCheck.status === 'hunt' && localCheck.hunt) {
          statusBadge = '<span class="tag-sky">On Hunt List (' + escHtml(localCheck.hunt.regCatNo || localCheck.hunt.id) + ')</span> ';
          if (!localCheck.acquired) {
            extraBtns += '<button type="button" class="btn" data-scanner-acquire="' + escHtml(localCheck.hunt.id) + '">✓ Mark Acquired</button>';
          }
          extraBtns += '<button type="button" class="btn btn-primary" data-scanner-found-add="' + escHtml(localCheck.hunt.id) + '" data-cand-idx="' + idx + '">Found &amp; Add</button>';
          extraBtns += '<button type="button" class="btn" data-scanner-jump="hunt" data-target-id="' + escHtml(localCheck.hunt.id) + '">Open ↗</button>';
        } else {
          extraBtns += '<button type="button" class="btn" data-scanner-quick-add="' + idx + '">+ Collection</button>';
          extraBtns += '<button type="button" class="btn" data-scanner-add-hunt="' + idx + '">+ Hunt</button>';
        }

        const trList = Array.isArray(c.tracks) ? c.tracks : [];
        const preview = trList.length > 0
          ? '<div class="scanner-hud-tracks">' +
              escHtml(trList.length + ' tracks: ' + trList.slice(0, 3).map(function (t) { return t.title; }).join(' / ') + (trList.length > 3 ? ' …' : '')) +
            '</div>'
          : '';
        const queueBtn = batchQueue
          ? '<button type="button" class="btn" data-scanner-queue-cand="' + idx + '">+ Queue</button>'
          : '';

        return (
          '<div class="scanner-match-card scanner-cand-card">' +
            '<div class="scanner-match-info">' +
              '<div>' + statusBadge + '<strong>' + escHtml((c.artist || 'Unknown Artist') + ' — ' + (c.title || code)) + '</strong></div>' +
              '<div class="preset-sub">' + escHtml([c.catNo, c.editionLabel, c.barcode].filter(Boolean).join(' · ') || 'No catalog #') + '</div>' +
              preview +
            '</div>' +
            '<div class="scanner-match-actions">' +
              extraBtns +
              queueBtn +
              '<button type="button" class="btn btn-primary" data-scanner-edit-cand="' + idx + '">Edit &amp; Add</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }

    function renderHudMatchCard(norm, match, loadingOnline) {
      const resultEl = getEl('scannerManualResult');
      if (!resultEl) return;

      lastHudCode = norm.code;
      lastResolvedCandidates = [];
      setCodePill(norm.code);
      resultEl.classList.remove('hidden');

      if (match.status === 'owned' || match.status === 'hunt') {
        setReticleState(match.status, 1200);
      } else {
        setReticleState(loadingOnline ? 'loading' : 'new', loadingOnline ? 0 : 1200);
      }

      const canHydrateCover = typeof currentContext.resolveLocalCover === 'function' && isNavigatorOnline();
      lastHudMatchSnapshot = { norm: norm, match: match, viaLabel: match.matchedVia || '', cand: null, candIdx: null };
      const primaryHtml = buildMatchCardHtml(norm, match, match.matchedVia, null, {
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
      const primaryEl = getEl('scannerHudPrimaryCard');
      if (primaryEl && !(typeof resultEl.contains === 'function' && resultEl.contains(primaryEl))) {
        primaryEl.innerHTML = primaryHtml;
      }
      if ((match.status === 'owned' && match.owned) || (match.status === 'hunt' && match.hunt)) {
        const matchedRec = match.owned || match.hunt;
        if (matchedRec && matchedRec.id && canHydrateCover && !resolveThumbInfo(match.status, matchedRec.id, null, matchedRec).url) {
          hydrateMatchedCoverAsync(match.status, matchedRec.id, lastHudLookupToken, norm.code);
        }
      }
    }

    function refreshCurrentHud() {
      if (!lastHudCode) return;
      const code = lastHudCode;
      const norm = normalizeCode(code);
      const match = typeof currentContext.lookupCodeLocally === 'function'
        ? currentContext.lookupCodeLocally(norm.code)
        : { status: 'unknown', code: norm.code };
      if (lastResolvedCandidates.length > 0) {
        renderOnlineCandidatesIntoHud(code, lastResolvedCandidates, lastHudLookupToken);
        if (match.status === 'owned' || match.status === 'hunt') {
          const primaryEl = getEl('scannerHudPrimaryCard');
          const firstCand = lastResolvedCandidates[0];
          const rec = match.owned || match.hunt;
          const canHydrateCover = typeof currentContext.resolveLocalCover === 'function' && isNavigatorOnline();
          lastHudMatchSnapshot = { norm: norm, match: match, viaLabel: match.matchedVia || '', cand: firstCand, candIdx: 0 };
          if (primaryEl) {
            setReticleState(match.status, 1200);
            primaryEl.innerHTML = buildMatchCardHtml(norm, match, match.matchedVia, firstCand, {
              candIdx: 0,
              canHydrateCover: canHydrateCover
            });
          }
          if (rec && rec.id && canHydrateCover && !resolveThumbInfo(match.status, rec.id, firstCand, rec).url) {
            hydrateMatchedCoverAsync(match.status, rec.id, lastHudLookupToken, code);
          }
        }
        return;
      }
      renderHudMatchCard(norm, match, false);
    }

    function enrichUnknownScan(norm, token, queuedEntryKey) {
      const onlineBox = getEl('scannerHudOnlineStatus');
      if (onlineLookupCache.has(norm.code)) {
        const cachedList = onlineLookupCache.get(norm.code);
        if (queuedEntryKey && batchQueue) {
          batchQueue.setLookupState(queuedEntryKey, 'resolved', cachedList, currentContext.lookupCodeLocally, currentContext.lookupCandidateLocally);
          renderBatchTray();
        }
        renderOnlineCandidatesIntoHud(norm.code, cachedList, token);
        return Promise.resolve(cachedList);
      }

      if (typeof currentContext.lookupReleaseOnline !== 'function' || !isNavigatorOnline()) {
        lastHudLookupState = 'resolved';
        const isOffline = !isNavigatorOnline();
        const primaryEl = getEl('scannerHudPrimaryCard');
        if (primaryEl) {
          primaryEl.innerHTML = buildMatchCardHtml(norm, { status: 'unknown', code: norm.code }, '', null, { offline: isOffline });
        }
        setReticleState('new', 1200);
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
      return Promise.resolve(currentContext.lookupReleaseOnline(norm.code, lookupArg))
        .then(function (candidates) {
          const list = Array.isArray(candidates) ? candidates : [];
          if (list.length > 0) {
            onlineLookupCache.set(norm.code, list);
          }
          if (queuedEntryKey && batchQueue) {
            batchQueue.setLookupState(queuedEntryKey, 'resolved', list, currentContext.lookupCodeLocally, currentContext.lookupCandidateLocally);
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
            const primaryEl = getEl('scannerHudPrimaryCard');
            if (primaryEl) {
              primaryEl.innerHTML = buildMatchCardHtml(norm, { status: 'unknown', code: norm.code }, '', null, {});
            }
            setReticleState('new', 1200);
            const box = getEl('scannerHudOnlineStatus');
            if (box) box.innerHTML = '<div class="preset-sub">Online lookup unavailable — add or queue manually.</div>';
          }
          return [];
        });
    }

    function handleDetectedCode(rawCode, source, opts) {
      const options = opts || {};
      const norm = normalizeCode(rawCode, options.forceCodeType ? { forceCodeType: options.forceCodeType } : undefined);
      if (!norm.code) return false;

      if (options.fromLiveCamera) {
        if (norm.code === lastHudCode && (lastHudLookupState === 'loading' || lastHudLookupState === 'resolved')) {
          if (scanCooldown) scanCooldown.shouldAccept(norm.code);
          return false;
        }
        if (scanCooldown && !scanCooldown.shouldAccept(norm.code)) {
          return false;
        }
        triggerScanFeedback();
        const inputEl = getEl('scannerManualInput');
        const isEditing = manualInputFocused || (typeof document !== 'undefined' && document.activeElement === inputEl);
        if (inputEl && !isEditing) inputEl.value = norm.code;
      }

      const match = typeof currentContext.lookupCodeLocally === 'function'
        ? currentContext.lookupCodeLocally(norm.code)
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

    function runManualLookup() {
      const inputEl = getEl('scannerManualInput');
      const resultEl = getEl('scannerManualResult');
      if (!inputEl || !resultEl) return;
      const code = inputEl.value.trim();
      if (!code) {
        clearHudResult();
        return;
      }
      if (scanMode !== 'cover') {
        setScanPaused(true);
      }
      handleDetectedCode(code, 'manual', { fromLiveCamera: false });
    }

    async function commitBatchQueue() {
      if (!batchQueue || typeof currentContext.commitScannedBatch !== 'function') return;
      const shopEl = getEl('scannerBatchShop');
      const dateEl = getEl('scannerBatchDate');
      const catEl = getEl('scannerBatchCategory');
      const built = batchQueue.buildOwnedDrafts({
        purchaseShop: shopEl ? shopEl.value.trim() : '',
        purchaseDate: dateEl ? dateEl.value.trim() : '',
        category: catEl ? catEl.value.trim() : ''
      });
      if (!built || built.drafts.length === 0) return;

      const btn = getEl('scannerCommitBatchBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await currentContext.commitScannedBatch(built.drafts);
        if (res && res.ok) {
          batchQueue.removeMany(built.committedKeys);
          renderBatchTray();
        }
      } finally {
        if (btn) btn.disabled = batchQueue.getSummary().readyToAdd === 0;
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
        backdrop.setAttribute('aria-label', 'Camera Scanner');
        backdrop.innerHTML =
          '<div class="scanner-dialog">' +
            '<div class="scanner-header">' +
              '<div class="scanner-title-group">' +
                '<h2 class="scanner-title">Disk Crate</h2>' +
                '<span id="scannerLivePill" class="scanner-live-pill idle">Idle</span>' +
              '</div>' +
              '<div class="scanner-btn-group">' +
                '<button id="scannerBatchToggleBtn" type="button" class="btn">Batch: Off</button>' +
                '<button id="scannerViewManagerBtn" type="button" class="btn">⚙ Engine</button>' +
                '<button id="closeScannerModalBtn" type="button" class="btn" aria-label="Close scanner">✕</button>' +
              '</div>' +
            '</div>' +

            '<!-- Opt-In Download Confirmation Gate -->' +
            '<section id="scannerGatePanel" class="scanner-panel">' +
              '<div class="scanner-gate-card">' +
                '<strong class="scanner-gate-heading">Download Opt-In WASM Scanner Runtime?</strong>' +
                '<p class="scanner-gate-desc">' +
                  'Disk Crate loads 0 bytes of scanner runtime on startup. Confirm below to download and SHA-256 verify the local runtime pack into isolated Cache Storage so scanning works offline.' +
                '</p>' +
                '<div class="scanner-gate-meta">' +
                  '<span id="scannerGateSizeText">Estimated download: checking manifest...</span>' +
                  '<span>· Zero effect on Hunt or Owned databases · 1-click Wipe anytime</span>' +
                '</div>' +
                '<div id="scannerGateError" class="scanner-error-banner hidden"></div>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerConfirmDownloadBtn" type="button" class="btn btn-primary">Download &amp; Enable Scanner</button>' +
                  '<button id="scannerOpenManagerBtn" type="button" class="btn">Manage Packs</button>' +
                  '<button id="scannerCancelGateBtn" type="button" class="btn">Cancel</button>' +
                '</div>' +
              '</div>' +
            '</section>' +

            '<!-- Continuous Live Viewfinder -->' +
            '<section id="scannerViewfinderPanel" class="scanner-panel hidden">' +
              '<div id="scannerCoverCollapsedBar" class="scanner-cover-collapsed-bar hidden">' +
                '<span class="scanner-cover-collapsed-label">Cover captured · camera paused</span>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerRetakeCoverBtn" type="button" class="btn btn-primary">Retake Cover</button>' +
                  '<button id="scannerCollapsedToBarcodeBtn" type="button" class="btn">Barcode</button>' +
                  '<button id="scannerCollapsedToSpineBtn" type="button" class="btn">Spine</button>' +
                '</div>' +
              '</div>' +
              '<div id="scannerViewfinderWrap" class="scanner-viewfinder-wrap">' +
                '<video id="scannerVideo" autoplay playsinline muted></video>' +
                '<div class="scanner-mode-switch" role="tablist" aria-label="Scan mode">' +
                  '<button id="scannerModeBarcodeBtn" type="button" class="scanner-mode-tab active">Barcode</button>' +
                  '<button id="scannerModeSpineBtn" type="button" class="scanner-mode-tab">Spine</button>' +
                  '<button id="scannerModeCoverBtn" type="button" class="scanner-mode-tab">Cover</button>' +
                '</div>' +
                '<div id="scannerReticle" class="scanner-reticle">' +
                  '<span id="scannerReticleLabel" class="scanner-reticle-label">Align Barcode</span>' +
                '</div>' +
                '<div id="scannerLightHint" class="scanner-vf-pill scanner-vf-pill--top-left hidden"></div>' +
                '<div class="scanner-vf-controls">' +
                  '<button id="scannerZoomBtn" type="button" class="scanner-vf-btn" title="Cycle Zoom (1× / 2× / 3×)" aria-label="Cycle camera zoom">1×</button>' +
                  '<button id="scannerSpineOrientBtn" type="button" class="scanner-vf-btn hidden" title="Auto-rotate text (0° / ±90°)" aria-label="Auto-rotate text (0° / ±90°)">⟳</button>' +
                  '<button id="scannerTorchBtn" type="button" class="scanner-vf-btn hidden" title="Toggle Flashlight" aria-label="Toggle flashlight">⚡</button>' +
                  '<button id="scannerSwitchCamBtn" type="button" class="scanner-vf-btn" title="Switch Camera" aria-label="Switch camera">🔄</button>' +
                  '<button id="scannerSoundToggleBtn" type="button" class="scanner-vf-btn" title="Sound Off" aria-label="Sound Off">🔇</button>' +
                '</div>' +
                '<button id="scannerCodePill" type="button" class="scanner-vf-pill scanner-vf-pill--code hidden" title="Tap to edit detected code"></button>' +
                '<div id="scannerSpineOptInOverlay" class="scanner-spine-optin hidden">' +
                  '<div id="scannerSpineOptInText">Download offline Spine OCR pack?</div>' +
                  '<div class="scanner-btn-group">' +
                    '<button id="scannerEnableSpineOcrBtn" type="button" class="btn btn-primary">Download Spine OCR</button>' +
                    '<button id="scannerCancelSpineOcrBtn" type="button" class="btn">Back to Barcode</button>' +
                  '</div>' +
                '</div>' +
                '<div id="scannerCoverOptInOverlay" class="scanner-spine-optin hidden">' +
                  '<div id="scannerCoverOptInText">Download offline Front-Cover Matcher pack?</div>' +
                  '<div class="scanner-btn-group">' +
                    '<button id="scannerEnableCoverBtn" type="button" class="btn btn-primary">Download Cover Matcher</button>' +
                    '<button id="scannerCancelCoverBtn" type="button" class="btn">Back to Barcode</button>' +
                  '</div>' +
                '</div>' +
                '<div id="scannerPauseOverlay" class="scanner-spine-optin hidden">' +
                  '<div id="scannerPauseText">Camera paused while away</div>' +
                  '<div class="scanner-btn-group">' +
                    '<button id="scannerResumeCamBtn" type="button" class="btn btn-primary">Resume Camera</button>' +
                  '</div>' +
                '</div>' +
                '<canvas id="scannerCanvas" class="scanner-canvas-hidden"></canvas>' +
              '</div>' +
              '<div id="scannerZoomBar" class="scanner-zoom-bar">' +
                '<button id="scannerZoomOutBtn" type="button" class="btn scanner-zoom-step-btn" aria-label="Zoom out">−</button>' +
                '<input id="scannerZoomSlider" class="scanner-zoom-slider" type="range" min="1" max="3" step="0.1" value="1" aria-label="Camera zoom" />' +
                '<button id="scannerZoomInBtn" type="button" class="btn scanner-zoom-step-btn" aria-label="Zoom in">+</button>' +
                '<span id="scannerZoomValue" class="scanner-zoom-val">1×</span>' +
              '</div>' +
              '<div id="scannerSpineLiveBar" class="scanner-spine-live-bar hidden">' +
                '<span id="scannerSpineLiveText" class="scanner-spine-live-text">Spine OCR ready</span>' +
                '<button id="scannerDebugToggleBtn" type="button" class="btn scanner-debug-toggle-btn" aria-expanded="false">Debug ▾</button>' +
              '</div>' +
              '<div id="scannerCoverActionBar" class="scanner-cover-bar hidden">' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerSnapCoverBtn" type="button" class="btn btn-primary">Scan Cover</button>' +
                  '<button id="scannerSyncCoverIndexBtn" type="button" class="btn">Sync Index</button>' +
                '</div>' +
                '<span id="scannerCoverIndexSummary" class="scanner-spine-live-text">0 indexed</span>' +
              '</div>' +
              '<div id="scannerCamErrorRow" class="scanner-cam-error-row hidden">' +
                '<div id="scannerCamError" class="scanner-error-banner hidden"></div>' +
                '<button id="scannerStartCamBtn" type="button" class="btn">Retry Cam</button>' +
              '</div>' +
            '</section>' +

            '<!-- Front-Cover Visual Match Results & Google Lens Fallback -->' +
            '<div id="scannerCoverResultsBox" class="scanner-cover-results hidden">' +
              '<div class="scanner-cover-snap-row">' +
                '<img id="scannerCoverSnapImg" class="scanner-cover-snap-img" src="" alt="Captured cover" />' +
                '<div class="scanner-cover-summary-wrap">' +
                  '<div id="scannerCoverMatchSummary" class="scanner-cover-summary"></div>' +
                  '<div class="scanner-btn-group scanner-cover-actions">' +
                    '<button id="scannerCoverAddPhotoBtn" type="button" class="btn">+ Add with This Photo</button>' +
                  '</div>' +
                '</div>' +
              '</div>' +
              '<div id="scannerCoverCandList" class="scanner-cover-cand-list"></div>' +
              '<div class="scanner-lens-box">' +
                '<div class="scanner-lens-row">' +
                  '<button id="scannerShareLensBtn" type="button" class="btn">Share to Google Lens</button>' +
                  '<input id="scannerLensInput" class="drawer-input" type="text" placeholder="Paste Google Lens link, title, or catalog #" aria-label="Paste Google Lens link, title, or catalog number" />' +
                  '<button id="scannerLensLookupBtn" type="button" class="btn btn-primary">Resolve</button>' +
                '</div>' +
                '<div id="scannerLensHint" class="scanner-lens-hint hidden"></div>' +
              '</div>' +
            '</div>' +

            '<!-- Editable Code / Manual Lookup Bar -->' +
            '<div class="scanner-manual-box">' +
              '<div class="scanner-manual-row">' +
                '<input id="scannerManualInput" class="drawer-input" type="text" placeholder="Barcode or catalog # (e.g. KSCL-737)" aria-label="Manual barcode or catalog number" />' +
                '<button id="scannerManualSubmitBtn" type="button" class="btn">Lookup</button>' +
                '<button id="scannerResumeScanBtn" type="button" class="btn btn-primary hidden">Resume</button>' +
              '</div>' +
            '</div>' +

            '<!-- Immediate Shop-First Result Spotlight -->' +
            '<div id="scannerManualResult" class="scanner-result-spotlight hidden"></div>' +

            '<!-- Spine OCR Diagnostics (placed below Spotlight card so matches stay visible) -->' +
            '<div id="scannerDebugPanel" class="scanner-debug-panel hidden">' +
              '<canvas id="scannerDebugCanvas" class="scanner-debug-canvas"></canvas>' +
              '<pre id="scannerDebugText" class="scanner-debug-pre">Waiting for Spine OCR frames...</pre>' +
            '</div>' +

            '<!-- Engine Manager -->' +
            '<section id="scannerManagerPanel" class="scanner-panel hidden">' +
              '<div id="scannerCapsText" class="preset-sub"></div>' +
              '<div id="scannerCacheFootprint" class="count-mono scanner-cache-footprint">Offline Scanner Cache: 0 B</div>' +
              '<div class="scanner-diag-box">' +
                '<div class="scanner-hud-bar">' +
                  '<span id="scannerHudStatus" class="scanner-hud-status">Initializing WASM Worker...</span>' +
                  '<span id="scannerFrameCounter" class="count-mono">0 frames</span>' +
                '</div>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerGuideToggleBtn" type="button" class="btn">Guide: Barcode / Spine</button>' +
                '</div>' +
              '</div>' +
              '<div id="scannerManagerPacksList" class="scanner-pack-list"></div>' +
              '<div class="scanner-controls-row">' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerPreDownloadAllBtn" type="button" class="btn btn-primary">Pre-Download Available</button>' +
                  '<button id="scannerBackToScanBtn" type="button" class="btn">← Back to Scanner</button>' +
                '</div>' +
                '<button id="scannerWipeBtn" type="button" class="btn btn-danger">Wipe Scanner Engine &amp; Cache</button>' +
              '</div>' +
            '</section>' +

            '<!-- Phase 3b Batch Queue Tray -->' +
            '<section id="scannerBatchTray" class="scanner-batch-tray hidden">' +
              '<div class="scanner-batch-header">' +
                '<strong id="scannerBatchSummary" class="scanner-batch-summary">0 queued</strong>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerBatchDefaultsToggleBtn" type="button" class="btn">Options ▾</button>' +
                  '<button id="scannerClearBatchBtn" type="button" class="btn">Clear</button>' +
                  '<button id="scannerCommitBatchBtn" type="button" class="btn btn-primary" disabled>Add All (0)</button>' +
                '</div>' +
              '</div>' +
              '<div id="scannerBatchDefaultsRow" class="scanner-batch-defaults hidden">' +
                '<input id="scannerBatchShop" class="drawer-input" type="text" placeholder="Shop (optional)" />' +
                '<input id="scannerBatchDate" class="drawer-input" type="text" placeholder="Date YYYY-MM-DD" />' +
                '<input id="scannerBatchCategory" class="drawer-input" type="text" placeholder="Category (optional)" />' +
              '</div>' +
              '<div id="scannerBatchList" class="scanner-batch-list"></div>' +
            '</section>' +
          '</div>';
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
        renderBatchTray();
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
          batchMode = !batchMode;
          updateModeToggleButtons();
          renderBatchTray();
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
      if (snapCoverBtn) snapCoverBtn.addEventListener('click', handleSnapCover);
      const syncCoverBtn = getEl('scannerSyncCoverIndexBtn');
      if (syncCoverBtn) syncCoverBtn.addEventListener('click', function () { return syncCoverIndex(); });

      const coverAddPhotoBtn = getEl('scannerCoverAddPhotoBtn');
      if (coverAddPhotoBtn) {
        coverAddPhotoBtn.addEventListener('click', function () {
          if (typeof currentContext.openAddReleaseWithCover === 'function') {
            const photo = lastCoverCapturedDataUrl;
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
            selectCoverCandidate(parseInt(idxAttr, 10));
          }
        });
      }

      const shareLensBtn = getEl('scannerShareLensBtn');
      if (shareLensBtn) shareLensBtn.addEventListener('click', handleShareToLens);
      const lensLookupBtn = getEl('scannerLensLookupBtn');
      const lensInput = getEl('scannerLensInput');
      if (lensLookupBtn) lensLookupBtn.addEventListener('click', handleLensPasteLookup);
      if (lensInput) {
        lensInput.addEventListener('input', function () {
          const resBox = getEl('scannerCoverResultsBox');
          if (resBox && resBox.classList && !resBox.classList.contains('hidden')) {
            saveCoverLensDraft();
          }
        });
        lensInput.addEventListener('keydown', function (e) {
          if (e && e.key === 'Enter') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            return handleLensPasteLookup();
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
        batchDefaultsToggleBtn.addEventListener('click', function () {
          batchDefaultsOpen = !batchDefaultsOpen;
          renderBatchTray();
        });
      }

      const clearBatchBtn = getEl('scannerClearBatchBtn');
      if (clearBatchBtn) {
        clearBatchBtn.addEventListener('click', function () {
          if (batchQueue) batchQueue.clear();
          renderBatchTray();
        });
      }

      const commitBatchBtn = getEl('scannerCommitBatchBtn');
      if (commitBatchBtn) {
        commitBatchBtn.addEventListener('click', commitBatchQueue);
      }

      const batchListEl = getEl('scannerBatchList');
      if (batchListEl) {
        batchListEl.addEventListener('click', function (e) {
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
        });
        batchListEl.addEventListener('change', function (e) {
          if (!batchQueue) return;
          const target = e && e.target;
          const dupKey = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-batch-dup') : null;
          if (dupKey) {
            batchQueue.setIncludeOwnedDuplicate(dupKey, !!target.checked);
            renderBatchTray();
          }
        });
      }

      const preDlBtn = getEl('scannerPreDownloadAllBtn');
      if (preDlBtn) {
        preDlBtn.addEventListener('click', async function () {
          if (!activeManager) return;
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
          onlineLookupCache.clear();
          coverIndexEntries = [];
          resetCoverSnapResults();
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
      if (manualBtn) manualBtn.addEventListener('click', runManualLookup);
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
            runManualLookup();
          }
        });
      }
      if (resumeScanBtn) resumeScanBtn.addEventListener('click', function () { setScanPaused(false); });
      if (resumeCamBtn) resumeCamBtn.addEventListener('click', resumeCamera);
      if (retakeCoverBtn) {
        retakeCoverBtn.addEventListener('click', function () {
          clearCoverLensDraft();
          resetCoverSnapResults();
          return resumeCamera();
        });
      }
      if (collapsedBarcodeBtn) collapsedBarcodeBtn.addEventListener('click', function () { return switchScanMode('barcode'); });
      if (collapsedSpineBtn) collapsedSpineBtn.addEventListener('click', function () { return switchScanMode('spine'); });
      if (codePillBtn) {
        codePillBtn.addEventListener('click', function () {
          const targetCode = lastPillCode || lastHudCode;
          if (targetCode) beginCodeEdit(targetCode);
        });
      }

      const manualResult = getEl('scannerManualResult');
      if (manualResult) {
        manualResult.addEventListener('error', function (e) {
          const img = e && e.target;
          if (!img || img.tagName !== 'IMG' || !img.parentNode) return;
          const fbMode = typeof img.getAttribute === 'function' ? img.getAttribute('data-cover-fallback-mode') : '';
          const fbId = typeof img.getAttribute === 'function' ? img.getAttribute('data-cover-fallback-id') : '';
          if (fbMode && fbId && typeof currentContext.resolveLocalCover === 'function' && isNavigatorOnline()) {
            img.parentNode.className = 'scanner-thumb scanner-thumb--loading';
            img.parentNode.innerHTML = buildLoadingThumbInnerHtml();
            hydrateMatchedCoverAsync(fbMode, fbId, lastHudLookupToken, lastHudCode);
            return;
          }
          img.parentNode.innerHTML = '<span>💿</span>';
        }, true);

        manualResult.addEventListener('click', async function (e) {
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
            beginCodeEdit(editCodeVal);
            return;
          }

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

          if (jumpMode && targetId && typeof currentContext.onJumpToItem === 'function') {
            close();
            currentContext.onJumpToItem(jumpMode, targetId);
          } else if (foundAddHuntId && typeof currentContext.foundAndAddHuntItem === 'function') {
            const candIdxAttr = btn.getAttribute('data-cand-idx');
            const cand = candIdxAttr !== null
              ? (lastResolvedCandidates[parseInt(candIdxAttr, 10)] || null)
              : (lastResolvedCandidates[0] || null);
            await runAndRefresh(function () { return currentContext.foundAndAddHuntItem(foundAddHuntId, cand, lastHudCode); });
          } else if (quickAddIdx !== null && typeof currentContext.quickAddReleaseFromScanner === 'function') {
            const cand = lastResolvedCandidates[parseInt(quickAddIdx, 10)] || null;
            await runAndRefresh(function () { return currentContext.quickAddReleaseFromScanner(cand, lastHudCode); });
          } else if (addHuntIdx !== null && typeof currentContext.addScannedItemToHunt === 'function') {
            const cand = lastResolvedCandidates[parseInt(addHuntIdx, 10)] || null;
            await runAndRefresh(function () { return currentContext.addScannedItemToHunt(cand, lastHudCode); });
          } else if (addHuntCode && typeof currentContext.addScannedItemToHunt === 'function') {
            await runAndRefresh(function () { return currentContext.addScannedItemToHunt(null, addHuntCode); });
          } else if (acquireId && typeof currentContext.onMarkHuntAcquired === 'function') {
            currentContext.onMarkHuntAcquired(acquireId);
            refreshCurrentHud();
            renderBatchTray();
          } else if (queueCode && batchQueue) {
            const norm = normalizeCode(queueCode);
            const match = typeof currentContext.lookupCodeLocally === 'function'
              ? currentContext.lookupCodeLocally(norm.code)
              : { status: 'unknown', code: norm.code };
            batchQueue.enqueue({ code: norm.code, codeType: norm.codeType, source: 'manual', localMatch: match });
            renderBatchTray();
          } else if (queueCandIdx !== null && batchQueue) {
            const c = lastResolvedCandidates[parseInt(queueCandIdx, 10)];
            const norm = normalizeCode(lastHudCode);
            const match = typeof currentContext.lookupCodeLocally === 'function'
              ? currentContext.lookupCodeLocally(norm.code)
              : { status: 'unknown', code: norm.code };
            const qRes = batchQueue.enqueue({ code: norm.code, codeType: norm.codeType, source: 'online-match', localMatch: match });
            if (qRes.entry && c) {
              batchQueue.setLookupState(qRes.entry.key, 'resolved', [c], currentContext.lookupCodeLocally, currentContext.lookupCandidateLocally);
            }
            renderBatchTray();
          } else if (editCandIdx !== null && typeof currentContext.openAddReleaseWithCandidate === 'function') {
            const cand = lastResolvedCandidates[parseInt(editCandIdx, 10)];
            close();
            currentContext.openAddReleaseWithCandidate(cand, lastHudCode);
          } else if (addCode && typeof currentContext.openAddReleaseWithCode === 'function') {
            close();
            currentContext.openAddReleaseWithCode(addCode);
          }
        });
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
        if (!batchQueue) batchQueue = decMod.createScanBatchQueue();
        if (typeof decMod.createSpineConsensusBuffer === 'function') {
          spineConsensus = decMod.createSpineConsensusBuffer();
        }
      }

      const incomingLens = String(currentContext.initialLensQuery || '').trim();
      const savedDraft = readCoverLensDraft();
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
      coverIndexEntries = [];
      setSpineOptInOverlay(false);
      setCoverOptInOverlay(false);
      resetCoverSnapResults();
      batchMode = currentContext.appMode === 'collection';
      batchDefaultsOpen = false;
      lastHudLookupState = 'idle';
      lastHudCode = '';
      lastResolvedCandidates = [];
      onlineLookupCache.clear();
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
          lastCoverCapturedDataUrl = savedDraft.dataUrl;
        }
        scanMode = 'cover';
        updateModeToggleButtons();
        if (status.ready) {
          showPanel('viewfinder');
          renderBatchTray();
          updateScanModeUi();
          setCoverViewfinderCollapsed(true);
        } else {
          showPanel('gate');
          renderBatchTray();
        }
        const restoredSummary = incomingLens
          ? 'Shared link received — resolving below.'
          : ((savedDraft && savedDraft.summary) || 'Restored captured cover.');
        renderCoverResults(restoredSummary, []);
        const lensInputEl = getEl('scannerLensInput');
        if (lensInputEl) {
          lensInputEl.value = incomingLens || (savedDraft && savedDraft.lensInput) || '';
        }
        saveCoverLensDraft(restoredSummary);
        if (incomingLens) {
          await handleLensPasteLookup();
        }
      } else if (status.ready) {
        await enterViewfinderSafely();
      } else {
        showPanel('gate');
        renderBatchTray();
      }
    }

    function close(closeOpts) {
      if (!(closeOpts && closeOpts.preserveCoverDraft)) {
        clearCoverLensDraft();
      }
      isOpen = false;
      setReticleState('idle');
      setLightHint('');
      setCodePill('');
      setLivePill('idle', 'Idle');
      teardownWorkerAndCamera();
      const modal = getEl('scannerModal');
      if (modal) modal.classList.remove('open');
    }

    return {
      open: open,
      close: close,
      isOpen: function () { return isOpen; },
      getActiveWorker: function () { return activeWorker; },
      getManager: function () { return activeManager; },
      getBatchQueue: function () { return batchQueue; },
      handleDetectedCode: handleDetectedCode,
      processFrameTick: processFrameTick,
      switchScanMode: switchScanMode,
      syncCoverIndex: syncCoverIndex,
      handleSnapCover: handleSnapCover,
      handleShareToLens: handleShareToLens,
      handleLensPasteLookup: handleLensPasteLookup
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
