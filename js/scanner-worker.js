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

  function parseOcrDictText(dictText) {
    const rawLines = String(dictText || '').split(/\r?\n/);
    const chars = [''];
    for (let i = 0; i < rawLines.length; i++) {
      const ch = rawLines[i].replace(/\r/g, '');
      if (ch.length > 0) chars.push(ch);
    }
    chars.push(' ');
    return chars;
  }

  function roundToMultiple32(val, minVal, maxVal) {
    const clamped = Math.max(minVal, Math.min(maxVal, val));
    return Math.max(32, Math.round(clamped / 32) * 32);
  }

  function bilinearSampleRgb(rgbaPixels, srcW, srcH, srcX, srcY) {
    const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(srcX)));
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(srcY)));
    const x1 = Math.min(srcW - 1, x0 + 1);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fx = srcX - x0;
    const fy = srcY - y0;
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    const i00 = (y0 * srcW + x0) * 4;
    const i10 = (y0 * srcW + x1) * 4;
    const i01 = (y1 * srcW + x0) * 4;
    const i11 = (y1 * srcW + x1) * 4;
    return [
      rgbaPixels[i00] * w00 + rgbaPixels[i10] * w10 + rgbaPixels[i01] * w01 + rgbaPixels[i11] * w11,
      rgbaPixels[i00 + 1] * w00 + rgbaPixels[i10 + 1] * w10 + rgbaPixels[i01 + 1] * w01 + rgbaPixels[i11 + 1] * w11,
      rgbaPixels[i00 + 2] * w00 + rgbaPixels[i10 + 2] * w10 + rgbaPixels[i01 + 2] * w01 + rgbaPixels[i11 + 2] * w11
    ];
  }

  function preprocessDetStrip(rgbaPixels, srcW, srcH, maxSide) {
    const limit = maxSide || 480;
    const scale = Math.min(1, limit / Math.max(srcW, srcH));
    const dstW = roundToMultiple32(srcW * scale, 32, limit);
    const dstH = roundToMultiple32(srcH * scale, 32, limit);
    const plane = dstW * dstH;
    const out = new Float32Array(3 * plane);
    const scaleX = srcW / dstW;
    const scaleY = srcH / dstH;
    const inv255 = 1 / 255;

    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, (y + 0.5) * scaleY - 0.5);
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, (x + 0.5) * scaleX - 0.5);
        const rgb = bilinearSampleRgb(rgbaPixels, srcW, srcH, Math.max(0, sx), Math.max(0, sy));
        const idx = y * dstW + x;
        // PaddleOCR det uses BGR channel order + ImageNet normalization
        out[idx] = (rgb[2] * inv255 - 0.485) / 0.229;
        out[plane + idx] = (rgb[1] * inv255 - 0.456) / 0.224;
        out[2 * plane + idx] = (rgb[0] * inv255 - 0.406) / 0.225;
      }
    }

    return {
      data: out,
      dims: [1, 3, dstH, dstW],
      dstW: dstW,
      dstH: dstH,
      scaleX: scaleX,
      scaleY: scaleY
    };
  }

  function extractDetBoxes(probMap, dstW, dstH, scaleX, scaleY, srcW, srcH, opts) {
    const cfg = opts || {};
    const thresh = cfg.thresh !== undefined ? cfg.thresh : 0.25;
    const boxThresh = cfg.boxThresh !== undefined ? cfg.boxThresh : 0.38;
    const unclipRatio = cfg.unclipRatio !== undefined ? cfg.unclipRatio : 1.6;
    const maxBoxes = cfg.maxBoxes || 16;

    const total = dstW * dstH;
    if (!probMap || probMap.length < total) return [];
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    const boxes = [];

    for (let i = 0; i < total; i++) {
      if (visited[i] || probMap[i] < thresh) continue;
      visited[i] = 1;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;

      let minX = dstW;
      let minY = dstH;
      let maxX = 0;
      let maxY = 0;
      let sumProb = 0;
      let count = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % dstW;
        const cy = (cur - cx) / dstW;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        sumProb += probMap[cur];
        count++;

        if (cx > 0 && !visited[cur - 1] && probMap[cur - 1] >= thresh) {
          visited[cur - 1] = 1;
          queue[tail++] = cur - 1;
        }
        if (cx + 1 < dstW && !visited[cur + 1] && probMap[cur + 1] >= thresh) {
          visited[cur + 1] = 1;
          queue[tail++] = cur + 1;
        }
        if (cy > 0 && !visited[cur - dstW] && probMap[cur - dstW] >= thresh) {
          visited[cur - dstW] = 1;
          queue[tail++] = cur - dstW;
        }
        if (cy + 1 < dstH && !visited[cur + dstW] && probMap[cur + dstW] >= thresh) {
          visited[cur + dstW] = 1;
          queue[tail++] = cur + dstW;
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const meanProb = sumProb / count;
      if (bw < 2 || bh < 2 || meanProb < boxThresh) continue;

      const padY = Math.max(2, Math.round((bw * bh * unclipRatio) / (2 * (bw + bh))));
      const padX = Math.max(padY, Math.round(bh * 0.35));
      const x1 = Math.max(0, Math.floor((minX - padX) * scaleX));
      const y1 = Math.max(0, Math.floor((minY - padY) * scaleY));
      const x2 = Math.min(srcW, Math.ceil((maxX + 1 + padX) * scaleX));
      const y2 = Math.min(srcH, Math.ceil((maxY + 1 + padY) * scaleY));
      const w = x2 - x1;
      const h = y2 - y1;
      if (w < 8 || h < 8) continue;

      boxes.push({ x: x1, y: y1, w: w, h: h, score: Number(meanProb.toFixed(4)) });
    }

    boxes.sort(function (a, b) {
      const cyDiff = (a.y + a.h / 2) - (b.y + b.h / 2);
      return Math.abs(cyDiff) > Math.max(a.h, b.h) * 0.5 ? cyDiff : (a.x - b.x);
    });
    return boxes.slice(0, maxBoxes);
  }

  function preprocessRecCrop(rgbaPixels, srcW, srcH, box, targetH, maxW) {
    const tH = targetH || 48;
    const mW = maxW || 320;
    const bx = Math.max(0, Math.min(srcW - 1, Math.floor(box.x)));
    const by = Math.max(0, Math.min(srcH - 1, Math.floor(box.y)));
    const bw = Math.max(1, Math.min(srcW - bx, Math.round(box.w)));
    const bh = Math.max(1, Math.min(srcH - by, Math.round(box.h)));

    const dstW = Math.min(mW, Math.max(8, Math.round(tH * (bw / bh))));
    const plane = dstW * tH;
    const out = new Float32Array(3 * plane);
    const scaleX = bw / dstW;
    const scaleY = bh / tH;
    const inv255 = 1 / 255;

    for (let y = 0; y < tH; y++) {
      const sy = by + Math.min(bh - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
      for (let x = 0; x < dstW; x++) {
        const sx = bx + Math.min(bw - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
        const rgb = bilinearSampleRgb(rgbaPixels, srcW, srcH, sx, sy);
        const idx = y * dstW + x;
        out[idx] = (rgb[2] * inv255 - 0.5) * 2;
        out[plane + idx] = (rgb[1] * inv255 - 0.5) * 2;
        out[2 * plane + idx] = (rgb[0] * inv255 - 0.5) * 2;
      }
    }

    return {
      data: out,
      dims: [1, 3, tH, dstW]
    };
  }

  function decodeCtcLogits(logits, seqLen, numClasses, charset) {
    if (!logits || seqLen <= 0 || numClasses <= 1) {
      return { text: '', score: 0 };
    }
    const chars = [];
    let prevIdx = 0;
    let sumProb = 0;
    let hits = 0;

    for (let t = 0; t < seqLen; t++) {
      const offset = t * numClasses;
      let bestIdx = 0;
      let bestVal = logits[offset];
      for (let c = 1; c < numClasses; c++) {
        const v = logits[offset + c];
        if (v > bestVal) {
          bestVal = v;
          bestIdx = c;
        }
      }
      if (bestIdx !== 0 && bestIdx !== prevIdx) {
        const ch = charset && charset[bestIdx] !== undefined ? charset[bestIdx] : '';
        if (ch) {
          chars.push(ch);
          sumProb += bestVal;
          hits++;
        }
      }
      prevIdx = bestIdx;
    }

    return {
      text: chars.join('').trim(),
      score: hits > 0 ? Number((sumProb / hits).toFixed(4)) : 0
    };
  }

  function disposeTensor(tensor) {
    if (tensor && typeof tensor.dispose === 'function') {
      try { tensor.dispose(); } catch (e) {}
    }
  }

  function preprocessCoverCrop(rgbaPixels, srcW, srcH, cropKind) {
    const dstSize = 256;
    const plane = dstSize * dstSize;
    const out = new Float32Array(3 * plane);
    const cropX = cropKind === 'right80' ? Math.round(srcW * 0.2) : 0;
    const cropW = Math.max(1, srcW - cropX);
    const cropH = cropKind === 'top75' ? Math.max(1, Math.round(srcH * 0.75)) : srcH;
    const scaleX = cropW / dstSize;
    const scaleY = cropH / dstSize;
    const inv255 = 1 / 255;

    for (let y = 0; y < dstSize; y++) {
      const sy = Math.min(srcH - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
      for (let x = 0; x < dstSize; x++) {
        const sx = Math.min(srcW - 1, cropX + Math.max(0, (x + 0.5) * scaleX - 0.5));
        const rgb = bilinearSampleRgb(rgbaPixels, srcW, srcH, sx, sy);
        const idx = y * dstSize + x;
        out[idx] = rgb[0] * inv255;
        out[plane + idx] = rgb[1] * inv255;
        out[2 * plane + idx] = rgb[2] * inv255;
      }
    }

    return {
      data: out,
      dims: [1, 3, dstSize, dstSize]
    };
  }

  function l2NormalizeAndQuantizeInt8(rawVec) {
    const len = rawVec && rawVec.length ? rawVec.length : 0;
    const out = new Int8Array(len);
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      sumSq += rawVec[i] * rawVec[i];
    }
    const norm = Math.sqrt(sumSq);
    if (norm <= 0) return out;
    const invNorm = 1 / norm;
    let maxAbs = 0;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(rawVec[i] * invNorm);
      if (a > maxAbs) maxAbs = a;
    }
    const scale = 127 / maxAbs;
    for (let i = 0; i < len; i++) {
      out[i] = Math.max(-127, Math.min(127, Math.round(rawVec[i] * invNorm * scale)));
    }
    return out;
  }

  function defaultLoadOrtFromBytes(jsBytes, wasmBytes) {
    if (!workerGlobal || typeof workerGlobal.importScripts !== 'function' || typeof Blob !== 'function' || !URL || typeof URL.createObjectURL !== 'function') {
      throw new Error('Web Worker importScripts/Blob unavailable for onnxruntime-web');
    }
    const jsBlobUrl = URL.createObjectURL(new Blob([jsBytes], { type: 'application/javascript' }));
    try {
      workerGlobal.importScripts(jsBlobUrl);
    } finally {
      try { URL.revokeObjectURL(jsBlobUrl); } catch (e) {}
    }
    if (!workerGlobal.ort || !workerGlobal.ort.InferenceSession || !workerGlobal.ort.Tensor) {
      throw new Error('onnxruntime-web failed to register inside worker');
    }
    const wasmBlobUrl = URL.createObjectURL(new Blob([wasmBytes], { type: 'application/wasm' }));
    const ortObj = workerGlobal.ort;
    ortObj.env.wasm.numThreads = 1;
    ortObj.env.wasm.simd = true;
    ortObj.env.wasm.proxy = false;
    ortObj.env.wasm.wasmPaths = {
      'ort-wasm-simd.wasm': wasmBlobUrl,
      'ort-wasm.wasm': wasmBlobUrl
    };
    return {
      ort: ortObj,
      revoke: function () {
        try { URL.revokeObjectURL(wasmBlobUrl); } catch (e) {}
      }
    };
  }

  function createScannerWorkerCore(coreOpts) {
    const opts = coreOpts || {};
    const loadZxingFromBytes =
      typeof opts.loadZxingFromBytes === 'function' ? opts.loadZxingFromBytes : defaultLoadZxingFromBytes;
    const loadOrtFromBytes =
      typeof opts.loadOrtFromBytes === 'function' ? opts.loadOrtFromBytes : defaultLoadOrtFromBytes;
    let wasmInstance = null;
    let zxingApi = null;
    let barcodeEngine = 'manual-only';
    let ortRuntime = null;
    let ortRevokeFn = null;
    let detSession = null;
    let recSession = null;
    let ocrCharset = null;
    let ocrEngine = 'none';
    let ocrReady = false;
    let coverSession = null;
    let coverEngine = 'none';
    let coverReady = false;
    let ready = false;
    let framesProcessed = 0;

    function revokeOrtIfUnused() {
      if (!detSession && !recSession && !coverSession) {
        if (typeof ortRevokeFn === 'function') {
          ortRevokeFn();
        }
        ortRevokeFn = null;
        ortRuntime = null;
      }
    }

    async function ensureOrtRuntime(ortJs, ortWasm) {
      if (ortRuntime) return ortRuntime;
      const loadedOrt = await loadOrtFromBytes(ortJs, ortWasm);
      const ortObj = loadedOrt && loadedOrt.ort ? loadedOrt.ort : loadedOrt;
      if (!ortObj || !ortObj.InferenceSession || typeof ortObj.InferenceSession.create !== 'function') {
        throw new Error('Invalid ONNX Runtime exports');
      }
      ortRuntime = ortObj;
      ortRevokeFn = loadedOrt && typeof loadedOrt.revoke === 'function' ? loadedOrt.revoke : null;
      return ortRuntime;
    }

    async function releaseOcrState(keepOrt) {
      if (detSession && typeof detSession.release === 'function') {
        try { await detSession.release(); } catch (e) {}
      }
      if (recSession && typeof recSession.release === 'function') {
        try { await recSession.release(); } catch (e) {}
      }
      detSession = null;
      recSession = null;
      ocrCharset = null;
      ocrEngine = 'none';
      ocrReady = false;
      if (!keepOrt) revokeOrtIfUnused();
    }

    async function releaseCoverState(keepOrt) {
      if (coverSession && typeof coverSession.release === 'function') {
        try { await coverSession.release(); } catch (e) {}
      }
      coverSession = null;
      coverEngine = 'none';
      coverReady = false;
      if (!keepOrt) revokeOrtIfUnused();
    }

    async function runOcrOnFrame(px, width, height) {
      const t0 = Date.now();
      const prep = preprocessDetStrip(px, width, height, 640);
      const detInName = detSession.inputNames[0];
      const detOutName = detSession.outputNames[0];
      const detTensor = new ortRuntime.Tensor('float32', prep.data, prep.dims);
      let detOutputs = null;
      let boxes = [];
      let detMaxProb = 0;

      try {
        detOutputs = await detSession.run({ [detInName]: detTensor });
        const probTensor = detOutputs[detOutName];
        if (probTensor && probTensor.data) {
          const pData = probTensor.data;
          for (let pi = 0; pi < pData.length; pi++) {
            if (pData[pi] > detMaxProb) detMaxProb = pData[pi];
          }
          boxes = extractDetBoxes(pData, prep.dstW, prep.dstH, prep.scaleX, prep.scaleY, width, height);
        }
      } finally {
        disposeTensor(detTensor);
        if (detOutputs) {
          Object.keys(detOutputs).forEach(function (k) { disposeTensor(detOutputs[k]); });
        }
      }

      const recInName = recSession.inputNames[0];
      const recOutName = recSession.outputNames[0];
      const ocrBoxes = [];

      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const recPrep = preprocessRecCrop(px, width, height, box, 48, 640);
        const recTensor = new ortRuntime.Tensor('float32', recPrep.data, recPrep.dims);
        let recOutputs = null;
        try {
          recOutputs = await recSession.run({ [recInName]: recTensor });
          const outTensor = recOutputs[recOutName];
          if (outTensor && outTensor.data) {
            const seqLen = outTensor.dims[1];
            const numClasses = outTensor.dims[2];
            const decoded = decodeCtcLogits(outTensor.data, seqLen, numClasses, ocrCharset);
            if (decoded.text) {
              ocrBoxes.push({ text: decoded.text, score: decoded.score, box: box });
            }
          }
        } finally {
          disposeTensor(recTensor);
          if (recOutputs) {
            Object.keys(recOutputs).forEach(function (k) { disposeTensor(recOutputs[k]); });
          }
        }
      }

      return {
        ocrBoxes: ocrBoxes,
        ocrDebug: {
          detW: prep.dstW,
          detH: prep.dstH,
          detMaxProb: Number(detMaxProb.toFixed(3)),
          rawBoxCount: boxes.length,
          recBoxCount: ocrBoxes.length,
          ms: Date.now() - t0
        }
      };
    }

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

      if (data.type === 'init-ocr') {
        if (!ready) {
          return { type: 'error', error: 'Scanner worker not initialized before init-ocr' };
        }
        const ortJs = toUint8Copy(data.ortJsBytes);
        const ortWasm = toUint8Copy(data.ortWasmBytes);
        const detBytes = toUint8Copy(data.detModelBytes);
        const recBytes = toUint8Copy(data.recModelBytes);
        if (!ortJs || !ortWasm || !detBytes || !recBytes || typeof data.dictText !== 'string') {
          return { type: 'error', error: 'Missing required PP-OCRv4 or ONNX Runtime bytes' };
        }
        try {
          await releaseOcrState();
          const ortObj = await ensureOrtRuntime(ortJs, ortWasm);
          detSession = await ortObj.InferenceSession.create(detBytes, { executionProviders: ['wasm'] });
          recSession = await ortObj.InferenceSession.create(recBytes, { executionProviders: ['wasm'] });
          ocrCharset = parseOcrDictText(data.dictText);
          ocrEngine = 'ppocr-v4-onnx';
          ocrReady = true;
          return {
            type: 'ocr-ready',
            ocrEngine: ocrEngine,
            provider: 'wasm',
            dictSize: ocrCharset.length
          };
        } catch (ocrErr) {
          await releaseOcrState();
          return {
            type: 'error',
            error: 'Failed to initialize catno-ocr: ' + (ocrErr && ocrErr.message ? ocrErr.message : String(ocrErr))
          };
        }
      }

      if (data.type === 'init-cover') {
        if (!ready) {
          return { type: 'error', error: 'Scanner worker not initialized before init-cover' };
        }
        const ortJs = toUint8Copy(data.ortJsBytes);
        const ortWasm = toUint8Copy(data.ortWasmBytes);
        const coverBytes = toUint8Copy(data.coverModelBytes);
        if ((!ortRuntime && (!ortJs || !ortWasm)) || !coverBytes || coverBytes.byteLength === 0) {
          return { type: 'error', error: 'Missing required MobileCLIP or ONNX Runtime bytes' };
        }
        try {
          await releaseCoverState(true);
          const ortObj = await ensureOrtRuntime(ortJs, ortWasm);
          coverSession = await ortObj.InferenceSession.create(coverBytes, { executionProviders: ['wasm'] });
          coverEngine = 'mobileclip-s0-fp16';
          coverReady = true;
          return {
            type: 'cover-ready',
            coverEngine: coverEngine,
            provider: 'wasm'
          };
        } catch (covErr) {
          await releaseCoverState();
          return {
            type: 'error',
            error: 'Failed to initialize cover-embed: ' + (covErr && covErr.message ? covErr.message : String(covErr))
          };
        }
      }

      if (data.type === 'embed-cover') {
        if (!ready || !coverReady || !coverSession) {
          return { type: 'error', error: 'Cover embedder not initialized' };
        }
        if (!data.pixels || !(data.width > 0) || !(data.height > 0) || data.pixels.length < data.width * data.height * 4) {
          return { type: 'error', error: 'Invalid RGBA frame buffer for cover embedding' };
        }
        const t0 = Date.now();
        const px = data.pixels instanceof Uint8ClampedArray
          ? data.pixels
          : new Uint8ClampedArray(data.pixels.buffer, data.pixels.byteOffset || 0, data.pixels.byteLength || data.pixels.length);
        const crops = Array.isArray(data.crops) && data.crops.length > 0 ? data.crops : ['full'];
        const inName = coverSession.inputNames[0];
        const outName = coverSession.outputNames[0];
        const vectors = {};
        let dims = 0;

        for (let i = 0; i < crops.length; i++) {
          const cropKind = crops[i];
          const prep = preprocessCoverCrop(px, data.width, data.height, cropKind);
          const tensor = new ortRuntime.Tensor('float32', prep.data, prep.dims);
          let outputs = null;
          try {
            outputs = await coverSession.run({ [inName]: tensor });
            const outTensor = outputs[outName];
            const q = l2NormalizeAndQuantizeInt8(outTensor && outTensor.data);
            vectors[cropKind] = q;
            dims = q.length;
          } finally {
            disposeTensor(tensor);
            if (outputs) {
              Object.keys(outputs).forEach(function (k) { disposeTensor(outputs[k]); });
            }
          }
        }

        return {
          type: 'cover-embedded',
          requestId: data.requestId || 0,
          vectors: vectors,
          dims: dims,
          ms: Date.now() - t0
        };
      }

      if (data.type === 'frame') {
        if (!ready) {
          return { type: 'error', error: 'Scanner worker not initialized' };
        }
        framesProcessed++;
        const luma = computeMeanLuma(data);
        const mode = data.mode === 'spine' ? 'spine' : 'barcode';
        const matches = [];
        let ocrBoxes = [];
        let ocrDebug = null;

        const hasValidPixels =
          data.pixels &&
          data.width > 0 &&
          data.height > 0 &&
          data.pixels.length >= data.width * data.height * 4;

        if (mode === 'spine') {
          if (ocrReady && detSession && recSession && hasValidPixels) {
            const px = data.pixels instanceof Uint8ClampedArray
              ? data.pixels
              : new Uint8ClampedArray(data.pixels.buffer, data.pixels.byteOffset || 0, data.pixels.byteLength || data.pixels.length);
            const ocrRes = await runOcrOnFrame(px, data.width, data.height);
            ocrBoxes = ocrRes.ocrBoxes;
            ocrDebug = ocrRes.ocrDebug;
          }
        } else if (
          barcodeEngine === 'zxing-wasm' &&
          zxingApi &&
          typeof zxingApi.readBarcodes === 'function' &&
          hasValidPixels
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
          mode: mode,
          barcodeEngine: barcodeEngine,
          ocrEngine: ocrEngine,
          matches: matches,
          ocrBoxes: ocrBoxes,
          ocrDebug: ocrDebug
        };
      }

      if (data.type === 'shutdown') {
        await releaseOcrState();
        await releaseCoverState();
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
      isOcrReady: function () { return ocrReady; },
      isCoverReady: function () { return coverReady; },
      getFramesProcessed: function () { return framesProcessed; },
      getBarcodeEngine: function () { return barcodeEngine; },
      getOcrEngine: function () { return ocrEngine; },
      getCoverEngine: function () { return coverEngine; }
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
      normalizeDecodedBarcode: normalizeDecodedBarcode,
      parseOcrDictText: parseOcrDictText,
      preprocessDetStrip: preprocessDetStrip,
      extractDetBoxes: extractDetBoxes,
      preprocessRecCrop: preprocessRecCrop,
      decodeCtcLogits: decodeCtcLogits,
      preprocessCoverCrop: preprocessCoverCrop,
      l2NormalizeAndQuantizeInt8: l2NormalizeAndQuantizeInt8
    };
  }
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : null);
