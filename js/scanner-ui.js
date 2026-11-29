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
    let batchMode = false;
    let soundEnabled = false;
    let scanCooldown = null;
    let batchQueue = null;
    let lastHudCode = '';
    let lastHudLookupToken = 0;
    let lastHudLookupState = 'idle';
    let lastResolvedCandidates = [];
    const onlineLookupCache = new Map();

    function getEl(id) {
      return typeof document !== 'undefined' ? document.getElementById(id) : null;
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

    function normalizeCode(rawCode) {
      const dec = getDecodersMod();
      if (dec && typeof dec.normalizeScannedCode === 'function') {
        return dec.normalizeScannedCode(rawCode);
      }
      const clean = String(rawCode || '').trim();
      const digits = clean.replace(/[\s-]+/g, '');
      const isBarcode = /^\d{8,14}$/.test(digits);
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

      const videoEl = getEl('scannerVideo');
      if (videoEl) {
        try { videoEl.srcObject = null; } catch (e) {}
      }
      const torchBtn = getEl('scannerTorchBtn');
      if (torchBtn) {
        torchBtn.classList.add('hidden');
        torchBtn.textContent = 'Torch: Off';
      }
    }

    function teardownWorkerAndCamera() {
      stopCameraOnly();
      nativeDetector = null;
      workerBarcodeEngine = 'manual-only';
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

    function setCamError(msg) {
      const el = getEl('scannerCamError');
      if (!el) return;
      if (msg) {
        el.textContent = msg;
        el.classList.remove('hidden');
      } else {
        el.textContent = '';
        el.classList.add('hidden');
      }
    }

    function updateModeToggleButtons() {
      const batchBtn = getEl('scannerBatchToggleBtn');
      if (batchBtn) {
        batchBtn.textContent = batchMode ? 'Batch Queue: On' : 'Batch Queue: Off';
        batchBtn.classList.toggle('btn-active-filter', batchMode);
      }
      const soundBtn = getEl('scannerSoundToggleBtn');
      if (soundBtn) {
        soundBtn.textContent = soundEnabled ? 'Sound: On' : 'Sound: Off';
        soundBtn.classList.toggle('btn-active-filter', soundEnabled);
      }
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
        commitBtn.textContent = 'Add All to Collection (' + summary.readyToAdd + ')';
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
          badgeHtml = '<span class="tag-sky" style="background:rgba(245,158,11,0.18); color:#fcd34d;">Already Owned</span>';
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
          badgeHtml = '<span class="scanner-stage-badge planned">Resolving…</span>';
        } else if (entry.candidates && entry.candidates.length > 0) {
          const cand = entry.candidates[entry.selectedCandidateIndex] || entry.candidates[0];
          const trLen = Array.isArray(cand.tracks) ? cand.tracks.length : 0;
          badgeHtml = '<span class="tag-sky" style="background:rgba(16,185,129,0.16); color:#6ee7b7;">' + escHtml(trLen > 0 ? trLen + ' tracks' : 'Resolved') + '</span>';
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
              ? '<span class="tag-sky" style="background:rgba(16,185,129,0.16); color:#6ee7b7;">Verified · ' + escHtml(fmt(p.cachedBytes)) + '</span>'
              : p.available
                ? '<span class="scanner-stage-badge">' + escHtml(fmt(p.totalBytes)) + '</span>'
                : '<span class="scanner-stage-badge planned">Stage ' + escHtml(p.stage) + ' Planned</span>';

            const actionBtn = !p.available
              ? '<button type="button" class="btn" disabled>Coming in ' + escHtml(p.stage) + '</button>'
              : p.installed
                ? '<button type="button" class="btn" data-scanner-del="' + escHtml(p.id) + '">Remove</button>'
                : '<button type="button" class="btn btn-primary" data-scanner-dl="' + escHtml(p.id) + '">Download (' + escHtml(fmt(p.totalBytes)) + ')</button>';

            return (
              '<div class="scanner-pack-item" data-pack-id="' + escHtml(p.id) + '">' +
                '<div class="scanner-pack-info">' +
                  '<div class="scanner-pack-title">' +
                    '<span>' + escHtml(p.title) + '</span>' +
                    stateBadge +
                  '</div>' +
                  '<div class="scanner-pack-desc">' + escHtml(p.description) + '</div>' +
                '</div>' +
                '<div style="display:flex; gap:6px;">' + actionBtn + '</div>' +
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
        let settled = false;
        function finish(ok) {
          if (settled) return;
          settled = true;
          resolve(ok);
        }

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
            finish(true);
          } else if (msg.type === 'frame-result') {
            frameInFlight = false;
            const cntEl = getEl('scannerFrameCounter');
            if (cntEl) cntEl.textContent = String(msg.framesProcessed || 0) + ' frames';
            const decoderTag = msg.barcodeEngine === 'zxing-wasm'
              ? 'ZXing'
              : nativeDetector
                ? 'Native'
                : 'Shell';
            setHudStatus(
              'WASM Live (' + decoderTag + ') · ' + (msg.hint || 'ready') + ' (luma ' + (msg.luma !== undefined ? msg.luma : 0) + ')'
            );
            const matches = Array.isArray(msg.matches) ? msg.matches : [];
            matches.forEach(function (m) {
              if (m && m.code) {
                handleDetectedCode(m.code, m.source || 'zxing-wasm', { fromLiveCamera: true });
              }
            });
          } else if (msg.type === 'error') {
            frameInFlight = false;
            setHudStatus('Worker Error: ' + (msg.error || 'Unknown error'));
            finish(false);
          }
        };

        worker.onerror = function (err) {
          frameInFlight = false;
          setHudStatus('Worker Failed: ' + (err && err.message ? err.message : 'Load error'));
          finish(false);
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

    async function enterViewfinderSafely() {
      showPanel('viewfinder');
      renderBatchTray();
      try {
        await initScannerWorkerFromCache();
        await startCamera();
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

    async function processFrameTick() {
      if (!isOpen || activePanel !== 'viewfinder' || !activeWorker || frameInFlight) return;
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
            const vw = videoEl.videoWidth;
            const vh = videoEl.videoHeight;
            const srcW = squareReticle ? Math.round(Math.min(vw, vh) * 0.8) : Math.round(vw * 0.85);
            const srcH = squareReticle ? srcW : Math.round(vh * 0.55);
            const srcX = Math.max(0, Math.round((vw - srcW) / 2));
            const srcY = Math.max(0, Math.round((vh - srcH) / 2));
            frameW = squareReticle ? Math.min(480, Math.max(64, srcW)) : Math.min(640, Math.max(64, srcW));
            frameH = squareReticle ? frameW : Math.min(360, Math.max(48, srcH));
            canvasEl.width = frameW;
            canvasEl.height = frameH;
            const ctx = canvasEl.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              try {
                ctx.drawImage(videoEl, srcX, srcY, srcW, srcH, 0, 0, frameW, frameH);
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
                if (workerBarcodeEngine === 'zxing-wasm' && !nativeDetector && data.length >= frameW * frameH * 4) {
                  pixelBuf = data;
                }
              }
            }
          } catch (e) {
            // Keep default telemetry luma on synthetic contexts without full 2d canvas support
          }
        }

        if (nativeDetector && canvasEl && typeof nativeDetector.detect === 'function') {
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
          width: frameW,
          height: frameH,
          timestamp: Date.now(),
          sampleLuma: sampleLuma
        };
        if (pixelBuf) {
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
      if (sampleTimer !== null) clearInterval(sampleTimer);
      frameInFlight = false;
      sampleTimer = setInterval(processFrameTick, 333);
    }

    async function startCamera() {
      stopCameraOnly();
      setCamError('');

      const nav = currentContext.navigatorImpl || (root && root.navigator) || null;
      const md = nav && nav.mediaDevices;
      if (!md || typeof md.getUserMedia !== 'function') {
        setCamError('Camera API unavailable here — enter barcode or catalog # below.');
        return false;
      }

      try {
        const stream = await md.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        });

        if (!isOpen || activePanel !== 'viewfinder') {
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
        if (torchBtn && activeVideoTrack && typeof activeVideoTrack.getCapabilities === 'function') {
          try {
            const trackCaps = activeVideoTrack.getCapabilities() || {};
            torchBtn.classList.toggle('hidden', !trackCaps.torch);
          } catch (e) {
            torchBtn.classList.add('hidden');
          }
        }

        startFrameSamplingLoop();
        return true;
      } catch (err) {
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
        if (torchBtn) torchBtn.textContent = torchEnabled ? 'Torch: On' : 'Torch: Off';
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

    function buildMatchCardHtml(norm, match, viaLabel) {
      const queueBtnHtml = batchQueue
        ? '<button type="button" class="btn" data-scanner-queue="' + escHtml(norm.code) + '">+ Queue</button>'
        : '';
      const viaNote = viaLabel && viaLabel !== norm.code
        ? ' · via ' + escHtml(viaLabel)
        : '';

      if (match.status === 'owned' && match.owned) {
        return (
          '<div class="scanner-match-card">' +
            '<div>' +
              '<span class="tag-sky" style="background:rgba(16,185,129,0.16); color:#6ee7b7;">Already Owned</span> ' +
              '<strong>' + escHtml(match.owned.artist + ' — ' + match.owned.title) + '</strong> ' +
              '<span class="preset-sub">(' + escHtml(match.owned.catNo) + viaNote + ')</span>' +
            '</div>' +
            '<div class="scanner-match-actions">' +
              '<button type="button" class="btn" data-scanner-jump="owned" data-target-id="' + escHtml(match.owned.id) + '">View in Collection</button>' +
            '</div>' +
          '</div>'
        );
      }

      if (match.status === 'hunt' && match.hunt) {
        const acquireBtn = match.acquired
          ? ''
          : '<button type="button" class="btn" data-scanner-acquire="' + escHtml(match.hunt.id) + '">Mark Acquired</button>';
        return (
          '<div class="scanner-match-card">' +
            '<div>' +
              '<span class="tag-sky">On Hunt List</span> ' +
              '<strong>' + escHtml(match.hunt.artist + ' — ' + match.hunt.title) + '</strong> ' +
              '<span class="preset-sub">' + escHtml([match.hunt.regCatNo || match.hunt.catalog, match.hunt.price, match.hunt.filing].filter(Boolean).join(' · ')) + viaNote + '</span>' +
            '</div>' +
            '<div class="scanner-match-actions">' +
              acquireBtn +
              queueBtnHtml +
              '<button type="button" class="btn btn-primary" data-scanner-jump="hunt" data-target-id="' + escHtml(match.hunt.id) + '">Open in Hunt</button>' +
            '</div>' +
          '</div>'
        );
      }

      return (
        '<div class="scanner-match-card">' +
          '<div>' +
            '<span class="scanner-stage-badge planned">Not in Local DB</span> ' +
            '<span>No Hunt or Owned match for <code>' + escHtml(norm.code) + '</code></span>' +
          '</div>' +
          '<div class="scanner-match-actions">' +
            queueBtnHtml +
            '<button type="button" class="btn btn-primary" data-scanner-add="' + escHtml(norm.code) + '">+ Add to Collection</button>' +
          '</div>' +
        '</div>'
      );
    }

    function renderOnlineCandidatesIntoHud(code, candidates, token) {
      if (token !== lastHudLookupToken || lastHudCode !== code) return;
      lastHudLookupState = 'resolved';
      lastResolvedCandidates = Array.isArray(candidates) ? candidates : [];

      const candMatches = lastResolvedCandidates.slice(0, 3).map(function (c) {
        return { cand: c, localCheck: matchCandidateLocally(c, code) };
      });
      const firstLocalHit = candMatches.find(function (m) {
        return m.localCheck && (m.localCheck.status === 'owned' || m.localCheck.status === 'hunt');
      });
      if (firstLocalHit) {
        const primaryEl = getEl('scannerHudPrimaryCard');
        if (primaryEl) {
          primaryEl.innerHTML = buildMatchCardHtml(
            normalizeCode(code),
            firstLocalHit.localCheck,
            firstLocalHit.localCheck.matchedVia || firstLocalHit.cand.catNo || ''
          );
        }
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
          statusBadge = '<span class="tag-sky" style="background:rgba(245,158,11,0.18); color:#fcd34d;">Already Owned (' + escHtml(localCheck.owned.catNo) + ')</span> ';
        } else if (localCheck && localCheck.status === 'hunt' && localCheck.hunt) {
          statusBadge = '<span class="tag-sky">On Hunt List (' + escHtml(localCheck.hunt.regCatNo || localCheck.hunt.id) + ')</span> ';
          if (!localCheck.acquired) {
            extraBtns += '<button type="button" class="btn" data-scanner-acquire="' + escHtml(localCheck.hunt.id) + '">Mark Acquired</button>';
          }
          extraBtns += '<button type="button" class="btn" data-scanner-jump="hunt" data-target-id="' + escHtml(localCheck.hunt.id) + '">Open in Hunt</button>';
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
            '<div style="min-width:0; flex:1 1 200px;">' +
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

    function renderHudMatchCard(norm, match) {
      const resultEl = getEl('scannerManualResult');
      if (!resultEl) return;

      lastHudCode = norm.code;
      lastResolvedCandidates = [];
      resultEl.classList.remove('hidden');

      if (match.status === 'owned' || match.status === 'hunt') {
        resultEl.innerHTML = buildMatchCardHtml(norm, match, match.matchedVia);
        return;
      }

      resultEl.innerHTML =
        '<div id="scannerHudPrimaryCard">' + buildMatchCardHtml(norm, match) + '</div>' +
        '<div id="scannerHudOnlineStatus" class="scanner-cand-list"></div>';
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
      return Promise.resolve(currentContext.lookupReleaseOnline(norm.code))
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
            const box = getEl('scannerHudOnlineStatus');
            if (box) box.innerHTML = '<div class="preset-sub">Online lookup unavailable — add or queue manually.</div>';
          }
          return [];
        });
    }

    function handleDetectedCode(rawCode, source, opts) {
      const options = opts || {};
      const norm = normalizeCode(rawCode);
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
        if (inputEl) inputEl.value = norm.code;
      }

      const match = typeof currentContext.lookupCodeLocally === 'function'
        ? currentContext.lookupCodeLocally(norm.code)
        : { status: 'unknown', code: norm.code };

      lastHudLookupToken++;
      const token = lastHudLookupToken;
      lastHudLookupState = match.status === 'unknown' ? 'loading' : 'resolved';
      renderHudMatchCard(norm, match);

      let queuedKey = null;
      if (options.fromLiveCamera && batchMode && batchQueue) {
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

      if (match.status === 'unknown') {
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
        resultEl.innerHTML = '';
        resultEl.classList.add('hidden');
        return;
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
                '<h2 class="scanner-title">Disk Crate Scanner</h2>' +
                '<span class="scanner-stage-badge">Stage 3b · Barcode</span>' +
              '</div>' +
              '<div class="scanner-btn-group">' +
                '<button id="scannerViewManagerBtn" type="button" class="btn">Engine Manager</button>' +
                '<button id="closeScannerModalBtn" type="button" class="btn">Close ✕</button>' +
              '</div>' +
            '</div>' +

            '<!-- Opt-In Download Confirmation Gate -->' +
            '<section id="scannerGatePanel" class="scanner-panel">' +
              '<div class="scanner-gate-card">' +
                '<strong style="font-size:14px;">Download Opt-In WASM Scanner Runtime?</strong>' +
                '<p style="margin:0; font-size:12.5px; color:var(--text-muted);">' +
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
              '<div class="scanner-viewfinder-wrap">' +
                '<video id="scannerVideo" autoplay playsinline muted></video>' +
                '<div id="scannerReticle" class="scanner-reticle">' +
                  '<span id="scannerReticleLabel" class="scanner-reticle-label">Align Barcode / Spine CatNo</span>' +
                '</div>' +
                '<canvas id="scannerCanvas" style="display:none;"></canvas>' +
              '</div>' +
              '<div class="scanner-hud-bar">' +
                '<span id="scannerHudStatus" class="scanner-hud-status">Initializing WASM Worker...</span>' +
                '<span id="scannerFrameCounter" class="count-mono">0 frames</span>' +
              '</div>' +
              '<div id="scannerCamError" class="scanner-error-banner hidden"></div>' +
              '<div class="scanner-controls-row">' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerStartCamBtn" type="button" class="btn btn-primary">Restart Camera</button>' +
                  '<button id="scannerSwitchCamBtn" type="button" class="btn">Switch Camera</button>' +
                  '<button id="scannerTorchBtn" type="button" class="btn hidden">Torch: Off</button>' +
                '</div>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerBatchToggleBtn" type="button" class="btn">Batch Queue: Off</button>' +
                  '<button id="scannerSoundToggleBtn" type="button" class="btn">Sound: Off</button>' +
                  '<button id="scannerGuideToggleBtn" type="button" class="btn">Guide: Barcode / Spine</button>' +
                '</div>' +
              '</div>' +
            '</section>' +

            '<!-- Engine Manager -->' +
            '<section id="scannerManagerPanel" class="scanner-panel hidden">' +
              '<div id="scannerCapsText" class="preset-sub"></div>' +
              '<div id="scannerCacheFootprint" class="count-mono" style="font-size:12px;">Offline Scanner Cache: 0 B</div>' +
              '<div id="scannerManagerPacksList" class="scanner-pack-list"></div>' +
              '<div class="scanner-controls-row">' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerPreDownloadAllBtn" type="button" class="btn btn-primary">Pre-Download Available</button>' +
                  '<button id="scannerBackToScanBtn" type="button" class="btn">← Back to Scanner</button>' +
                '</div>' +
                '<button id="scannerWipeBtn" type="button" class="btn" style="color:#fda4af;">Wipe Scanner Engine &amp; Cache</button>' +
              '</div>' +
            '</section>' +

            '<!-- Phase 3b Batch Queue Tray -->' +
            '<section id="scannerBatchTray" class="scanner-batch-tray hidden">' +
              '<div class="scanner-batch-header">' +
                '<strong id="scannerBatchSummary" style="font-size:12.5px;">0 queued</strong>' +
                '<div class="scanner-btn-group">' +
                  '<button id="scannerClearBatchBtn" type="button" class="btn">Clear</button>' +
                  '<button id="scannerCommitBatchBtn" type="button" class="btn btn-primary" disabled>Add All to Collection (0)</button>' +
                '</div>' +
              '</div>' +
              '<div class="scanner-batch-defaults">' +
                '<input id="scannerBatchShop" class="drawer-input" type="text" placeholder="Shop (optional)" />' +
                '<input id="scannerBatchDate" class="drawer-input" type="text" placeholder="Date YYYY-MM-DD" />' +
                '<input id="scannerBatchCategory" class="drawer-input" type="text" placeholder="Category (optional)" />' +
              '</div>' +
              '<div id="scannerBatchList" class="scanner-batch-list"></div>' +
            '</section>' +

            '<!-- Always-Available Manual Fallback / Offline Lookup -->' +
            '<div class="scanner-manual-box">' +
              '<label for="scannerManualInput" style="font-size:11.5px; font-weight:700; color:var(--text-muted);">' +
                'Manual / Keyboard Barcode or Catalog # Lookup (Hunt + Owned DB)' +
              '</label>' +
              '<div class="scanner-manual-row">' +
                '<input id="scannerManualInput" class="drawer-input" type="text" placeholder="e.g. 4547366611397 or CPCA-1004" />' +
                '<button id="scannerManualSubmitBtn" type="button" class="btn">Lookup Code</button>' +
              '</div>' +
              '<div id="scannerManualResult" class="hidden"></div>' +
            '</div>' +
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
          const ret = getEl('scannerReticle');
          const lbl = getEl('scannerReticleLabel');
          if (ret) ret.classList.toggle('scanner-reticle--square', squareReticle);
          if (lbl) lbl.textContent = squareReticle ? 'Align Front Cover (Square Guide)' : 'Align Barcode / Spine CatNo';
          guideBtn.textContent = squareReticle ? 'Guide: Square Cover' : 'Guide: Barcode / Spine';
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
            if (delId === 'engine-shell' || delId === 'barcode-wasm') teardownWorkerAndCamera();
            await activeManager.deletePack(delId, activeManifest);
            await refreshManagerPanel();
          }
        });
      }

      const manualBtn = getEl('scannerManualSubmitBtn');
      const manualInput = getEl('scannerManualInput');
      if (manualBtn) manualBtn.addEventListener('click', runManualLookup);
      if (manualInput) {
        manualInput.addEventListener('keydown', function (e) {
          if (e && e.key === 'Enter') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            runManualLookup();
          }
        });
      }

      const manualResult = getEl('scannerManualResult');
      if (manualResult) {
        manualResult.addEventListener('click', function (e) {
          const btn = e && e.target && (typeof e.target.closest === 'function'
            ? e.target.closest('[data-scanner-jump], [data-scanner-add], [data-scanner-acquire], [data-scanner-queue], [data-scanner-queue-cand], [data-scanner-edit-cand]')
            : e.target);
          if (!btn || typeof btn.getAttribute !== 'function') return;
          const jumpMode = btn.getAttribute('data-scanner-jump');
          const targetId = btn.getAttribute('data-target-id');
          const addCode = btn.getAttribute('data-scanner-add');
          const acquireId = btn.getAttribute('data-scanner-acquire');
          const queueCode = btn.getAttribute('data-scanner-queue');
          const queueCandIdx = btn.getAttribute('data-scanner-queue-cand');
          const editCandIdx = btn.getAttribute('data-scanner-edit-cand');

          if (jumpMode && targetId && typeof currentContext.onJumpToItem === 'function') {
            close();
            currentContext.onJumpToItem(jumpMode, targetId);
          } else if (acquireId && typeof currentContext.onMarkHuntAcquired === 'function') {
            currentContext.onMarkHuntAcquired(acquireId);
            runManualLookup();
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
            close();
          }
        });
        if (root && typeof root.addEventListener === 'function') {
          root.addEventListener('pagehide', function () {
            if (isOpen) close();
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
      }

      batchMode = currentContext.appMode === 'collection';
      lastHudLookupState = 'idle';
      lastHudCode = '';
      lastResolvedCandidates = [];
      onlineLookupCache.clear();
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

      if (status.ready) {
        await enterViewfinderSafely();
      } else {
        showPanel('gate');
        renderBatchTray();
      }
    }

    function close() {
      isOpen = false;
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
      processFrameTick: processFrameTick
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
    processFrameTick: defaultInstance.processFrameTick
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
