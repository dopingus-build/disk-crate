'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  dbMod, scannerManagerMod, scannerDecodersMod, scannerWorkerMod,
  DECODERS_PATH, MANAGER_PATH, UI_PATH,
  makeMockCacheStorage, makeMemoryStorage
} = require('./helpers/scanner-harness.js');

describe('Stage 3b Tier 2 Spine Catalog OCR (Decoders, DependsOn, Asset Builder, ONNX Worker & Viewfinder UI)', () => {
  it('extracts all 4 spine catalog formats, stitches 2-line & spaced tokens, repairs confusables, filters boilerplate, and reaches consensus', () => {
    // 1) normalizeScannedCode disambiguates Western numeric catalog codes vs barcodes and supports forceCodeType
    assert.deepEqual(scannerDecodersMod.normalizeScannedCode('07599-24200-2').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('479 456-2').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4547366611397', { forceCodeType: 'catno' }).codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4547366611397').codeType, 'barcode');

    // 2) extractSpineCatalogCandidates across Japanese, 2-line stacked, spaced Western, hyphenated Western, indie, & confusable OCR
    assert.deepEqual(scannerDecodersMod.extractSpineCatalogCandidates(null), []);
    assert.deepEqual(scannerDecodersMod.extractSpineCatalogCandidates([null, { text: 'COMPACT DISC ¥3,300' }, { text: '2026.11.29' }, { text: '2024' }]), []);

    const jpSingle = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'JASRAC', score: 0.99, box: { x: 4, y: 4, w: 60, h: 16 } },
      { text: 'LACM-24156', score: 0.94, box: { x: 100, y: 10, w: 120, h: 24 } },
      { text: 'AKCY-58074/B', score: 0.89, box: { x: 240, y: 10, w: 140, h: 24 } }
    ]);
    assert.equal(jpSingle[0].code, 'LACM-24156');
    assert.equal(jpSingle[0].tier, 'jp');
    assert.ok(jpSingle.some((c) => c.code === 'AKCY-58074/B'));

    const twoLine = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: '5RCL', score: 0.91, box: { x: 40, y: 10, w: 80, h: 24 } },
      { text: '13050', score: 0.93, box: { x: 42, y: 40, w: 82, h: 24 } }
    ]);
    assert.equal(twoLine[0].code, 'SRCL-13050');
    assert.equal(twoLine[0].stitched, 'vertical');

    const twoLineTilde = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'CPCA', score: 0.88, box: { x: 10, y: 10, w: 60, h: 20 } },
      { text: '1O43～4', score: 0.9, box: { x: 12, y: 34, w: 72, h: 20 } }
    ]);
    assert.equal(twoLineTilde[0].code, 'CPCA-1043~4');

    const confusableJp = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'LACM-24I56', score: 0.86 }
    ]);
    assert.equal(confusableJp[0].code, 'LACM-24156');

    const spacedWest = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'CDP', score: 0.9, box: { x: 10, y: 20, w: 40, h: 20 } },
      { text: '7', score: 0.92, box: { x: 60, y: 20, w: 15, h: 20 } },
      { text: '46447', score: 0.94, box: { x: 85, y: 20, w: 55, h: 20 } },
      { text: '2', score: 0.91, box: { x: 150, y: 20, w: 14, h: 20 } }
    ]);
    assert.equal(spacedWest[0].code, 'CDP 7 46447 2');
    assert.equal(spacedWest[0].tier, 'western');

    const numWest = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: '07599-24200-2', score: 0.89 },
      { text: '4547-366611397', score: 0.95 } // valid GS1 barcode with non-catalog hyphenation skipped
    ]);
    assert.equal(numWest.length, 1);
    assert.equal(numWest[0].code, '07599-24200-2');

    const doujin = scannerDecodersMod.extractSpineCatalogCandidates([
      { text: 'M3-2024', score: 0.85 },
      { text: 'STCD0012', score: 0.84 },
      { text: 'MADE-99', score: 0.99 } // boilerplate MADE skipped
    ]);
    assert.ok(doujin.some((c) => c.code === 'M3-2024' && c.tier === 'indie'));
    assert.ok(doujin.some((c) => c.code === 'STCD0012' && c.tier === 'indie'));
    assert.equal(doujin.some((c) => c.code === 'MADE-99'), false);

    // 3) createSpineConsensusBuffer: empty frames, 1-frame instant local hit, 2-frame consensus, window expiry, maxHistory & clear
    const cons = scannerDecodersMod.createSpineConsensusBuffer({ windowMs: 1500, minFrames: 2, minScore: 0.72, maxHistory: 3 });
    assert.deepEqual(cons.pushFrame([], 100), { confirmed: null, tentative: null });

    const f1 = cons.pushFrame([{ code: 'LACM-24156', tier: 'jp', score: 0.85 }], 1000, () => ({ status: 'unknown' }));
    assert.equal(f1.confirmed, null);
    assert.deepEqual(f1.tentative, { code: 'LACM-24156', score: 0.85, hits: 1 });

    // Local fast-path hits immediately in 1 frame
    const localHit = cons.pushFrame(
      [{ code: 'CPCA-1043~4', tier: 'jp', score: 0.65 }],
      1100,
      (code) => (code === 'CPCA-1043~4' ? { status: 'hunt', hunt: { id: 'cd-02' } } : { status: 'unknown' })
    );
    assert.equal(localHit.confirmed.code, 'CPCA-1043~4');
    assert.equal(localHit.confirmed.reason, 'local-match');

    // Fill maxHistory and verify window expiry + 2-frame unknown consensus
    cons.pushFrame([{ code: 'AAA-111', tier: 'jp', score: 0.8 }], 100);
    cons.pushFrame([{ code: 'BBB-222', tier: 'jp', score: 0.8 }], 200);
    cons.pushFrame([{ code: 'CCC-333', tier: 'jp', score: 0.8 }], 300);
    cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.8 }], 400);
    assert.equal(cons.getHistorySize(), 3);
    const expired = cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.9 }], 3000);
    assert.equal(expired.confirmed, null);
    assert.equal(expired.tentative.hits, 1);
    const secondHit = cons.pushFrame([{ code: 'DDD-444', tier: 'jp', score: 0.9 }], 3300);
    assert.equal(secondHit.confirmed.code, 'DDD-444');
    assert.equal(secondHit.confirmed.reason, 'consensus');
    cons.clear();
    assert.equal(cons.getHistorySize(), 0);
  });

  it('validates & resolves manifest dependsOn packs, extracts onnx-runtime + catno-ocr packs, and runs CLI flags', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractOnnxRuntimePack,
      extractCatnoOcrPack,
      sha256HexSync,
      runCli
    } = await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');
    const shellWasm = buildEngineShellWasmBytes();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-ocr-pack-'));
    try {
      // Fake ORT tarball + fake PP-OCR dir
      const ortPkg = path.join(tmpDir, 'ortpkg', 'package', 'dist');
      fs.mkdirSync(ortPkg, { recursive: true });
      const ortJsBuf = Buffer.from('self.ort={env:{wasm:{}},Tensor:function(){},InferenceSession:{create:async()=>({})}};', 'utf8');
      fs.writeFileSync(path.join(ortPkg, 'ort.wasm.min.js'), ortJsBuf);
      fs.writeFileSync(path.join(ortPkg, 'ort-wasm-simd.wasm'), shellWasm);
      const ortTgzPath = path.join(tmpDir, 'ort.tgz');
      cp.execFileSync('tar', ['-czf', ortTgzPath, '-C', path.join(tmpDir, 'ortpkg'), 'package']);
      const ortTgzSha = sha256HexSync(fs.readFileSync(ortTgzPath));

      const ocrDir = path.join(tmpDir, 'ocrfiles');
      fs.mkdirSync(ocrDir, { recursive: true });
      const detBuf = Buffer.from('det-onnx');
      const recBuf = Buffer.from('rec-onnx');
      const dictBuf = Buffer.from('0\nA\n-\n \n', 'utf8');
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), detBuf);
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), recBuf);
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), dictBuf);

      const ortPack = await extractOnnxRuntimePack({ tarballPath: ortTgzPath, expectedTarballSha256: ortTgzSha, verifyFileDigests: false });
      const ocrPack = await extractCatnoOcrPack({ ocrDir, verifyFileDigests: false });
      assert.equal(ortPack.files.length, 2);
      assert.equal(ocrPack.files.length, 3);

      // Digest mismatch & network/missing-fetch rejection in extractCatnoOcrPack + partial manifest
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: null }),
        /No fetch implementation/i
      );
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: async () => ({ ok: false, status: 502 }) }),
        /HTTP?.*502|Failed to fetch/i
      );
      await assert.rejects(
        () => extractCatnoOcrPack({ fetchImpl: async () => new Response(Buffer.from('tampered'), { status: 200 }) }),
        /SHA-256 mismatch/i
      );
      const mfOrtOnly = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack });
      assert.equal(mfOrtOnly.packs.some((p) => p.id === 'onnx-runtime'), true);
      assert.equal(mfOrtOnly.packs.find((p) => p.id === 'catno-ocr').available, false);

      const mfV3 = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack, catnoOcrPack: ocrPack });
      assert.equal(mfV3.releaseTag, 'scanner-assets-v3');
      assert.deepEqual(scannerManagerMod.validateManifest(mfV3), { valid: true, errors: [] });

      // CLI with --include-catno-ocr --ort-tgz --ocr-dir
      const cliOut = path.join(tmpDir, 'cliout');
      await runCli(
        ['--out', cliOut, '--include-catno-ocr', '--ort-tgz', ortTgzPath, '--ocr-dir', ocrDir],
        { expectedOrtTarballSha256: ortTgzSha, verifyFileDigests: false }
      );
      assert.equal(fs.existsSync(path.join(cliOut, 'onnx-runtime', 'ort.wasm.min.js')), true);
      assert.equal(fs.existsSync(path.join(cliOut, 'catno-ocr', 'en_dict.txt')), true);

      // validateManifest dependsOn error paths
      const badDeps = [
        Object.assign({}, mfV3, { packs: [mfV3.packs[0], Object.assign({}, mfV3.packs[2], { dependsOn: 'bad' })] }),
        Object.assign({}, mfV3, { packs: [mfV3.packs[0], Object.assign({}, mfV3.packs[2], { dependsOn: ['BAD ID', mfV3.packs[2].id, 'missing-dep'] })] })
      ];
      badDeps.forEach((bm) => assert.equal(scannerManagerMod.validateManifest(bm).valid, false));

      // Manager dependency-aware getPackStatus & downloadPack
      const fileUrlMap = new Map([
        ['https://cdn.example/scanner-assets/v1/manifest.json', Buffer.from(JSON.stringify(mfV3))],
        ['https://cdn.example/scanner-assets/v1/engine-shell.wasm', Buffer.from(shellWasm)]
      ]);
      ortPack.files.concat(ocrPack.files).forEach((f) => fileUrlMap.set('https://cdn.example/scanner-assets/v1/' + f.path, f.data));

      const cacheStore = makeMockCacheStorage();
      let ortFetches = 0;
      const mgr = scannerManagerMod.createScannerManager({
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: cacheStore,
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          if (String(u).includes('onnx-runtime/')) ortFetches++;
          const b = fileUrlMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('no', { status: 404 });
        }
      });

      const stBefore = await mgr.getPackStatus(mfV3, { nativeEan13: true });
      const ocrBefore = stBefore.packs.find((p) => p.id === 'catno-ocr');
      assert.equal(ocrBefore.dependenciesInstalled, false);
      assert.equal(ocrBefore.effectiveBytes, ocrBefore.totalBytes + stBefore.packs.find((p) => p.id === 'onnx-runtime').totalBytes);

      const dlBoth = await mgr.downloadPack('catno-ocr', mfV3);
      assert.equal(dlBoth.ok, true);
      assert.equal(ortFetches, 2);

      // Re-downloading catno-ocr after deleting only catno-ocr skips already-cached onnx-runtime!
      await mgr.deletePack('catno-ocr', mfV3);
      const stMid = await mgr.getPackStatus(mfV3, { nativeEan13: true });
      const ocrMid = stMid.packs.find((p) => p.id === 'catno-ocr');
      assert.equal(ocrMid.dependenciesInstalled, true);
      assert.equal(ocrMid.effectiveBytes, ocrMid.totalBytes);
      const dlOnlyOcr = await mgr.downloadPack('catno-ocr', mfV3);
      assert.equal(dlOnlyOcr.ok, true);
      assert.equal(ortFetches, 2);

      // Unavailable dependency error guard
      const mfUnavailDep = Object.assign({}, mfV3, {
        packs: [
          mfV3.packs.find((p) => p.id === 'onnx-runtime'),
          Object.assign({}, mfV3.packs.find((p) => p.id === 'catno-ocr'), { dependsOn: ['cover-embed'] }),
          mfV3.packs.find((p) => p.id === 'cover-embed')
        ]
      });
      mfUnavailDep.packs[0] = Object.assign({}, mfUnavailDep.packs[0], { available: false });
      const failDepDl = await mgr.downloadPack('catno-ocr', mfUnavailDep);
      assert.equal(failDepDl.ok, false);
      assert.ok(failDepDl.error.includes('dependency'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises scanner-worker.js OCR preprocessing, DBNet BFS, CTC decoding, init-ocr, tensor disposal, and shutdown cleanup', async () => {
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();

    // 1) Pure helpers
    const charset = scannerWorkerMod.parseOcrDictText('0\n1\nL\nA\nC\nM\n-\n \n');
    assert.equal(charset[0], '');
    assert.equal(charset[charset.length - 2], ' ');

    const blankImg = new Uint8ClampedArray(120 * 40 * 4).fill(255);
    const prepDet = scannerWorkerMod.preprocessDetStrip(blankImg, 120, 40, 480);
    assert.deepEqual(prepDet.dims, [1, 3, 32, 128]);

    // DBNet BFS: one strong valid box (12x8 in 64x32 map) + one weak low-score box + empty check
    assert.deepEqual(scannerWorkerMod.extractDetBoxes(null, 32, 32, 1, 1, 32, 32), []);
    const probMap = new Float32Array(64 * 32);
    for (let y = 8; y < 16; y++) {
      for (let x = 10; x < 34; x++) probMap[y * 64 + x] = 0.85;
    }
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) probMap[y * 64 + x] = 0.35; // mean < boxThresh 0.5 -> rejected
    }
    const boxes = scannerWorkerMod.extractDetBoxes(probMap, 64, 32, 2, 2, 128, 64, { maxBoxes: 4 });
    assert.equal(boxes.length, 1);
    assert.ok(boxes[0].w > 20 && boxes[0].h > 10);

    const recCrop = scannerWorkerMod.preprocessRecCrop(blankImg, 120, 40, { x: 4, y: 4, w: 40, h: 16 }, 48, 320);
    assert.equal(recCrop.dims[2], 48);

    // CTC decode collapsing repeated indices & skipping blank 0
    assert.deepEqual(scannerWorkerMod.decodeCtcLogits(null, 0, 5, charset), { text: '', score: 0 });
    const numCls = 9;
    const logits = new Float32Array(4 * numCls);
    logits[0 * numCls + 3] = 0.95; // L
    logits[1 * numCls + 3] = 0.92; // L repeated -> collapsed
    logits[2 * numCls + 0] = 0.99; // blank
    logits[3 * numCls + 4] = 0.85; // A
    const decoded = scannerWorkerMod.decodeCtcLogits(logits, 4, numCls, ['', '0', '1', 'L', 'A', 'C', 'M', '-', ' ']);
    assert.equal(decoded.text, 'LA');

    // 2) Worker lifecycle: uninit init-ocr, missing bytes, bad ORT exports, frame spine inference with dispose verification, thrown run() still disposes, shutdown releases sessions
    let disposedCount = 0;
    let releasedCount = 0;
    let revokedCount = 0;
    let throwOnRec = false;

    const core = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => ({
        ort: {
          Tensor: class FakeTensor {
            constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
            dispose() { disposedCount++; }
          },
          InferenceSession: {
            create: async (bytes) => {
              const isDet = bytes[0] === 1;
              return {
                inputNames: ['x'],
                outputNames: [isDet ? 'sigmoid_0.tmp_0' : 'softmax_2.tmp_0'],
                async run() {
                  if (isDet) {
                    const map = new Float32Array(64 * 32);
                    for (let y = 8; y < 18; y++) for (let x = 8; x < 48; x++) map[y * 64 + x] = 0.9;
                    return { 'sigmoid_0.tmp_0': { data: map, dims: [1, 1, 32, 64], dispose() { disposedCount++; } } };
                  }
                  if (throwOnRec) throw new Error('rec boom');
                  const recData = new Float32Array(3 * numCls);
                  recData[0 * numCls + 3] = 0.95; // L
                  recData[1 * numCls + 4] = 0.93; // A
                  recData[2 * numCls + 7] = 0.91; // -
                  return { 'softmax_2.tmp_0': { data: recData, dims: [1, 3, numCls], dispose() { disposedCount++; } } };
                },
                async release() { releasedCount++; }
              };
            }
          }
        },
        revoke() { revokedCount++; }
      })
    });

    assert.equal((await core.handleMessage({ type: 'init-ocr' })).type, 'error');
    assert.equal((await core.handleMessage({ type: 'init', wasmBytes: shellWasm })).type, 'ready');
    assert.equal((await core.handleMessage({ type: 'init-ocr' })).type, 'error');

    const ocrInitRes = await core.handleMessage({
      type: 'init-ocr',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: shellWasm,
      detModelBytes: new Uint8Array([1]),
      recModelBytes: new Uint8Array([2]),
      dictText: '0\n1\nL\nA\nC\nM\n-\n'
    });
    assert.equal(ocrInitRes.type, 'ocr-ready');
    assert.equal(core.isOcrReady(), true);
    assert.equal(core.getOcrEngine(), 'ppocr-v4-onnx');

    const spineFrame = await core.handleMessage({
      type: 'frame',
      mode: 'spine',
      width: 64,
      height: 32,
      pixels: new Uint8ClampedArray(64 * 32 * 4).fill(240),
      sampleLuma: 140
    });
    assert.equal(spineFrame.mode, 'spine');
    assert.equal(spineFrame.ocrBoxes[0].text, 'LA-');
    assert.ok(spineFrame.ocrDebug && spineFrame.ocrDebug.rawBoxCount === 1 && spineFrame.ocrDebug.recBoxCount === 1);
    assert.ok(spineFrame.ocrDebug.detMaxProb >= 0);
    assert.equal(disposedCount, 4); // det in+out, rec in+out

    // Error during recSession.run still disposes input tensor
    throwOnRec = true;
    await assert.rejects(
      () => core.handleMessage({ type: 'frame', mode: 'spine', width: 64, height: 32, pixels: new Uint8ClampedArray(64 * 32 * 4).fill(240) }),
      /rec boom/
    );
    assert.equal(disposedCount, 7);

    // Bad ORT export + default loadOrtFromBytes guard
    const badOrtCore = scannerWorkerMod.createScannerWorkerCore({ loadOrtFromBytes: async () => ({}) });
    await badOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    assert.equal((await badOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    })).type, 'error');
    const defOrtCore = scannerWorkerMod.createScannerWorkerCore();
    await defOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    assert.equal((await defOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    })).type, 'error');

    await core.handleMessage({ type: 'shutdown' });
    assert.equal(releasedCount, 2);
    assert.equal(revokedCount, 1);
    assert.equal(core.isOcrReady(), false);
  });

  it('drives scanner-ui.js Barcode/Spine mode toggle, 1-tap opt-in, vertical flip, 2-frame consensus -> Spotlight without Batch enqueue', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest, extractOnnxRuntimePack, extractCatnoOcrPack, sha256HexSync } =
      await import('../scripts/build-scanner-assets.mjs');
    const cp = require('node:child_process');
    const shellWasm = buildEngineShellWasmBytes();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-spine-ui-'));
    try {
      const ortPkg = path.join(tmpDir, 'ortpkg', 'package', 'dist');
      fs.mkdirSync(ortPkg, { recursive: true });
      const ortJs = Buffer.from('self.ort={};', 'utf8');
      fs.writeFileSync(path.join(ortPkg, 'ort.wasm.min.js'), ortJs);
      fs.writeFileSync(path.join(ortPkg, 'ort-wasm-simd.wasm'), shellWasm);
      const ortTgz = path.join(tmpDir, 'ort.tgz');
      cp.execFileSync('tar', ['-czf', ortTgz, '-C', path.join(tmpDir, 'ortpkg'), 'package']);

      const ocrDir = path.join(tmpDir, 'ocr');
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), Buffer.from('det'));
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), Buffer.from('rec'));
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), Buffer.from('A\nB\n', 'utf8'));

      const ortPack = await extractOnnxRuntimePack({ tarballPath: ortTgz, expectedTarballSha256: sha256HexSync(fs.readFileSync(ortTgz)), verifyFileDigests: false });
      const ocrPack = await extractCatnoOcrPack({ ocrDir, verifyFileDigests: false });
      const mfV3 = buildScannerManifest(shellWasm, { onnxRuntimePack: ortPack, catnoOcrPack: ocrPack });

      const assetMap = new Map([
        ['https://cdn.example/scanner-assets/v1/manifest.json', Buffer.from(JSON.stringify(mfV3))],
        ['https://cdn.example/scanner-assets/v1/engine-shell.wasm', Buffer.from(shellWasm)]
      ]);
      ortPack.files.concat(ocrPack.files).forEach((f) => assetMap.set('https://cdn.example/scanner-assets/v1/' + f.path, f.data));

      function makeEl(id) {
        const classes = new Set();
        const attrs = {};
        const listeners = new Map();
        const el = {
          id, tagName: 'DIV', value: '', textContent: '', innerHTML: '', disabled: false,
          width: 0, height: 0, readyState: 2, videoWidth: 1280, videoHeight: 720,
          style: {},
          classList: {
            add: (...c) => c.forEach((k) => classes.add(k)),
            remove: (...c) => c.forEach((k) => classes.delete(k)),
            toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
            contains: (c) => classes.has(c)
          },
          setAttribute: (k, v) => { attrs[k] = String(v); },
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          addEventListener: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
          },
          async trigger(ev, evObj) {
            for (const fn of (listeners.get(ev) || [])) await fn(evObj || { target: el });
          },
          querySelector: () => null,
          getContext: () => ({
            save() {}, translate() {}, rotate() {}, restore() {}, drawImage() {},
            getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) })
          })
        };
        return el;
      }

      const domMap = new Map();
      [
        'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
        'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerCancelGateBtn',
        'closeScannerModalBtn', 'scannerOpenManagerBtn', 'scannerViewManagerBtn', 'scannerBackToScanBtn',
        'scannerVideo', 'scannerCanvas', 'scannerReticle', 'scannerReticleLabel', 'scannerLightHint',
        'scannerCodePill', 'scannerLivePill', 'scannerHudStatus', 'scannerFrameCounter', 'scannerManualResult',
        'scannerManualInput', 'scannerManualSubmitBtn', 'scannerManagerPacksList', 'scannerPreDownloadAllBtn',
        'scannerWipeBtn', 'scannerCacheFootprint', 'scannerCapsText', 'scannerBatchToggleBtn',
        'scannerSoundToggleBtn', 'scannerGuideToggleBtn', 'scannerBatchTray', 'scannerBatchList',
        'scannerBatchSummary', 'scannerBatchCommitBtn', 'scannerCommitBatchBtn', 'scannerClearBatchBtn',
        'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerTorchBtn', 'scannerSwitchCamBtn',
        'scannerStartCamBtn', 'scannerCamError', 'scannerCamErrorRow',
        'scannerModeBarcodeBtn', 'scannerModeSpineBtn', 'scannerSpineOrientBtn',
        'scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', 'scannerCancelSpineOcrBtn',
        'scannerSpineLiveBar', 'scannerSpineLiveText', 'scannerDebugToggleBtn', 'scannerDebugPanel',
        'scannerDebugCanvas', 'scannerDebugText',
        'scannerViewfinderWrap', 'scannerZoomBtn', 'scannerZoomBar', 'scannerZoomOutBtn',
        'scannerZoomSlider', 'scannerZoomInBtn', 'scannerZoomValue',
        'scannerPauseOverlay', 'scannerPauseText', 'scannerResumeCamBtn',
        'scannerCoverCollapsedBar', 'scannerRetakeCoverBtn', 'scannerCollapsedToBarcodeBtn', 'scannerCollapsedToSpineBtn',
        'scannerResumeScanBtn'
      ].forEach((id) => domMap.set(id, makeEl(id)));

      const dbgDrawCalls = [];
      domMap.get('scannerDebugCanvas').getContext = () => ({
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (_id, x, y) => { dbgDrawCalls.push({ op: 'putImageData', x, y }); },
        strokeRect: (x, y, w, h) => { dbgDrawCalls.push({ op: 'strokeRect', x, y, w, h }); },
        fillRect: (x, y, w, h) => { dbgDrawCalls.push({ op: 'fillRect', x, y, w, h }); },
        fillText: (t, x, y) => { dbgDrawCalls.push({ op: 'fillText', t, x, y }); }
      });

      const rotations = [];
      domMap.get('scannerCanvas').getContext = () => ({
        save() {}, translate() {},
        rotate(rad) { rotations.push(rad); },
        restore() {}, drawImage() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) })
      });

      const uiBox = {
        console, URL, URLSearchParams, TextDecoder, Uint8Array, Uint8ClampedArray, ArrayBuffer, Response, Promise, Map, Set, Math, Date,
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
        DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
        document: {
          visibilityState: 'visible',
          body: { appendChild() {} },
          createElement: (t) => makeEl(t),
          getElementById: (id) => domMap.get(id) || null,
          addEventListener() {}
        }
      };
      uiBox.window = uiBox; uiBox.self = uiBox; uiBox.globalThis = uiBox;
      vm.runInNewContext(fs.readFileSync(UI_PATH, 'utf8'), uiBox, { filename: UI_PATH });
      const ui = uiBox.DiskCrate.scannerUI;

      let nextOcrBoxes = [];
      let nextOcrDebug = { detW: 320, detH: 96, detMaxProb: 0.77, rawBoxCount: 2, recBoxCount: 2, ms: 42 };
      const seenWorkers = [];
      class SpineMockWorker {
        constructor() { this.onmessage = null; seenWorkers.push(this); }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') this.onmessage({ data: { type: 'ocr-ready', provider: 'wasm', ocrEngine: 'ppocr-v4-onnx' } });
          else if (m.type === 'frame') {
            this.onmessage({
              data: {
                type: 'frame-result',
                mode: m.mode || 'barcode',
                framesProcessed: 1,
                luma: nextOcrDebug ? 150 : 0,
                hint: 'ready',
                matches: [],
                ocrBoxes: nextOcrBoxes,
                ocrDebug: nextOcrDebug
              }
            });
          }
        }
        terminate() {}
      }

      let onlineCalls = [];
      try {
        await ui.open({
          appMode: 'collection', // Batch Mode starts ON!
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: {
            onLine: true,
            mediaDevices: {
              async getUserMedia() {
                const track = {
                  getCapabilities: () => ({ torch: true, focusMode: ['continuous'] }),
                  applyConstraints: async () => { throw new Error('focus unsupported'); }
                };
                return { getTracks: () => [track], getVideoTracks: () => [track] };
              }
            }
          },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() },
          lookupCodeLocally: (code) => ({ status: 'unknown', code }),
          lookupReleaseOnline: async (code, opts) => {
            onlineCalls.push({ code, opts });
            return [{ artist: 'Act', title: 'West Disc', catNo: code, editionLabel: 'Album', tracks: [] }];
          }
        });

        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        // Switching to Spine prompts 1-tap opt-in when catno-ocr isn't cached yet
        await domMap.get('scannerModeSpineBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerSpineOrientBtn').classList.contains('hidden'), false);
        // Cancel back to Barcode hides overlay & orient button
        await domMap.get('scannerCancelSpineOcrBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), true);
        assert.equal(domMap.get('scannerSpineOrientBtn').classList.contains('hidden'), true);

        // Switch to Spine -> defaults to Auto (⟳) -> Download Spine OCR -> cycles 0° -> 90° -> -90° & reads SRCL-13050 directly in Auto mode!
        await domMap.get('scannerModeSpineBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineLiveBar').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '⟳');
        assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--spine-auto'), true);
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Align Catalog #');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), true);

        await domMap.get('scannerDebugToggleBtn').trigger('click');
        assert.equal(domMap.get('scannerDebugPanel').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerDebugToggleBtn').textContent, 'Debug ▴');

        const vidEl = domMap.get('scannerVideo');
        vidEl.videoWidth = 720;
        vidEl.videoHeight = 1280;
        vidEl.clientWidth = 360;
        vidEl.clientHeight = 200;
        // Auto mode steps 0° -> +90° -> -90° on single empty frames
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:0°'));
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:90°'));
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:-90°'));

        // Cycle orient: Auto (⟳) -> Horizontal (↔) -> Vertical (↕)
        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '↔');
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Horizontal Text (0°)');
        await ui.processFrameTick(); // Horizontal 0° 0-box frame stays 0°
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('0°'));

        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '↕');
        assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--spine-v'), true);
        assert.equal(domMap.get('scannerReticleLabel').textContent, 'Vertical Text (±90°)');
        rotations.length = 0;
        nextOcrBoxes = [{ text: 'STEREO', score: 0.9, box: { x: 10, y: 10, w: 60, h: 20 } }];
        await ui.processFrameTick();
        nextOcrDebug = null;
        await ui.processFrameTick();
        nextOcrDebug = { detW: 320, detH: 96, detMaxProb: 0.77, rawBoxCount: 2, recBoxCount: 2, ms: 42 };
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(rotations.some((r) => r < 0) && rotations.some((r) => r > 0));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('vid:720x1280 vis:720x400'));
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('0 boxes'));

        // Low-confidence upside-down vertical parse (0.45 < 0.55) over 2 frames also triggers flip & clears stale consensus
        await ui.processFrameTick(); // consume prior empty count so next count starts cleanly at 0 (-90°)
        nextOcrBoxes = [{ text: 'PP33-PAAA', score: 0.45, box: { x: 10, y: 10, w: 80, h: 20 } }];
        await ui.processFrameTick();
        await ui.processFrameTick();
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('rot:90°'));

        // Cycle back Vertical (↕) -> Auto (⟳), verify 2-line SRCL-13050 locks & confirms, AND test stale Reading: pill recovery + label hiding!
        await domMap.get('scannerSpineOrientBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOrientBtn').textContent, '⟳');
        await ui.processFrameTick(); // empty at 0° -> rotates Auto to +90°
        nextOcrBoxes = [
          { text: 'SRCL', score: 0.92, box: { x: 40, y: 10, w: 70, h: 22 } },
          { text: '13050', score: 0.94, box: { x: 42, y: 38, w: 72, h: 22 } }
        ];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: SRCL-13050…');
        assert.equal(domMap.get('scannerReticleLabel').classList.contains('hidden'), true);
        assert.equal(onlineCalls.length, 0);
        assert.ok(dbgDrawCalls.some((c) => c.op === 'putImageData'));
        assert.ok(dbgDrawCalls.some((c) => c.op === 'strokeRect'));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('Tentative SRCL-13050'));
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('SRCL-13050'));

        await ui.processFrameTick();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(onlineCalls[0].code, 'SRCL-13050');
        assert.equal(onlineCalls[0].opts.codeType, 'catno');
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');
        assert.equal(domMap.get('scannerManualInput').value, 'SRCL-13050');
        assert.equal(ui.getBatchQueue().getEntries().length, 0); // NEVER auto-enqueues to Batch Queue!
        assert.ok(domMap.get('scannerDebugText').textContent.includes('Confirmed SRCL-13050'));
        // Confirmed Spine read auto-pauses OCR so subsequent frames do not clobber user review/edits
        assert.equal(domMap.get('scannerResumeScanBtn').classList.contains('hidden'), false);
        assert.equal(domMap.get('scannerLivePill').textContent, 'Paused');
        assert.ok(domMap.get('scannerSpineLiveText').textContent.includes('· Paused'));
        nextOcrBoxes = [{ text: 'ZZZZ-99999', score: 0.99, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerManualInput').value, 'SRCL-13050');

        // Clicking Edit on Spotlight card populates input cleanly and keeps scanning paused
        domMap.get('scannerManualInput').value = 'OLD-000';
        await domMap.get('scannerManualResult').trigger('click', {
          target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-edit-code' ? 'SRCL-13050' : null) }) }
        });
        assert.equal(domMap.get('scannerManualInput').value, 'SRCL-13050');
        await domMap.get('scannerManualInput').trigger('focus');
        await domMap.get('scannerManualInput').trigger('blur');

        // Resume scanning via #scannerResumeScanBtn
        await domMap.get('scannerResumeScanBtn').trigger('click');
        assert.equal(domMap.get('scannerResumeScanBtn').classList.contains('hidden'), true);

        // Stale Reading: pill recovery: noisy 1-frame tentative MJSA-01432 then empty frame OR re-confirmed SRCL-13050 restores confirmed pill without leaving Reading: stuck
        nextOcrBoxes = [{ text: 'MJSA-01432', score: 0.85, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: MJSA-01432…');
        // Tapping tentative Reading pill freezes & copies raw candidate (without Reading: prefix) into editable input
        await domMap.get('scannerCodePill').trigger('click');
        assert.equal(domMap.get('scannerManualInput').value, 'MJSA-01432');
        assert.equal(domMap.get('scannerResumeScanBtn').classList.contains('hidden'), false);
        await domMap.get('scannerResumeScanBtn').trigger('click');
        nextOcrBoxes = [{ text: 'MJSA-01432', score: 0.85, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        nextOcrBoxes = [];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');

        nextOcrBoxes = [{ text: 'MJSA-01432', score: 0.85, box: { x: 10, y: 10, w: 90, h: 20 } }];
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'Reading: MJSA-01432…');
        nextOcrBoxes = [
          { text: 'SRCL', score: 0.92, box: { x: 40, y: 10, w: 70, h: 22 } },
          { text: '13050', score: 0.94, box: { x: 42, y: 38, w: 72, h: 22 } }
        ];
        await ui.processFrameTick();
        await ui.processFrameTick();
        assert.equal(domMap.get('scannerCodePill').textContent, 'SRCL-13050');
        await domMap.get('scannerResumeScanBtn').trigger('click');

        // Clear result pill reveals #scannerReticleLabel cleanly again
        domMap.get('scannerManualInput').value = '';
        await domMap.get('scannerManualSubmitBtn').trigger('click');
        assert.equal(domMap.get('scannerReticleLabel').classList.contains('hidden'), false);

        // Digital sensor-crop zoom fallback + preset pill + slider + -/+ + pinch-to-zoom + separate Barcode vs Spine persistence
        await domMap.get('scannerZoomBtn').trigger('click'); // 1× -> 2×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '2×');
        assert.equal(domMap.get('scannerZoomValue').textContent, '2×');
        assert.equal(domMap.get('scannerVideo').style.transform, 'scale(2)');
        assert.equal(domMap.get('scannerZoomBtn').classList.contains('btn-active-filter'), true);
        await ui.processFrameTick();
        assert.ok(domMap.get('scannerDebugText').textContent.includes('vis:360x200'));
        assert.ok(domMap.get('scannerDebugText').textContent.includes('zoom:2x(dig)'));

        await domMap.get('scannerZoomBtn').trigger('click'); // 2× -> 3×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '3×');
        await domMap.get('scannerZoomBtn').trigger('click'); // 3× -> 1×
        assert.equal(domMap.get('scannerZoomBtn').textContent, '1×');
        await domMap.get('scannerZoomInBtn').trigger('click'); // 1× -> 1.5×
        assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
        await domMap.get('scannerZoomOutBtn').trigger('click'); // 1.5× -> 1×
        assert.equal(domMap.get('scannerZoomValue').textContent, '1×');
        domMap.get('scannerZoomSlider').value = '2.5';
        await domMap.get('scannerZoomSlider').trigger('input');
        assert.equal(domMap.get('scannerZoomValue').textContent, '2.5×');

        let pinchPrevented = false;
        await domMap.get('scannerViewfinderWrap').trigger('touchstart', { touches: [{ clientX: 0, clientY: 0 }] }); // 1-finger ignored
        await domMap.get('scannerViewfinderWrap').trigger('touchend'); // no-op when pinch not started
        await domMap.get('scannerViewfinderWrap').trigger('touchstart', {
          touches: [{ clientX: 0, clientY: 0 }, { clientX: 100, clientY: 0 }]
        });
        await domMap.get('scannerViewfinderWrap').trigger('touchmove', {
          touches: [{ clientX: 0, clientY: 0 }, { clientX: 120, clientY: 0 }],
          preventDefault: () => { pinchPrevented = true; }
        });
        assert.equal(pinchPrevented, true);
        assert.equal(domMap.get('scannerZoomValue').textContent, '3×');
        await domMap.get('scannerViewfinderWrap').trigger('touchend');

        // Independent Barcode vs Spine persistence
        await ui.switchScanMode('barcode');
        assert.equal(domMap.get('scannerZoomValue').textContent, '1×');
        await ui.processFrameTick(); // exercise Barcode crop under default zoom
        await domMap.get('scannerZoomInBtn').trigger('click'); // Barcode 1.5×
        await ui.processFrameTick(); // exercise Barcode digital zoom crop!
        assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
        await ui.switchScanMode('spine');
        assert.equal(domMap.get('scannerZoomValue').textContent, '3×'); // Spine kept 3×!
        await domMap.get('scannerZoomOutBtn').trigger('click');

        // Toggle Debug off
        await domMap.get('scannerDebugToggleBtn').trigger('click');
        assert.equal(domMap.get('scannerDebugPanel').classList.contains('hidden'), true);
        vidEl.videoWidth = 1280;
        vidEl.videoHeight = 720;
        vidEl.clientWidth = 0;
        vidEl.clientHeight = 0;

        // Re-switching to Spine when already cached loads directly without showing opt-in overlay
        await ui.switchScanMode('barcode');
        const reSpine = await ui.switchScanMode('spine');
        assert.equal(reSpine.ok, true);

        // Resuming from Engine Manager while Spine mode is active triggers enterViewfinderSafely spine branch
        await ui.open({
          appMode: 'collection',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await ui.switchScanMode('spine');
        await domMap.get('scannerViewManagerBtn').trigger('click');
        await domMap.get('scannerBackToScanBtn').trigger('click');
        assert.equal(domMap.get('scannerSpineOptInOverlay').classList.contains('hidden'), false);

        // Failed Spine OCR pack download displays error text in opt-in overlay; cancelling with offline/null manifest hits unavailable guard
        const badFetchUi = uiBox.DiskCrate.scannerUI;
        await badFetchUi.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            if (String(u).includes('onnx-runtime/')) return new Response('err', { status: 500 });
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await badFetchUi.switchScanMode('spine');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        assert.ok(domMap.get('scannerSpineOptInText').textContent.includes('HTTP 500'));

        // Worker error & onerror while pendingOcrResolve is awaited
        class ErrorOcrWorker {
          constructor() { this.onmessage = null; this.onerror = null; }
          postMessage(m) {
            if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
            else if (m.type === 'init-ocr') {
              setTimeout(() => { this.onmessage({ data: { type: 'error', error: 'ocr boom' } }); }, 0);
            }
          }
          terminate() {}
        }
        ui.close();
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => {
            const b = assetMap.get(String(u));
            return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
          },
          WorkerCtor: ErrorOcrWorker,
          navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
          globalObj: { navigator: { onLine: true }, Worker: ErrorOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        await domMap.get('scannerModeSpineBtn').trigger('click');
        await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
        await new Promise((r) => setTimeout(r, 10));
        assert.ok(domMap.get('scannerHudStatus').textContent.includes('ocr boom'));

        ui.close();
        // Unavailable manifest (null) & planned catno-ocr (available: false) in switchScanMode('spine')
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async () => new Response('offline', { status: 503 }),
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: null },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        assert.equal((await ui.switchScanMode('spine')).unavailable, true);

        ui.close();
        const mfPlanned = buildScannerManifest(shellWasm);
        await ui.open({
          appMode: 'hunt',
          baseUrl: 'https://cdn.example/scanner-assets/v1/',
          cachesImpl: makeMockCacheStorage(),
          cryptoImpl: crypto.webcrypto,
          storage: makeMemoryStorage(),
          fetchImpl: async (u) => (String(u).includes('manifest.json') ? new Response(JSON.stringify(mfPlanned), { status: 200 }) : new Response(shellWasm, { status: 200 })),
          WorkerCtor: SpineMockWorker,
          navigatorImpl: { onLine: true, mediaDevices: null },
          globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
        });
        await domMap.get('scannerConfirmDownloadBtn').trigger('click');
        assert.equal((await ui.switchScanMode('spine')).unavailable, true);
      } finally {
        ui.close();
      }

      // Also test Deleting catno-ocr in Engine Manager tears down activeWorker cleanly
      await ui.open({
        appMode: 'collection',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await domMap.get('scannerModeSpineBtn').trigger('click');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      await domMap.get('scannerViewManagerBtn').trigger('click');
      await domMap.get('scannerManagerPacksList').trigger('click', {
        target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'catno-ocr' : null) }) }
      });
      assert.equal(ui.getActiveWorker(), null);
      ui.close();

      // Sweep remaining decoder repair/filter branches & defaultLoadOrtFromBytes success path in scanner-worker.js
      const sweepCands = scannerDecodersMod.extractSpineCatalogCandidates([
        { text: '0158-2S8Z', score: 0.9 }, // 0->O,1->I,5->S,8->B + S->5,B->8,Z->2 -> OISB-2582
        { text: 'AKCY', score: 0.9, box: { x: 10, y: 10, w: 60, h: 20 } },
        { text: '58074/B', score: 0.9, box: { x: 12, y: 34, w: 64, h: 20 } }, // 2-line slash suffix
        { text: 'CPCA-1043~AB', score: 0.8 }, // invalid tilde suffix stripped
        { text: 'CPCA-1043/!', score: 0.8 }, // invalid slash suffix stripped
        { text: '4547-366611-397', score: 0.95 }, // valid GS1 check digit skipped by Tier B2
        { text: '2026-11-29', score: 0.9 }, // date filtered
        { text: '123-45', score: 0.9 }, // <6 digits filtered
        { text: 'X1-23', score: 0.9 }, // Tier C length >= 5
        { text: 'DISC 123-456', score: 0.9 }, // STOP token skipped
        { text: '9-1', score: 0.9 }, // too short (<4)
        { text: 'NO-DIGITS', score: 0.9 },
        { text: 'SRCL 13050', score: 0.82 }, // single-block JP code skipped by Tier B1
        { text: 'LACM', score: 0.9, box: { x: 20, y: 10, w: 60, h: 20 } },
        { text: 'BAD', score: 0.9, box: { x: 22, y: 35, w: 50, h: 20 } }, // non-digit bot
        { text: '99999', score: 0.9, box: { x: 20, y: 95, w: 60, h: 20 } }, // vertical gap > 1.3*maxH
        { text: '88888', score: 0.9, box: { x: 75, y: 34, w: 60, h: 20 } } // xOverlap < 0.45*minW
      ]);
      assert.ok(sweepCands.some((c) => c.code === 'OISB-2582'));
      assert.ok(sweepCands.some((c) => c.code === 'AKCY-58074/B' && c.stitched === 'vertical'));
      assert.ok(sweepCands.some((c) => c.code === 'SRCL-13050'));
      assert.equal(sweepCands.some((c) => c.code === '4547-366611-397'), false);

      // Default consensus options + non-array + owned local-match fast-path
      const defCons = scannerDecodersMod.createSpineConsensusBuffer();
      assert.deepEqual(defCons.pushFrame(null), { confirmed: null, tentative: null });
      const ownedHit = defCons.pushFrame([{ code: 'OWN-9', tier: 'jp', score: 0.7 }], undefined, () => ({ status: 'owned', owned: { id: 'o9' } }));
      assert.equal(ownedHit.confirmed.reason, 'local-match');

      // Low-confidence local candidate + consensus below minScore
      const lowCons = scannerDecodersMod.createSpineConsensusBuffer({ windowMs: 1000, minFrames: 2, minScore: 0.8 });
      const low1 = lowCons.pushFrame([null, { code: 'HNT-LOW', tier: 'jp', score: 0.4 }], 100, () => ({ status: 'hunt' }));
      assert.equal(low1.confirmed, null);
      const low2 = lowCons.pushFrame([{ code: 'HNT-LOW', tier: 'jp', score: 0.6 }], 200);
      assert.equal(low2.confirmed, null);

      // Diagonal U-shape BFS component in extractDetBoxes exercises left (cur-1) & up (cur-dstW) neighbor expansions
      const diagMap = new Float32Array(32 * 32);
      for (let x = 14; x < 24; x++) diagMap[4 * 32 + x] = 0.9;
      for (let y = 4; y < 12; y++) diagMap[y * 32 + 22] = 0.9;
      for (let x = 6; x <= 22; x++) diagMap[11 * 32 + x] = 0.9;
      for (let y = 7; y <= 11; y++) diagMap[y * 32 + 6] = 0.9;
      const diagBoxes = scannerWorkerMod.extractDetBoxes(diagMap, 32, 32, 2, 2, 64, 64);
      assert.equal(diagBoxes.length, 1);

      const smallMap = new Float32Array(32 * 32);
      for (let y = 1; y < 5; y++) for (let x = 1; x < 5; x++) smallMap[y * 32 + x] = 0.9;
      assert.deepEqual(scannerWorkerMod.extractDetBoxes(smallMap, 32, 32, 0.25, 0.25, 8, 8, { thresh: 0.3, boxThresh: 0.5, unclipRatio: 0.1, maxBoxes: 2 }), []);

      const createdUrls = [];
      const revokedUrls = [];
      let failOrtRegister = true;
      const mockOrtWorkerBox = {
        WebAssembly, Uint8Array, Uint8ClampedArray, Float32Array, Int32Array, Promise, Array, Object, Math, Date, Set, Error, String, Number,
        Blob: function MockBlob(parts) { this.parts = parts; },
        URL: {
          createObjectURL: (b) => { const u = 'blob:ort-' + createdUrls.length; createdUrls.push({ u, b }); return u; },
          revokeObjectURL: (u) => { revokedUrls.push(u); }
        },
        importScripts() {
          if (failOrtRegister) return;
          mockOrtWorkerBox.ort = {
            env: { wasm: {} },
            Tensor: class T { constructor(t, d, dims) { this.t = t; this.d = d; this.dims = dims; } },
            InferenceSession: {
              create: async () => ({
                inputNames: ['x'],
                outputNames: ['onlyDet'],
                run: async () => {
                  const detMap = new Float32Array(32 * 32);
                  for (let y = 6; y < 16; y++) for (let x = 4; x < 24; x++) detMap[y * 32 + x] = 0.9;
                  return { onlyDet: { data: detMap, dims: [1, 1, 32, 32] } };
                },
                release: async () => { throw new Error('release err ignored'); }
              })
            }
          };
        },
        module: { exports: {} }
      };
      mockOrtWorkerBox.self = mockOrtWorkerBox;
      const workerFile = path.join(__dirname, '..', 'js', 'scanner-worker.js');
      vm.runInNewContext(fs.readFileSync(workerFile, 'utf8'), mockOrtWorkerBox, { filename: workerFile });
      const ortCore = mockOrtWorkerBox.module.exports.createScannerWorkerCore();
      assert.equal((await ortCore.handleMessage({ type: 'init', wasmBytes: shellWasm })).type, 'ready');
      assert.equal((await ortCore.handleMessage({
        type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
      })).type, 'error');
      failOrtRegister = false;
      assert.equal((await ortCore.handleMessage({
        type: 'init-ocr',
        ortJsBytes: new Uint8Array([1]),
        ortWasmBytes: shellWasm,
        detModelBytes: new Uint8Array([1]),
        recModelBytes: new Uint8Array([2]),
        dictText: 'A\n'
      })).type, 'ocr-ready');
      assert.equal(createdUrls.length, 3);
      assert.equal((await ortCore.handleMessage({ type: 'frame', mode: 'spine', width: 32, height: 32, pixels: new Uint8ClampedArray(32 * 32 * 4).fill(255) })).mode, 'spine');
      assert.equal((await ortCore.handleMessage({ type: 'frame', mode: 'spine', width: 32, height: 32 })).ocrBoxes.length, 0);
      await ortCore.handleMessage({ type: 'shutdown' });
      assert.equal(revokedUrls.length, 3);

      // Worker onerror during pendingOcrResolve + concurrent switchScanMode + guide toggle in scanner-ui.js
      ui.close();
      let onErrWorker = null;
      class OnErrorOcrWorker {
        constructor() { this.onmessage = null; this.onerror = null; onErrWorker = this; }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') setTimeout(() => { this.onerror({ message: 'worker crashed' }); }, 0);
        }
        terminate() {}
      }
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: OnErrorOcrWorker,
        navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getTracks: () => [], getVideoTracks: () => [] }; } } },
        globalObj: { navigator: { onLine: true }, Worker: OnErrorOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await domMap.get('scannerModeBarcodeBtn').trigger('click');
      await domMap.get('scannerModeSpineBtn').trigger('click');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      // Also trigger second concurrent click & guide toggle
      await domMap.get('scannerGuideToggleBtn').trigger('click');
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(onErrWorker);
      assert.ok(domMap.get('scannerHudStatus').textContent.includes('worker crashed'));
      ui.close();

      // Concurrent switchScanMode('spine') hitting workerOcrPromise deduplication when worker delays ocr-ready
      let delayOcrResolve;
      class SlowOcrWorker {
        constructor() { this.onmessage = null; }
        postMessage(m) {
          if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
          else if (m.type === 'init-ocr') {
            delayOcrResolve = () => this.onmessage({ data: { type: 'ocr-ready', provider: 'wasm' } });
          }
        }
        terminate() {}
      }
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          const b = assetMap.get(String(u));
          return b ? new Response(b, { status: 200 }) : new Response('404', { status: 404 });
        },
        WorkerCtor: SlowOcrWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SlowOcrWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.switchScanMode('spine');
      const enableP = domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      for (let k = 0; k < 40 && !delayOcrResolve; k++) await new Promise((r) => setTimeout(r, 5));
      const secondSwitchP = ui.switchScanMode('spine');
      delayOcrResolve();
      await Promise.all([enableP, secondSwitchP]);
      ui.close();

      // Missing files in catno-ocr pack & failed download without .error fallback in handleEnableSpineOcr
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async () => new Response('offline', { status: 503 }),
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click'); // no activeManifest -> early return
      await domMap.get('scannerModeBarcodeBtn').trigger('click'); // barcode mode with inactive camera
      ui.close();

      const brokenOcrMf = {
        schemaVersion: 1,
        packs: [
          { id: 'engine-shell', required: true, available: true, totalBytes: shellWasm.length, files: [{ path: 'engine-shell.wasm', bytes: shellWasm.length, sha256: sha256HexSync(shellWasm) }] },
          { id: 'catno-ocr', available: true, totalBytes: 3, files: [{ path: 'catno-ocr/only-dict.txt', bytes: 3, sha256: sha256HexSync(Buffer.from('A\n')) }] }
        ]
      };
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        fetchImpl: async (u) => {
          if (String(u).includes('manifest.json')) return new Response(JSON.stringify(brokenOcrMf), { status: 200 });
          if (String(u).includes('engine-shell')) return new Response(shellWasm, { status: 200 });
          return new Response(Buffer.from('A\n'), { status: 200 });
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerConfirmDownloadBtn').trigger('click');
      await ui.switchScanMode('spine');
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      ui.close();

      // Custom manager returning { ok: false } without error message on downloadPack + readCachedFileBytes null guard
      const hwZoomCalls = [];
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: {
          getItem: () => { throw new Error('storage disabled'); },
          setItem: () => { throw new Error('storage full'); }
        },
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({
            ready: true, requiredBytes: 0, installedBytes: 0,
            packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: p.id === 'engine-shell', dependenciesInstalled: false, effectiveBytes: p.totalBytes || 1 }))
          }),
          readCachedFileBytes: async () => shellWasm,
          downloadPack: async () => ({ ok: false })
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: {
          onLine: true,
          mediaDevices: {
            async getUserMedia() {
              const hwTrack = {
                getCapabilities: () => ({ zoom: { min: 1, max: 4, step: 0.2 } }),
                applyConstraints: async (c) => { hwZoomCalls.push(c); },
                stop() {}
              };
              return { getTracks: () => [hwTrack], getVideoTracks: () => [hwTrack] };
            }
          }
        },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerZoomBtn').trigger('click'); // 1× -> 2× hardware zoom
      assert.equal(domMap.get('scannerVideo').style.transform, '');
      assert.ok(hwZoomCalls.some((c) => c.advanced && c.advanced[0].zoom === 2));
      await ui.switchScanMode('spine');
      assert.equal(domMap.get('scannerSpineLiveText').classList.contains('scanner-spine-live-err'), false);
      await domMap.get('scannerEnableSpineOcrBtn').trigger('click');
      assert.equal(domMap.get('scannerSpineOptInText').textContent, 'Spine OCR download failed');
      ui.close();

      // Narrow hardware zoom range [1, 1.5] with DiskCrate.storage (safeGetItem/safeSetItem) + applyConstraints rejection
      const safeMem = new Map();
      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: {
          safeGetItem: (k) => (safeMem.has(k) ? safeMem.get(k) : null),
          safeSetItem: (k, v) => { safeMem.set(k, v); }
        },
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({ ready: true, requiredBytes: 0, installedBytes: 0, packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: true, dependenciesInstalled: true, effectiveBytes: 0 })) }),
          readCachedFileBytes: async () => shellWasm
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: {
          onLine: true,
          mediaDevices: {
            async getUserMedia() {
              const narrowTrack = {
                getCapabilities: () => ({ zoom: { min: 1, max: 1.5 } }),
                applyConstraints: async () => { throw new Error('zoom apply boom'); },
                stop() {}
              };
              return { getTracks: () => [narrowTrack], getVideoTracks: () => [narrowTrack] };
            }
          }
        },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      await domMap.get('scannerZoomBtn').trigger('click');
      assert.equal(domMap.get('scannerZoomValue').textContent, '1.5×');
      ui.close();

      await ui.open({
        appMode: 'hunt',
        baseUrl: 'https://cdn.example/scanner-assets/v1/',
        cachesImpl: makeMockCacheStorage(),
        cryptoImpl: crypto.webcrypto,
        storage: makeMemoryStorage(),
        manager: {
          fetchManifest: async () => mfV3,
          getPackStatus: async () => ({
            ready: true, requiredBytes: 0, installedBytes: 0,
            packs: mfV3.packs.map((p) => Object.assign({}, p, { installed: true, dependenciesInstalled: true, effectiveBytes: 0 }))
          }),
          readCachedFileBytes: async (p) => (String(p).includes('engine-shell') ? shellWasm : null)
        },
        WorkerCtor: SpineMockWorker,
        navigatorImpl: { onLine: true, mediaDevices: null },
        globalObj: { navigator: { onLine: true }, Worker: SpineMockWorker, WebAssembly, caches: makeMockCacheStorage() }
      });
      assert.equal((await ui.switchScanMode('spine')).ok, false);
      assert.equal(domMap.get('scannerSpineLiveText').classList.contains('scanner-spine-live-err'), true);
      ui.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers remaining scanner-worker and scanner-decoders edge branches for cross-Node branch coverage', async () => {
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const workerPath = path.join(__dirname, '..', 'js', 'scanner-worker.js');

    // 1) scanner-worker.js helper defaults & sorting comparator (same-row + multi-row boxes)
    assert.deepEqual(scannerWorkerMod.parseOcrDictText(null), ['', ' ']);
    assert.deepEqual(scannerWorkerMod.parseOcrDictText(''), ['', ' ']);
    const blankStrip = new Uint8ClampedArray(120 * 40 * 4).fill(200);
    assert.deepEqual(scannerWorkerMod.preprocessRecCrop(blankStrip, 120, 40, { x: 4, y: 4, w: 40, h: 16 }).dims[2], 48);

    const multiProb = new Float32Array(64 * 32);
    for (let y = 2; y < 10; y++) {
      for (let x = 4; x < 16; x++) multiProb[y * 64 + x] = 0.9;
      for (let x = 30; x < 44; x++) multiProb[y * 64 + x] = 0.9;
    }
    for (let y = 20; y < 28; y++) {
      for (let x = 6; x < 20; x++) multiProb[y * 64 + x] = 0.9;
    }
    const sortedBoxes = scannerWorkerMod.extractDetBoxes(multiProb, 64, 32, 1, 1, 64, 32);
    assert.equal(sortedBoxes.length, 3);
    assert.ok(sortedBoxes[0].x < sortedBoxes[1].x && sortedBoxes[2].y > sortedBoxes[0].y);

    // 2) scanner-worker.js DedicatedWorkerGlobalScope bindings, defaultLoadZxingFromBytes & defaultLoadOrtFromBytes
    let pendingReply = null;
    const workerSource = fs.readFileSync(workerPath, 'utf8');
    let registerOrt = true;
    let registerZxing = true;
    let failOnDet = false;

    class WorkerFakeTensor {
      constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
      dispose() {}
    }

    const workerGlobalBox = {
      Uint8Array, Uint8ClampedArray, Float32Array, Int32Array, ArrayBuffer, DataView,
      Math, Number, String, Array, Object, Boolean, Error, RegExp, Set, Promise, Date,
      WebAssembly,
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      URL: {
        createObjectURL: () => 'blob:mock-url',
        revokeObjectURL: () => { throw new Error('revoke ignored'); }
      },
      importScripts: () => {
        if (registerZxing) {
          workerGlobalBox.ZXingWASM = {
            prepareZXingModule: async () => {},
            readBarcodes: async () => [],
            purgeZXingModule: () => { throw new Error('purge err'); }
          };
        }
        if (registerOrt) {
          workerGlobalBox.ort = {
            env: { wasm: {} },
            Tensor: WorkerFakeTensor,
            InferenceSession: {
              create: async (bytes) => ({
                inputNames: ['x'],
                outputNames: [bytes[0] === 1 ? 'det' : 'rec'],
                async run() {
                  if (failOnDet) throw 'det-string-fail';
                  return { det: { dims: [1, 1, 8, 16], data: new Float32Array(8 * 16), dispose() {} } };
                },
                async release() {}
              })
            }
          };
        }
      },
      postMessage: (msg) => {
        if (pendingReply) {
          const resolve = pendingReply;
          pendingReply = null;
          resolve(msg);
        }
      }
    };
    workerGlobalBox.self = workerGlobalBox;
    vm.runInNewContext(workerSource, workerGlobalBox, { filename: workerPath });
    const sendWorkerMsg = (msg) => new Promise((resolve) => {
      pendingReply = resolve;
      workerGlobalBox.onmessage({ data: msg });
    });

    const readyDefault = await sendWorkerMsg({
      type: 'init',
      wasmBytes: shellWasm,
      barcodeJsBytes: new Uint8Array([1]),
      barcodeWasmBytes: shellWasm
    });
    assert.equal(readyDefault.barcodeEngine, 'zxing-wasm');

    const ocrDefault = await sendWorkerMsg({
      type: 'init-ocr',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: shellWasm,
      detModelBytes: new Uint8Array([1]),
      recModelBytes: new Uint8Array([2]),
      dictText: 'L\nA\n'
    });
    assert.equal(ocrDefault.type, 'ocr-ready');

    // Trigger catch() in DedicatedWorkerGlobalScope wrapper
    failOnDet = true;
    const errReply = await sendWorkerMsg({
      type: 'frame',
      mode: 'spine',
      width: 32,
      height: 16,
      pixels: new Uint8Array(32 * 16 * 4).fill(240)
    });
    assert.equal(errReply.type, 'error');
    assert.equal(errReply.error, 'det-string-fail');
    failOnDet = false;

    const stoppedDefault = await sendWorkerMsg({ type: 'shutdown' });
    assert.equal(stoppedDefault.type, 'stopped');

    // importScripts failing to register ZXingWASM & missing importScripts error paths
    registerZxing = false;
    delete workerGlobalBox.ZXingWASM;
    const noZxingReply = await sendWorkerMsg({
      type: 'init',
      wasmBytes: shellWasm,
      barcodeJsBytes: new Uint8Array([1]),
      barcodeWasmBytes: shellWasm
    });
    assert.equal(noZxingReply.type, 'error');
    assert.ok(noZxingReply.error.includes('ZXingWASM failed to register'));

    const missingApiCore = scannerWorkerMod.createScannerWorkerCore();
    const badInitReply = await missingApiCore.handleMessage({ type: 'init', wasmBytes: {} });
    assert.equal(badInitReply.type, 'error');
    await missingApiCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    const shortFrameReply = await missingApiCore.handleMessage({
      type: 'frame',
      width: 1,
      height: 1,
      pixels: new Uint8ClampedArray(2)
    });
    assert.equal(shortFrameReply.luma, 128);

    // init-ocr without revoke helper + non-Error rejection + Uint8Array pixels + throwing dispose()
    let throwDisposeCore = false;
    const customOrtCore = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => {
        if (throwDisposeCore) throw 'raw-ort-fail';
        return {
          Tensor: class ThrowDisposeTensor {
            constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; }
            dispose() { throw new Error('dispose boom'); }
          },
          InferenceSession: {
            create: async () => ({
              inputNames: ['x'],
              outputNames: ['out'],
              async run() {
                return { out: { dims: [1, 1, 8, 16], data: new Float32Array(8 * 16), dispose() { throw new Error('out boom'); } } };
              },
              async release() {}
            })
          }
        };
      }
    });
    await customOrtCore.handleMessage({ type: 'init', wasmBytes: shellWasm });
    const ocrNoRevoke = await customOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    });
    assert.equal(ocrNoRevoke.type, 'ocr-ready');
    const uint8Frame = await customOrtCore.handleMessage({
      type: 'frame', mode: 'spine', width: 32, height: 16, pixels: new Uint8Array(32 * 16 * 4).fill(200)
    });
    assert.equal(uint8Frame.type, 'frame-result');
    throwDisposeCore = true;
    const rawOrtErr = await customOrtCore.handleMessage({
      type: 'init-ocr', ortJsBytes: new Uint8Array([1]), ortWasmBytes: shellWasm, detModelBytes: new Uint8Array([1]), recModelBytes: new Uint8Array([2]), dictText: 'A\n'
    });
    assert.equal(rawOrtErr.type, 'error');
    assert.ok(rawOrtErr.error.includes('raw-ort-fail'));

    // 3) scanner-decoders.js edge branches (checksum-fail separated numeric -> catno, valid EAN with sep -> barcode, all confusable repairs & suffix branches)
    assert.equal(scannerDecodersMod.normalizeScannedCode('1234-56789019').codeType, 'catno');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4988-002901234').codeType, 'barcode');
    assert.equal(scannerDecodersMod.normalizeScannedCode('4988-002901234', { forceCodeType: 'catno' }).codeType, 'catno');

    const edgeSpineCands = scannerDecodersMod.extractSpineCatalogCandidates([
      '',
      { text: '2,800', score: 0.9 },
      { text: 'LACM-24156/', score: 0.9 },
      { text: 'LACM-24156~ABC', score: 0.9 },
      { text: '5801-12345', score: 0.95 },
      { text: 'LACM-0D1LSB', score: 0.95 },
      { text: 'LACM-1234Z', score: 0.95 },
      { text: 'LACM·24156', score: 0.95 },
      { text: 'SRCL-', score: 0.9, box: { x: 20, y: 10, w: 60, h: 20 } },
      { text: '-13050', score: 0.9, box: { x: 22, y: 34, w: 60, h: 20 } },
      { text: 'STCD01LS', score: 0.9 }
    ]);
    assert.ok(edgeSpineCands.some((c) => c.code === 'SBOI-12345'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-001158'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-12342'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'LACM-24156'));
    assert.ok(edgeSpineCands.some((c) => c.code === 'SRCL-13050' && c.stitched === 'vertical'));

    const q = scannerDecodersMod.createScanBatchQueue();
    const enq = q.enqueue({ code: 'LACM-24156' });
    q.setLookupState(enq.entry.key, 'resolved', [null]);
    q.setLookupState(enq.entry.key, 'resolved', [{ title: 'Test' }], null, () => ({ status: 'hunt' }));
    assert.equal(enq.entry.localStatus, 'hunt');
    assert.equal(enq.entry.huntItem, null);
  });

  it('covers spine OCR repair, boilerplate filtering, candidate length caps, and non-digit GS1 check', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const rootDir = typeof __dirname === 'string' ? path.resolve(__dirname, '..') : process.cwd();

    const decPath = path.join(rootDir, 'js', 'scanner-decoders.js');
    const decCode = fs.readFileSync(decPath, 'utf8');
    const decBox = { console };
    decBox.window = decBox;
    decBox.self = decBox;
    decBox.globalThis = decBox;
    vm.runInNewContext(decCode, decBox, { filename: decPath });
    const decoders = decBox.DiskCrate.scannerDecoders;

    assert.equal(decoders.extractSpineCatalogCandidates(null).length, 0);
    assert.equal(decoders.extractSpineCatalogCandidates([]).length, 0);

    const spineCands = decoders.extractSpineCatalogCandidates([
      null,
      { text: 123 },
      { text: '   ' },
      { text: '¥1,200' },
      { text: '1,980' },
      { text: '2024.05.01' },
      { text: '2024' },
      { text: 'COMPACT DISC STEREO' },
      // Prefix digit->letter repair (0->O, 1->I, 5->S, 8->B) + digit repair (O,D,I,L,S,B,Z) + suffix ~num, ~bad, /X
      { text: '0158-ODLSZB~12', score: 0.92, box: { x: 10, y: 10, w: 80, h: 20 } },
      { text: 'OISB-001528~12', score: 0.4, box: { x: 10, y: 40, w: 80, h: 20 } },
      { text: 'AB-IB99~XX', score: 0.8 },
      { text: 'SR-1234/B', score: 0.85 },
      // Western tier B1 > 18 char length cap & single-block JP skip & STOP_TOKEN skip
      { text: 'COMPACT 7 46447 2', score: 0.8 },
      { text: 'SRCL 13050', score: 0.8 },
      { text: 'WXYZ 123456 789012 345', score: 0.8 },
      // Western tier B2 date skip inside longer line, valid formatted EAN skip, kept hyphen num
      { text: 'ITEM 2024-05-01 ITEM 498800-252605-5 ITEM 07599-24200-2', score: 0.85 },
      // Indie tier C filters: no alpha, <2 digits, stop token prefix, too short, kept indie
      { text: '12-3456 AB-1XCD DISC-2024 A-1 K2-001~2', score: 0.75 },
      // Special tilde/dash/middot normalization
      { text: 'VVCL–2656～2・X', score: 0.9 }
    ]);
    assert.ok(spineCands.some((c) => c.code === 'OISB-001528~12'));
    assert.ok(spineCands.some((c) => c.code === 'AB-1899'));
    assert.ok(spineCands.some((c) => c.code === 'SR-1234/B'));
    assert.ok(spineCands.some((c) => c.code === 'K2-001~2'));
    assert.ok(!spineCands.some((c) => c.code === '12-3456'));
    assert.ok(!spineCands.some((c) => c.code === 'AB-1XCD'));
    assert.ok(!spineCands.some((c) => c.code === 'DISC-2024'));

    const q = decoders.createScanBatchQueue();
    const qBad = q.enqueue(null);
    assert.equal(qBad.added, false);
    const qAdd1 = q.enqueue({ code: 'SR-1234', localMatch: null });
    assert.equal(qAdd1.added, true);
    assert.equal(q.enqueue({ code: 'SR-1234' }).reason, 'duplicate');
    assert.equal(q.getEntries().length, 1);
    q.setLookupState('missing', 'resolved', []);
    q.setLookupState(qAdd1.entry.key, 'loading', null);
    q.setLookupState(
      qAdd1.entry.key,
      'resolved',
      [{ catNo: 'SR-1234', catNos: ['SR-1235'], barcode: '4900000000012' }],
      (code) => (code === 'SR-1234' ? { status: 'hunt', hunt: { id: 'h1' } } : { status: 'unknown' }),
      null
    );
    q.enqueue({ code: 'HUNT-DUP', localMatch: { status: 'hunt', hunt: { id: 'h1' } } });
    const ownEnq = q.enqueue({ code: 'OWN-1', localMatch: { status: 'owned', owned: { id: 'o1' } } });
    q.enqueue({ code: 'OWN-DUP', localMatch: { status: 'owned', owned: { id: 'o1' } } });
    q.setLookupState(
      q.enqueue({ code: 'CAND-UP' }).entry.key,
      'resolved',
      [{ catNo: 'X' }],
      null,
      () => ({ status: 'owned', owned: { id: 'o2' } })
    );
    q.selectCandidate('missing', 0);
    q.selectCandidate(qAdd1.entry.key, 0);
    q.selectCandidate(qAdd1.entry.key, 99);
    q.setEntryNotes('missing', 'x');
    q.setEntryNotes(qAdd1.entry.key, null);
    q.setIncludeOwnedDuplicate('missing', true);
    q.setIncludeOwnedDuplicate(ownEnq.entry.key, true);
    assert.equal(q.getSummary().ownedWarnings, 2);
    assert.equal(q.remove('missing'), false);
    assert.equal(q.remove(ownEnq.entry.key), true);
    q.removeMany(null);
    q.clear();

    const wkPath = path.join(rootDir, 'js', 'scanner-worker.js');
    const wkCode = fs.readFileSync(wkPath, 'utf8');
    const wkBox = { console, TextDecoder, TextEncoder, module: { exports: {} } };
    wkBox.exports = wkBox.module.exports;
    wkBox.self = wkBox;
    wkBox.globalThis = wkBox;
    vm.runInNewContext(wkCode, wkBox, { filename: wkPath });
    const wkExports = wkBox.module.exports;
    assert.equal(wkExports.normalizeDecodedBarcode(null).valid, false);
    assert.equal(wkExports.normalizeDecodedBarcode('491234X8').valid, false);
    const detStrip = wkExports.preprocessDetStrip(new Uint8Array(4 * 16), 4, 4);
    assert.equal(ArrayBuffer.isView(detStrip.data), true);
  });
});
