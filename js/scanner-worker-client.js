/**
 * @fileoverview Lazily loaded Web Worker & native BarcodeDetector client for
 * initializing WASM/ONNX packs (`engine-shell`, `barcode-wasm`, `catno-ocr`,
 * `cover-embed`) and dispatching frame/embedding jobs (`window.DiskCrate.scannerWorkerClient`).
 */
(function (root) {
  'use strict';

  function createScannerWorkerClient(deps) {
    const hostRoot = deps.root !== undefined ? deps.root : root;
    const getContext = deps.getContext;
    const getManagerMod = deps.getManagerMod;
    const getManager = deps.getManager;
    const getManifest = deps.getManifest;
    const isNavigatorOnline = deps.isNavigatorOnline;

    let activeWorker = null;
    let nativeDetector = null;
    let workerBarcodeEngine = 'manual-only';
    let workerOcrReady = false;
    let workerOcrPromise = null;
    let workerCoverReady = false;
    let workerCoverPromise = null;
    let pendingInitResolve = null;
    let pendingOcrResolve = null;
    let pendingCoverResolve = null;
    const pendingEmbedResolvers = new Map();
    let embedRequestSeq = 0;

    function rejectPendingEmbeds() {
      pendingEmbedResolvers.forEach(function (resFn) {
        resFn(null);
      });
      pendingEmbedResolvers.clear();
    }

    function rejectPendingWorkerOps(errTxt, prefix) {
      const scanMode = deps.getScanMode();
      if (scanMode === 'spine') deps.setSpineLiveStatus(prefix + errTxt, true);
      else if (scanMode === 'cover') deps.setCoverStatus(prefix + errTxt, true);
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

    function terminateWorker() {
      nativeDetector = null;
      workerBarcodeEngine = 'manual-only';
      workerOcrReady = false;
      workerOcrPromise = null;
      workerCoverReady = false;
      workerCoverPromise = null;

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

    async function readOrtRuntimeBytes(packs) {
      const manager = getManager();
      if (!manager) return null;
      const ortPack = packs.find(function (p) { return p && p.id === 'onnx-runtime' && p.available !== false; });
      if (!ortPack) return null;
      const ortFiles = ortPack.files;
      const ortJsFile = ortFiles.find(function (f) { return String(f.path).endsWith('.js'); });
      const ortWasmFile = ortFiles.find(function (f) { return String(f.path).endsWith('.wasm'); });
      if (!ortJsFile || !ortWasmFile) return null;
      const pair = await Promise.all([
        manager.readCachedFileBytes(ortJsFile.path, ortJsFile.sha256),
        manager.readCachedFileBytes(ortWasmFile.path, ortWasmFile.sha256)
      ]);
      if (!pair[0] || !pair[1]) return null;
      return { ortJsBytes: pair[0], ortWasmBytes: pair[1] };
    }

    async function initScannerWorkerFromCache() {
      const manager = getManager();
      const manifest = getManifest();
      if (!manager || !manifest) return false;
      if (activeWorker) return true;

      const reqPack = (manifest.packs || []).find(function (p) { return p && p.required && p.available !== false; });
      const wasmFile = reqPack && Array.isArray(reqPack.files) ? reqPack.files[0] : null;
      if (!wasmFile) return false;

      const wasmBytes = await manager.readCachedFileBytes(wasmFile.path, wasmFile.sha256);
      if (!wasmBytes) return false;

      const ctx = getContext();
      const WorkerCtor = ctx.WorkerCtor || (hostRoot && hostRoot.Worker);
      if (typeof WorkerCtor !== 'function') {
        deps.setHudStatus('Worker API unavailable — manual code lookup active');
        return false;
      }

      const managerMod = getManagerMod();
      const caps = managerMod && typeof managerMod.detectCapabilities === 'function'
        ? await managerMod.detectCapabilities(ctx.globalObj || hostRoot)
        : deps.getActiveCaps();
      deps.setActiveCaps(caps);

      nativeDetector = null;
      if (caps.nativeEan13) {
        const gObj = ctx.globalObj || hostRoot;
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
      const bcPack = (manifest.packs || []).find(function (p) {
        return p && p.id === 'barcode-wasm' && p.available !== false && Array.isArray(p.files) && p.files.length >= 2;
      });
      if (!nativeDetector && bcPack) {
        const jsFile = bcPack.files.find(function (f) { return String(f.path).endsWith('.js'); });
        const bcWasmFile = bcPack.files.find(function (f) { return String(f.path).endsWith('.wasm'); });
        if (jsFile && bcWasmFile) {
          barcodeJsBytes = await manager.readCachedFileBytes(jsFile.path, jsFile.sha256);
          barcodeWasmBytes = await manager.readCachedFileBytes(bcWasmFile.path, bcWasmFile.sha256);
        }
      }

      const workerUrl = ctx.workerUrl || './js/scanner-worker.js';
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
            deps.setHudStatus('WASM Shell v' + (msg.engineVersion || 1) + ' Ready (ping ' + (msg.ping || 301) + ')' + engineNote);
            deps.setLivePill(isNavigatorOnline() ? 'live' : 'offline');
            if (pendingInitResolve) {
              const fn = pendingInitResolve;
              pendingInitResolve = null;
              fn(true);
            }
          } else if (msg.type === 'ocr-ready') {
            workerOcrReady = true;
            deps.setHudStatus('PP-OCRv4 Spine OCR Ready (' + (msg.provider || 'wasm') + ')');
            deps.setSpineLiveStatus('PP-OCRv4 Ready — aim spine inside strip');
            if (pendingOcrResolve) {
              const fnOcr = pendingOcrResolve;
              pendingOcrResolve = null;
              fnOcr(true);
            }
          } else if (msg.type === 'cover-ready') {
            workerCoverReady = true;
            deps.setHudStatus('MobileCLIP-S0 Cover Matcher Ready (' + (msg.provider || 'wasm') + ')');
            deps.updateCoverIndexSummaryText();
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
            if (typeof deps.onFrameResult === 'function') {
              deps.onFrameResult(msg);
            }
          } else if (msg.type === 'error') {
            deps.onFrameError();
            const errTxt = msg.error || 'Unknown error';
            deps.setHudStatus('Worker Error: ' + errTxt);
            rejectPendingWorkerOps(errTxt, 'Worker error: ');
          }
        };

        worker.onerror = function (err) {
          deps.onFrameError();
          const failTxt = err && err.message ? err.message : 'Load error';
          deps.setHudStatus('Worker Failed: ' + failTxt);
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

    async function initOcrInWorkerFromCache() {
      if (workerOcrReady) return true;
      if (workerOcrPromise) return workerOcrPromise;
      const manager = getManager();
      const manifest = getManifest();
      if (!manager || !manifest || !activeWorker) return false;

      const packs = manifest.packs;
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
          manager.readCachedFileBytes(detFile.path, detFile.sha256),
          manager.readCachedFileBytes(recFile.path, recFile.sha256),
          manager.readCachedFileBytes(dictFile.path, dictFile.sha256)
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
      const manager = getManager();
      const manifest = getManifest();
      if (!manager || !manifest || !activeWorker) return false;

      const packs = manifest.packs;
      const coverPack = packs.find(function (p) { return p && p.id === 'cover-embed' && p.available !== false; });
      if (!coverPack) return false;

      workerCoverPromise = (async function () {
        const ort = await readOrtRuntimeBytes(packs);
        const coverModelFile = (coverPack.files || []).find(function (f) { return String(f.path).endsWith('.onnx'); });
        if (!ort || !coverModelFile) return false;

        const modelBytes = await manager.readCachedFileBytes(coverModelFile.path, coverModelFile.sha256);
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

    function postMessage(msg, transfer) {
      if (!activeWorker) return false;
      if (transfer) activeWorker.postMessage(msg, transfer);
      else activeWorker.postMessage(msg);
      return true;
    }

    return {
      initScannerWorkerFromCache: initScannerWorkerFromCache,
      readOrtRuntimeBytes: readOrtRuntimeBytes,
      initOcrInWorkerFromCache: initOcrInWorkerFromCache,
      initCoverInWorkerFromCache: initCoverInWorkerFromCache,
      requestCoverEmbed: requestCoverEmbed,
      postMessage: postMessage,
      rejectPendingEmbeds: rejectPendingEmbeds,
      rejectPendingWorkerOps: rejectPendingWorkerOps,
      terminateWorker: terminateWorker,
      getActiveWorker: function () { return activeWorker; },
      getNativeDetector: function () { return nativeDetector; },
      getBarcodeEngine: function () { return workerBarcodeEngine; },
      isOcrReady: function () { return workerOcrReady; },
      isCoverReady: function () { return workerCoverReady; }
    };
  }

  const exported = {
    createScannerWorkerClient: createScannerWorkerClient
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerWorkerClient = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
