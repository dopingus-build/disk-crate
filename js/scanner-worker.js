/**
 * @fileoverview Dedicated single-threaded WASM Web Worker for Disk Crate Phase 3b scanner.
 * Instantiates `engine-shell.wasm` and optional verified `barcode-wasm` (`zxing-wasm`),
 * decodes live EAN-13 / JAN-13 / EAN-8 / UPC-A barcodes plus frame luminance telemetry,
 * and releases heap memory cleanly on `shutdown`.
 * Exports `createScannerWorkerCore` for deterministic Node tests.
 */
(function (workerGlobal) {
  'use strict';

  function computeGs1CheckDigit(payloadDigits) {
    if (typeof payloadDigits !== 'string' || !/^\d+$/.test(payloadDigits)) return null;
    let sum = 0;
    for (let i = payloadDigits.length - 1, pos = 0; i >= 0; i--, pos++) {
      sum += Number(payloadDigits[i]) * (pos % 2 === 0 ? 3 : 1);
    }
    return String((10 - (sum % 10)) % 10);
  }

  function normalizeDecodedBarcode(rawCode) {
    const digits = String(rawCode || '').replace(/[\s-]+/g, '').trim();
    if (digits.length !== 8 && digits.length !== 12 && digits.length !== 13) {
      return { valid: false, code: digits, format: null, isJapaneseJan: false };
    }
    const expected = computeGs1CheckDigit(digits.slice(0, -1));
    if (expected === null || digits[digits.length - 1] !== expected) {
      return { valid: false, code: digits, format: null, isJapaneseJan: false };
    }
    let format = 'EAN-8';
    if (digits.length === 13) {
      format = digits.startsWith('45') || digits.startsWith('49') ? 'JAN-13' : 'EAN-13';
    } else if (digits.length === 12) {
      format = 'UPC-A';
    }
    return { valid: true, code: digits, format: format, isJapaneseJan: format === 'JAN-13' };
  }

  function computeMeanLuma(payload) {
    if (payload && typeof payload.sampleLuma === 'number' && Number.isFinite(payload.sampleLuma)) {
      return Math.max(0, Math.min(255, payload.sampleLuma));
    }
    const pixels = payload && payload.pixels;
    if (!pixels || typeof pixels.length !== 'number' || pixels.length < 4) {
      return 128;
    }
    let total = 0;
    let count = 0;
    // Step by 4 RGBA channels (subsample every pixel cleanly for tiny thumbnails)
    for (let i = 0; i + 2 < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      total += 0.299 * r + 0.587 * g + 0.114 * b;
      count++;
    }
    return count > 0 ? total / count : 128;
  }

  function classifyFrameHint(luma) {
    if (luma < 45) return 'low-light';
    if (luma > 235) return 'glare';
    return 'ready';
  }

  function toUint8Copy(rawBytes) {
    if (!rawBytes) return null;
    if (rawBytes instanceof Uint8Array) return rawBytes;
    if (ArrayBuffer.isView(rawBytes)) {
      return new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    }
    if (typeof rawBytes.byteLength === 'number') {
      return new Uint8Array(rawBytes);
    }
    return null;
  }

  function defaultLoadZxingFromBytes(jsBytes) {
    if (!workerGlobal || typeof workerGlobal.importScripts !== 'function' || typeof Blob !== 'function' || !URL || typeof URL.createObjectURL !== 'function') {
      throw new Error('Web Worker importScripts/Blob unavailable for barcode-wasm');
    }
    const blob = new Blob([jsBytes], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      workerGlobal.importScripts(blobUrl);
    } finally {
      try { URL.revokeObjectURL(blobUrl); } catch (e) {}
    }
    if (!workerGlobal.ZXingWASM) {
      throw new Error('ZXingWASM failed to register inside worker');
    }
    return workerGlobal.ZXingWASM;
  }

  function createScannerWorkerCore(coreOpts) {
    const opts = coreOpts || {};
    const loadZxingFromBytes =
      typeof opts.loadZxingFromBytes === 'function' ? opts.loadZxingFromBytes : defaultLoadZxingFromBytes;
    let wasmInstance = null;
    let zxingApi = null;
    let barcodeEngine = 'manual-only';
    let ready = false;
    let framesProcessed = 0;

    async function handleMessage(msg) {
      const data = msg && typeof msg === 'object' ? msg : {};

      if (data.type === 'init') {
        const bytes = toUint8Copy(data.wasmBytes);
        if (!bytes || bytes.byteLength === 0) {
          return { type: 'error', error: 'Missing engine-shell.wasm bytes for worker init' };
        }
        const instantiated = await WebAssembly.instantiate(bytes);
        wasmInstance = instantiated && instantiated.instance ? instantiated.instance : instantiated;
        const exportsObj = (wasmInstance && wasmInstance.exports) || {};
        const pingVal = typeof exportsObj.ping === 'function' ? exportsObj.ping() : 0;
        const verVal = typeof exportsObj.version === 'function' ? exportsObj.version() : 0;
        if (pingVal !== 301) {
          wasmInstance = null;
          ready = false;
          return { type: 'error', error: 'Unexpected WASM ping response: ' + pingVal };
        }

        zxingApi = null;
        barcodeEngine = data.nativeEan13 ? 'native-barcode-detector' : 'manual-only';

        const bcJs = toUint8Copy(data.barcodeJsBytes);
        const bcWasm = toUint8Copy(data.barcodeWasmBytes);
        if (bcJs && bcJs.byteLength > 0 && bcWasm && bcWasm.byteLength > 0) {
          try {
            const loaded = await loadZxingFromBytes(bcJs);
            if (!loaded || typeof loaded.prepareZXingModule !== 'function' || typeof loaded.readBarcodes !== 'function') {
              throw new Error('Invalid ZXingWASM runtime exports');
            }
            const wasmBufCopy = bcWasm.buffer.slice(bcWasm.byteOffset, bcWasm.byteOffset + bcWasm.byteLength);
            await loaded.prepareZXingModule({
              overrides: { wasmBinary: wasmBufCopy },
              fireImmediately: true
            });
            zxingApi = loaded;
            barcodeEngine = 'zxing-wasm';
          } catch (bcErr) {
            return {
              type: 'error',
              error: 'Failed to initialize barcode-wasm: ' + (bcErr && bcErr.message ? bcErr.message : String(bcErr))
            };
          }
        }

        ready = true;
        framesProcessed = 0;
        return {
          type: 'ready',
          stage: '3b',
          engineVersion: verVal,
          ping: pingVal,
          nativeEan13: !!data.nativeEan13,
          barcodeEngine: barcodeEngine,
          memoryMode: 'single-threaded-wasm'
        };
      }

      if (data.type === 'frame') {
        if (!ready) {
          return { type: 'error', error: 'Scanner worker not initialized' };
        }
        framesProcessed++;
        const luma = computeMeanLuma(data);
        const matches = [];

        if (
          barcodeEngine === 'zxing-wasm' &&
          zxingApi &&
          typeof zxingApi.readBarcodes === 'function' &&
          data.pixels &&
          data.width > 0 &&
          data.height > 0 &&
          data.pixels.length >= data.width * data.height * 4
        ) {
          const px =
            data.pixels instanceof Uint8ClampedArray
              ? data.pixels
              : new Uint8ClampedArray(data.pixels.buffer, data.pixels.byteOffset || 0, data.pixels.byteLength || data.pixels.length);
          const rawResults = await zxingApi.readBarcodes(
            { data: px, width: data.width, height: data.height },
            { formats: ['EAN-13', 'EAN-8', 'UPC-A'], tryHarder: true, maxNumberOfSymbols: 3 }
          );
          const seenCodes = new Set();
          (Array.isArray(rawResults) ? rawResults : []).forEach(function (res) {
            if (!res || !res.text) return;
            const norm = normalizeDecodedBarcode(res.text);
            if (!norm.valid || seenCodes.has(norm.code)) return;
            seenCodes.add(norm.code);
            matches.push({
              code: norm.code,
              codeType: 'barcode',
              format: norm.format,
              isJapaneseJan: norm.isJapaneseJan,
              source: 'zxing-wasm'
            });
          });
        }

        return {
          type: 'frame-result',
          timestamp: data.timestamp || Date.now(),
          framesProcessed: framesProcessed,
          luma: Math.round(luma),
          hint: classifyFrameHint(luma),
          barcodeEngine: barcodeEngine,
          matches: matches
        };
      }

      if (data.type === 'shutdown') {
        if (zxingApi && typeof zxingApi.purgeZXingModule === 'function') {
          try { zxingApi.purgeZXingModule(); } catch (e) {}
        }
        zxingApi = null;
        barcodeEngine = 'manual-only';
        wasmInstance = null;
        ready = false;
        framesProcessed = 0;
        return { type: 'stopped' };
      }

      return { type: 'error', error: 'Unknown worker message type: ' + String(data.type) };
    }

    return {
      handleMessage: handleMessage,
      isReady: function () { return ready; },
      getFramesProcessed: function () { return framesProcessed; },
      getBarcodeEngine: function () { return barcodeEngine; }
    };
  }

  // Bind Web Worker runtime loop only when executing inside a DedicatedWorkerGlobalScope
  if (
    workerGlobal &&
    typeof workerGlobal.postMessage === 'function' &&
    typeof workerGlobal.window === 'undefined' &&
    typeof module === 'undefined'
  ) {
    const core = createScannerWorkerCore();
    workerGlobal.onmessage = function (ev) {
      Promise.resolve(core.handleMessage(ev && ev.data))
        .then(function (reply) {
          if (reply) workerGlobal.postMessage(reply);
        })
        .catch(function (err) {
          workerGlobal.postMessage({
            type: 'error',
            error: err && err.message ? err.message : String(err)
          });
        });
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      createScannerWorkerCore: createScannerWorkerCore,
      computeMeanLuma: computeMeanLuma,
      classifyFrameHint: classifyFrameHint,
      normalizeDecodedBarcode: normalizeDecodedBarcode
    };
  }
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : null);
