/**
 * @fileoverview Camera stream lifecycle, torch control, hardware/digital zoom, and
 * pinch-to-zoom controller (`window.DiskCrate.scannerCamera`), lazily loaded with
 * the opt-in scanner runtime.
 */
(function (root) {
  'use strict';

  const ZOOM_STORAGE_BARCODE = 'disk_crate_scanner_zoom_barcode';
  const ZOOM_STORAGE_SPINE = 'disk_crate_scanner_zoom_spine';
  const ZOOM_STORAGE_COVER = 'disk_crate_scanner_zoom_cover';

  function getZoomStorageKey(mode) {
    if (mode === 'spine') return ZOOM_STORAGE_SPINE;
    if (mode === 'cover') return ZOOM_STORAGE_COVER;
    return ZOOM_STORAGE_BARCODE;
  }

  function formatZoomLabel(val) {
    return Number(val.toFixed(1)) + '×';
  }

  function createScannerCameraController(deps) {
    const hostRoot = deps.root !== undefined ? deps.root : root;
    const getEl = deps.getEl;
    const getContext = deps.getContext;
    const getScanMode = deps.getScanMode;
    const isNavigatorOnline = deps.isNavigatorOnline;

    let activeStream = null;
    let activeVideoTrack = null;
    let torchEnabled = false;
    let facingMode = 'environment';
    let zoomEngine = 'digital';
    let zoomMin = 1;
    let zoomMax = 3;
    let zoomStep = 0.1;
    let currentZoom = 1;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;

    function readSavedZoom(mode) {
      const key = getZoomStorageKey(mode);
      const st = getContext().storage;
      try {
        const valStr = st && typeof st.safeGetItem === 'function'
          ? st.safeGetItem(key)
          : st && typeof st.getItem === 'function'
            ? st.getItem(key)
            : (hostRoot && hostRoot.localStorage ? hostRoot.localStorage.getItem(key) : null);
        const raw = parseFloat(valStr);
        return Number.isFinite(raw) && raw > 0 ? raw : 1;
      } catch (e) {
        return 1;
      }
    }

    function writeSavedZoom(mode, val) {
      const key = getZoomStorageKey(mode);
      const st = getContext().storage;
      try {
        const str = val.toFixed(1);
        if (st && typeof st.safeSetItem === 'function') st.safeSetItem(key, str);
        else if (st && typeof st.setItem === 'function') st.setItem(key, str);
        else if (hostRoot && hostRoot.localStorage) hostRoot.localStorage.setItem(key, str);
      } catch (e) {}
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
        writeSavedZoom(getScanMode(), currentZoom);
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

    function stepZoom(delta) {
      applyZoomLevel(currentZoom + delta);
    }

    function syncZoomForMode(mode) {
      applyZoomLevel(readSavedZoom(mode), { persist: false });
    }

    function resetZoomForOpen() {
      currentZoom = clampZoom(readSavedZoom('barcode'));
      updateZoomUi();
    }

    function stopCameraOnly() {
      if (typeof deps.onBeforeStop === 'function') {
        deps.onBeforeStop();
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
        if (typeof torchBtn.setAttribute === 'function') {
          torchBtn.setAttribute('aria-pressed', 'false');
        }
      }
      const online = isNavigatorOnline();
      deps.setLivePill(online ? 'idle' : 'offline', online ? 'Idle' : 'Offline');
    }

    async function startCamera() {
      stopCameraOnly();
      deps.setCamError('');

      const ctx = getContext();
      const nav = ctx.navigatorImpl || (hostRoot && hostRoot.navigator) || null;
      const md = nav && nav.mediaDevices;
      if (!md || typeof md.getUserMedia !== 'function') {
        deps.setLightHint('');
        deps.setLivePill(isNavigatorOnline() ? 'idle' : 'offline', isNavigatorOnline() ? 'No Cam' : 'Offline');
        deps.setCamError('Camera API unavailable here — enter barcode or catalog # below.');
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

        if (deps.shouldAbortStreamStart()) {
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

        syncZoomForMode(getScanMode());
        if (typeof deps.onCameraLive === 'function') {
          deps.onCameraLive();
        }
        return true;
      } catch (err) {
        deps.setLightHint('');
        deps.setLivePill(isNavigatorOnline() ? 'idle' : 'offline', isNavigatorOnline() ? 'No Cam' : 'Offline');
        const errName = (err && err.name) || '';
        const errMsg = errName === 'NotAllowedError'
          ? 'Camera permission denied. Allow camera access or use manual lookup below.'
          : 'No live camera detected (' + ((err && err.message) || errName || 'unavailable') + ') — use manual lookup below.';
        deps.setCamError(errMsg);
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
        const ctx = getContext();
        if (typeof ctx.showToast === 'function') {
          ctx.showToast('Torch unavailable on this camera');
        }
      }
    }

    function switchCamera() {
      facingMode = facingMode === 'environment' ? 'user' : 'environment';
      return startCamera();
    }

    function bindControls() {
      const startCamBtn = getEl('scannerStartCamBtn');
      if (startCamBtn) startCamBtn.addEventListener('click', startCamera);

      const switchCamBtn = getEl('scannerSwitchCamBtn');
      if (switchCamBtn) {
        switchCamBtn.addEventListener('click', switchCamera);
      }

      const torchBtn = getEl('scannerTorchBtn');
      if (torchBtn) torchBtn.addEventListener('click', toggleTorch);

      const zoomBtn = getEl('scannerZoomBtn');
      if (zoomBtn) zoomBtn.addEventListener('click', cycleZoomPreset);

      const zoomOutBtn = getEl('scannerZoomOutBtn');
      if (zoomOutBtn) zoomOutBtn.addEventListener('click', function () { stepZoom(-0.5); });

      const zoomInBtn = getEl('scannerZoomInBtn');
      if (zoomInBtn) zoomInBtn.addEventListener('click', function () { stepZoom(0.5); });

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
            writeSavedZoom(getScanMode(), currentZoom);
          }
        };
        vfWrap.addEventListener('touchend', finishPinch);
        vfWrap.addEventListener('touchcancel', finishPinch);
      }
    }

    return {
      stopCameraOnly: stopCameraOnly,
      startCamera: startCamera,
      toggleTorch: toggleTorch,
      switchCamera: switchCamera,
      applyZoomLevel: applyZoomLevel,
      syncZoomForMode: syncZoomForMode,
      resetZoomForOpen: resetZoomForOpen,
      readSavedZoom: readSavedZoom,
      writeSavedZoom: writeSavedZoom,
      cycleZoomPreset: cycleZoomPreset,
      stepZoom: stepZoom,
      updateZoomUi: updateZoomUi,
      bindControls: bindControls,
      hasActiveStream: function () { return Boolean(activeStream); },
      getActiveVideoTrack: function () { return activeVideoTrack; },
      getZoomInfo: function () {
        return {
          currentZoom: currentZoom,
          zoomEngine: zoomEngine
        };
      }
    };
  }

  const exported = {
    createScannerCameraController: createScannerCameraController,
    getZoomStorageKey: getZoomStorageKey,
    formatZoomLabel: formatZoomLabel
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerCamera = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
