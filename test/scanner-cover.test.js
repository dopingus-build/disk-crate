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
  makeMockCacheStorage, makeMemoryStorage, runScannerUiInSandbox
} = require('./helpers/scanner-harness.js');

describe('Phase 3c Front-Cover Visual Matcher, Adaptive 3-Crop, Google Lens Fallback & Cover Pack Build', () => {
  it('builds and verifies cover-embed pack and v4 manifest via build-scanner-assets.mjs', async () => {
    const {
      buildEngineShellWasmBytes,
      buildScannerManifest,
      extractCatnoOcrPack,
      extractCoverEmbedPack,
      runCli
    } = await import('../scripts/build-scanner-assets.mjs');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-p3c-build-'));
    try {
      const fakeModel = Buffer.from('FAKE-MOBILECLIP-S0-FP16-ONNX');
      const expectedSha = crypto.createHash('sha256').update(fakeModel).digest('hex');

      // Primary filename in coverDir + fetchImpl + digest mismatch rejection
      fs.writeFileSync(path.join(tmpDir, 'mobileclip_s0_vision_fp16.onnx'), fakeModel);
      const packFromDir = await extractCoverEmbedPack({ coverDir: tmpDir, expectedSha256: expectedSha });
      assert.equal(packFromDir.version, 'mobileclip-s0-fp16');
      assert.equal(packFromDir.files[0].path, 'cover-embed/mobileclip_s0_vision_fp16.onnx');
      assert.equal(packFromDir.files[0].bytes, fakeModel.length);

      await assert.rejects(
        () => extractCoverEmbedPack({ coverDir: tmpDir, expectedSha256: '0'.repeat(64) }),
        /SHA-256 mismatch/
      );

      // Fallback filename vision_model_fp16.onnx + fetchImpl path
      fs.unlinkSync(path.join(tmpDir, 'mobileclip_s0_vision_fp16.onnx'));
      fs.writeFileSync(path.join(tmpDir, 'vision_model_fp16.onnx'), fakeModel);
      const packFallback = await extractCoverEmbedPack({ coverDir: tmpDir, verifyFileDigests: false });
      assert.equal(packFallback.files[0].sha256, expectedSha);

      const packFetched = await extractCoverEmbedPack({
        fetchImpl: async () => new Response(fakeModel, { status: 200 }),
        expectedSha256: expectedSha
      });
      assert.equal(packFetched.files[0].sha256, expectedSha);

      const wasmBytes = buildEngineShellWasmBytes();
      const v4Manifest = buildScannerManifest(wasmBytes, {
        onnxRuntimePack: {
          version: '1.18.0',
          files: [
            { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: 10, sha256: 'a'.repeat(64) },
            { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: 10, sha256: 'b'.repeat(64) }
          ]
        },
        coverEmbedPack: packFromDir
      });
      assert.equal(v4Manifest.releaseTag, 'scanner-assets-v4');
      assert.deepEqual(scannerManagerMod.validateManifest(v4Manifest), { valid: true, errors: [] });
      const coverMeta = v4Manifest.packs.find((p) => p.id === 'cover-embed');
      assert.equal(coverMeta.available, true);
      assert.deepEqual(coverMeta.dependsOn, ['onnx-runtime']);
      assert.equal(coverMeta.version, 'mobileclip-s0-fp16');

      // runCli with --include-cover-embed --cover-dir --skip-wasm-validate
      const cliOutDir = path.join(tmpDir, 'cli-out');
      const tarOut = path.join(tmpDir, 'v4-test.tar.gz');
      const fakeOrtTgz = path.join(tmpDir, 'ort.tgz');
      const ortSrcDir = path.join(tmpDir, 'ort-src', 'package', 'dist');
      fs.mkdirSync(ortSrcDir, { recursive: true });
      fs.writeFileSync(path.join(ortSrcDir, 'ort.wasm.min.js'), 'self.ort={};');
      fs.writeFileSync(path.join(ortSrcDir, 'ort-wasm-simd.wasm'), wasmBytes);
      const { execFileSync } = require('node:child_process');
      execFileSync('tar', ['-czf', fakeOrtTgz, '-C', path.join(tmpDir, 'ort-src'), 'package']);

      await runCli([
        '--out', cliOutDir,
        '--tar', tarOut,
        '--include-cover-embed',
        '--cover-dir', tmpDir,
        '--ort-tgz', fakeOrtTgz
      ], {
        expectedOrtTarballSha256: crypto.createHash('sha256').update(fs.readFileSync(fakeOrtTgz)).digest('hex'),
        verifyFileDigests: false,
        skipWasmValidate: true,
        releaseTag: 'scanner-assets-v4'
      });
      const writtenManifest = JSON.parse(fs.readFileSync(path.join(cliOutDir, 'manifest.json'), 'utf8'));
      assert.equal(writtenManifest.packs.find((p) => p.id === 'cover-embed').available, true);
      assert.equal(fs.existsSync(path.join(cliOutDir, 'cover-embed', 'mobileclip_s0_vision_fp16.onnx')), true);
      assert.equal(fs.existsSync(tarOut), true);

      const v4NoVerManifest = buildScannerManifest(wasmBytes, {
        onnxRuntimePack: {
          files: [
            { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: 10, sha256: 'a'.repeat(64) },
            { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: 10, sha256: 'b'.repeat(64) }
          ]
        },
        catnoOcrPack: { files: [] },
        coverEmbedPack: { files: packFromDir.files }
      });
      assert.equal(v4NoVerManifest.packs.find((p) => p.id === 'cover-embed').version, 'mobileclip-s0-fp16');
      await assert.rejects(() => extractCoverEmbedPack({ fetchImpl: null }), /fetch/);
      await assert.rejects(() => extractCoverEmbedPack({ fetchImpl: async () => new Response('no', { status: 404 }) }), /404/);
      await assert.rejects(() => extractCatnoOcrPack({ fetchImpl: async () => new Response('no', { status: 404 }) }), /404/);

      // Cover runCli --include-catno-ocr --ocr-dir branches & --help
      const ocrDir = path.join(tmpDir, 'ocr-src');
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.writeFileSync(path.join(ocrDir, 'ch_PP-OCRv4_det_infer.onnx'), fakeModel);
      fs.writeFileSync(path.join(ocrDir, 'en_PP-OCRv4_rec_infer.onnx'), fakeModel);
      fs.writeFileSync(path.join(ocrDir, 'en_dict.txt'), 'A\nB\n');
      await runCli([
        '--out', path.join(tmpDir, 'cli-out-2'),
        '--include-catno-ocr',
        '--ocr-dir', ocrDir,
        '--include-cover-embed',
        '--cover-dir', tmpDir,
        '--ort-tgz', fakeOrtTgz
      ], {
        expectedOrtTarballSha256: crypto.createHash('sha256').update(fs.readFileSync(fakeOrtTgz)).digest('hex'),
        verifyFileDigests: false,
        skipWasmValidate: true
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preprocesses cover crops, quantizes int8 embeddings, and runs init-cover/embed-cover in scanner-worker.js', async () => {
    // 1) preprocessCoverCrop ('full', 'right80', 'top75')
    const w = 10;
    const h = 10;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        rgba[idx] = x < 2 ? 0 : 255;       // left 20% R=0, right 80% R=255
        rgba[idx + 1] = y < 9 ? 255 : 0;   // bottom row G=0 (sticker), toprows G=255
        rgba[idx + 2] = 128;
        rgba[idx + 3] = 255;
      }
    }
    const fullCrop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'full');
    assert.deepEqual(fullCrop.dims, [1, 3, 256, 256]);
    const right80Crop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'right80');
    assert.equal(right80Crop.data[0], 1); // Leftmost R=0 (obi) skipped in right80
    const top75Crop = scannerWorkerMod.preprocessCoverCrop(rgba, w, h, 'top75');
    const bottomRowGOffset = 256 * 256 + 255 * 256;
    assert.equal(fullCrop.data[bottomRowGOffset], 0);
    assert.ok(top75Crop.data[bottomRowGOffset] >= 0.99);

    // 2) l2NormalizeAndQuantizeInt8
    const zeros = scannerWorkerMod.l2NormalizeAndQuantizeInt8(new Float32Array([0, 0, 0, 0]));
    assert.deepEqual(Array.from(zeros), [0, 0, 0, 0]);
    const unit = scannerWorkerMod.l2NormalizeAndQuantizeInt8(new Float32Array([3, 4, 0, 0]));
    assert.equal(unit[0], 95);  // Math.round((0.6 / 0.8) * 127)
    assert.equal(unit[1], 127); // max-abs scaled to 127

    // 3) Worker init-cover, shared ortRuntime reuse, embed-cover & error paths
    const { buildEngineShellWasmBytes } = await import('../scripts/build-scanner-assets.mjs');
    const wasmBytes = buildEngineShellWasmBytes();
    let failSession = false;
    const runCalls = [];
    let ortLoadCount = 0;
    const core = scannerWorkerMod.createScannerWorkerCore({
      loadOrtFromBytes: async () => {
        ortLoadCount++;
        return {
          Tensor: class MockTensor {
            constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
            dispose() {}
          },
          InferenceSession: {
            create: async () => {
              if (failSession) throw new Error('ort session fail');
              return {
                inputNames: ['pixel_values'],
                outputNames: ['image_embeds'],
                async run(feeds) {
                  runCalls.push(feeds.pixel_values.dims);
                  const vec = new Float32Array(512);
                  vec[0] = feeds.pixel_values.data[0] > 0.5 ? 1 : 0.2;
                  vec[1] = 0.8;
                  return { image_embeds: { data: vec, dispose() {} } };
                },
                async release() {}
              };
            }
          }
        };
      }
    });

    assert.equal((await core.handleMessage({ type: 'init-cover' })).type, 'error');
    assert.equal((await core.handleMessage({ type: 'embed-cover' })).type, 'error');
    await core.handleMessage({ type: 'init', wasmBytes });
    assert.equal((await core.handleMessage({ type: 'init-cover' })).type, 'error');

    const readyCov = await core.handleMessage({
      type: 'init-cover',
      ortJsBytes: new Uint8Array([1]),
      ortWasmBytes: wasmBytes,
      coverModelBytes: new Uint8Array([2, 3])
    });
    assert.equal(readyCov.type, 'cover-ready');
    assert.equal(readyCov.coverEngine, 'mobileclip-s0-fp16');
    assert.equal(core.isCoverReady(), true);
    assert.equal(core.getCoverEngine(), 'mobileclip-s0-fp16');
    assert.equal(ortLoadCount, 1);

    // Reusing existing ortRuntime without re-sending ortJsBytes
    const reuseCov = await core.handleMessage({
      type: 'init-cover',
      coverModelBytes: new Uint8Array([4, 5])
    });
    assert.equal(reuseCov.type, 'cover-ready');
    assert.equal(ortLoadCount, 1);

    // Invalid buffer vs single/multi-crop embed
    assert.equal((await core.handleMessage({ type: 'embed-cover', width: 4, height: 4, pixels: new Uint8ClampedArray(4) })).type, 'error');
    const px = new Uint8Array(16 * 16 * 4).fill(240);
    const singleEmb = await core.handleMessage({ type: 'embed-cover', requestId: 7, width: 16, height: 16, pixels: px, crops: ['full'] });
    assert.equal(singleEmb.type, 'cover-embedded');
    assert.equal(singleEmb.requestId, 7);
    assert.equal(singleEmb.dims, 512);
    assert.ok(singleEmb.vectors.full instanceof Int8Array);

    const multiEmb = await core.handleMessage({ type: 'embed-cover', requestId: 8, width: 16, height: 16, pixels: new Uint8ClampedArray(px), crops: ['right80', 'top75'] });
    assert.ok(multiEmb.vectors.right80 instanceof Int8Array);
    assert.ok(multiEmb.vectors.top75 instanceof Int8Array);

    failSession = true;
    const errCov = await core.handleMessage({ type: 'init-cover', coverModelBytes: new Uint8Array([9]) });
    assert.equal(errCov.type, 'error');
    assert.equal(core.isCoverReady(), false);
    assert.equal((await core.handleMessage({ type: 'shutdown' })).type, 'stopped');
  });

  it('encodes/decodes int8 vectors, ranks adaptive cover crops, and parses external Lens links', () => {
    const rawVec = new Int8Array([-127, -64, 0, 64, 127]);
    const b64 = scannerDecodersMod.encodeInt8Base64(rawVec);
    assert.equal(b64.endsWith('='), true);
    const decoded = scannerDecodersMod.decodeInt8Base64(b64);
    assert.deepEqual(Array.from(decoded), Array.from(rawVec));
    assert.equal(scannerDecodersMod.encodeInt8Base64(new Int8Array(0)), '');
    assert.equal(scannerDecodersMod.decodeInt8Base64('').length, 0);
    // Double-equals padding (e.g. 4 bytes)
    const vec4 = new Int8Array([10, -20, 30, -40]);
    const b64_4 = scannerDecodersMod.encodeInt8Base64(vec4);
    assert.equal(b64_4.endsWith('=='), true);
    assert.deepEqual(Array.from(scannerDecodersMod.decodeInt8Base64(b64_4)), Array.from(vec4));

    // cosineInt8 edge cases
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array(0), new Int8Array(0)), 0);
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array([1, 2]), new Int8Array([1])), 0);
    assert.equal(scannerDecodersMod.cosineInt8(new Int8Array([0, 0]), new Int8Array([1, 0])), 0);
    assert.ok(Math.abs(scannerDecodersMod.cosineInt8(new Int8Array([100, 0]), new Int8Array([100, 0])) - 1) < 1e-6);

    // rankCoverMatches: adaptive needsMultiCrop + variant deduplication
    function mkB64Vec(v0, v1, v2) {
      return scannerDecodersMod.encodeInt8Base64(new Int8Array([v0, v1, v2]));
    }
    const indexEntries = [
      {
        entryKey: 'hunt:r1|Regular',
        scope: 'hunt',
        itemId: 'r1',
        title: 'SCOPE',
        artist: 'Aimer',
        catNo: 'VVCL-2656',
        variantLabel: 'Regular',
        coverUrl: 'https://img/r1-reg.jpg',
        vectors: {
          full: mkB64Vec(100, 10, 0),
          right80: mkB64Vec(90, 40, 0),
          top75: mkB64Vec(50, 80, 0)
        }
      },
      {
        entryKey: 'hunt:r1|Limited',
        scope: 'hunt',
        itemId: 'r1',
        title: 'SCOPE',
        artist: 'Aimer',
        catNo: 'VVCL-2656',
        variantLabel: 'Limited',
        coverUrl: 'https://img/r1-le.jpg',
        vectors: {
          full: mkB64Vec(70, 70, 0),
          right80: mkB64Vec(120, 0, 0),
          top75: mkB64Vec(60, 80, 0)
        }
      },
      {
        entryKey: 'owned:o1|Regular',
        scope: 'owned',
        itemId: 'o1',
        title: 'NieR',
        artist: 'MONACA',
        catNo: 'SQEX-10631',
        variantLabel: 'Regular',
        coverUrl: 'https://img/o1.jpg',
        vectors: {
          full: mkB64Vec(95, 30, 0),
          right80: mkB64Vec(40, 100, 0),
          top75: mkB64Vec(30, 100, 0)
        }
      },
      { entryKey: 'broken', scope: 'hunt', itemId: 'b', vectors: null }
    ];

    // High confidence 1-crop -> needsMultiCrop=false & release-level dedup leaves 2 releases
    const hiRank = scannerDecodersMod.rankCoverMatches(
      { full: new Int8Array([100, 10, 0]) },
      indexEntries.filter((e) => e.itemId !== 'o1')
    );
    assert.equal(hiRank.confidence, 'high');
    assert.equal(hiRank.needsMultiCrop, false);
    assert.equal(hiRank.topMatches.length, 1);

    // Ambiguous/obscured 1-crop with obi -> needsMultiCrop=true; 3-crop pass elevates Limited right80 with high margin
    const pass1 = scannerDecodersMod.rankCoverMatches({ full: new Int8Array([70, 50, 70]) }, indexEntries);
    assert.equal(pass1.needsMultiCrop, true);
    const pass2 = scannerDecodersMod.rankCoverMatches(
      {
        full: new Int8Array([70, 50, 70]),
        right80: new Int8Array([120, 0, 0]),
        top75: new Int8Array([105, 5, 0])
      },
      indexEntries
    );
    assert.equal(pass2.needsMultiCrop, false);
    assert.equal(pass2.topMatches[0].itemId, 'r1');
    assert.equal(pass2.topMatches[0].variantLabel, 'Limited');
    assert.equal(pass2.topMatches[0].matchedCrop, 'right80');
    assert.equal(pass2.confidence, 'high');

    // Low confidence & edge option branches
    const lowRank = scannerDecodersMod.rankCoverMatches({ full: new Int8Array([0, 0, 120]) }, indexEntries, { maxResults: 2 });
    assert.equal(lowRank.confidence, 'low');
    assert.equal(lowRank.topMatches.length, 2);
    assert.equal(scannerDecodersMod.rankCoverMatches(null, null).topMatches.length, 0);
    const sparseRank = scannerDecodersMod.rankCoverMatches(
      { right80: new Int8Array([10, 0, 0]) },
      [{ entryKey: 'sparse', itemId: 's1', vectors: { full: mkB64Vec(1, 0, 0), right80: mkB64Vec(10, 0, 0) } }]
    );
    assert.equal(sparseRank.topMatches[0].scope, 'hunt');
    assert.equal(sparseRank.topMatches[0].title, '');

    // parseExternalReleaseInput across all 9 kinds (+ iTunes without country + malformed Discogs percent-encoding)
    assert.equal(scannerDecodersMod.parseExternalReleaseInput('   ').kind, 'empty');
    assert.deepEqual(
      scannerDecodersMod.parseExternalReleaseInput('https://musicbrainz.org/release/11111111-1111-4111-8111-111111111111').mbid,
      '11111111-1111-4111-8111-111111111111'
    );
    const itJp = scannerDecodersMod.parseExternalReleaseInput('https://music.apple.com/jp/album/scope/1791234567');
    assert.deepEqual({ kind: itJp.kind, id: itJp.itunesId, c: itJp.country }, { kind: 'itunes', id: '1791234567', c: 'jp' });
    const itDefault = scannerDecodersMod.parseExternalReleaseInput('https://music.apple.com/album/1791234568');
    assert.equal(itDefault.country, 'jp');
    const badDsc = scannerDecodersMod.parseExternalReleaseInput('https://www.discogs.com/release/1-%ZZ');
    assert.equal(badDsc.kind, 'text');
    const sp = scannerDecodersMod.parseExternalReleaseInput('https://open.spotify.com/intl-ja/album/4aBcDeFg123');
    assert.equal(sp.kind, 'spotify');
    assert.equal(sp.url, 'https://open.spotify.com/album/4aBcDeFg123');
    const bc = scannerDecodersMod.parseExternalReleaseInput('https://shop.example/p/4988002526055');
    assert.equal(bc.kind, 'barcode');
    assert.equal(bc.code, '4988002526055');
    const cat = scannerDecodersMod.parseExternalReleaseInput('https://www.cdjapan.co.jp/product/VVCL-2656');
    assert.equal(cat.kind, 'catno');
    assert.equal(cat.code, 'VVCL-2656');
    const dsc = scannerDecodersMod.parseExternalReleaseInput('https://www.discogs.com/release/99999-Aimer-SCOPE');
    assert.equal(dsc.kind, 'text');
    assert.equal(dsc.query, 'Aimer SCOPE');
    const cleaned = scannerDecodersMod.parseExternalReleaseInput('SCOPE - Aimer | Tower Records Online https://tower.jp/item/123');
    assert.equal(cleaned.kind, 'text');
    assert.equal(cleaned.query, 'SCOPE - Aimer');
    const opaque = scannerDecodersMod.parseExternalReleaseInput('https://www.amazon.co.jp/dp/B000000001');
    assert.equal(opaque.kind, 'opaque-url');
    assert.ok(opaque.message.includes('Amazon') || opaque.message.includes('hides'));
    const singleChar = scannerDecodersMod.parseExternalReleaseInput('A');
    assert.equal(singleChar.kind, 'text');
  });

  it('operates Cover tab opt-in, zoom, manual adaptive snap, index sync, Google Lens round-trip, and wipe in scanner-ui.js', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const fakeOrtJs = new TextEncoder().encode('self.ort={};');
    const fakeOrtWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const fakeCoverOnnx = new Uint8Array([10, 20, 30, 40]);
    const manifest = buildScannerManifest(shellWasm, {
      onnxRuntimePack: {
        version: '1.18.0',
        files: [
          { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'text/javascript', bytes: fakeOrtJs.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtJs) },
          { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: fakeOrtWasm.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtWasm) }
        ]
      },
      coverEmbedPack: {
        version: 'mobileclip-s0-fp16',
        files: [
          { path: 'cover-embed/mobileclip_s0_vision_fp16.onnx', contentType: 'application/octet-stream', bytes: fakeCoverOnnx.length, sha256: await scannerManagerMod.sha256Hex(fakeCoverOnnx) }
        ]
      }
    });

    const assetBytes = {
      'engine-shell.wasm': shellWasm,
      'onnx-runtime/ort.wasm.min.js': fakeOrtJs,
      'onnx-runtime/ort-wasm-simd.wasm': fakeOrtWasm,
      'cover-embed/mobileclip_s0_vision_fp16.onnx': fakeCoverOnnx
    };
    const caches = makeMockCacheStorage();
    const storage = makeMemoryStorage();
    let failCoverDownload = false;
    const fetchImpl = async (url) => {
      const s = String(url);
      if (s.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      for (const [rel, data] of Object.entries(assetBytes)) {
        if (s.endsWith('/' + rel)) {
          if (failCoverDownload && rel.includes('mobileclip')) return new Response('fail', { status: 500 });
          return new Response(data, { status: 200 });
        }
      }
      if (s === 'https://img.example/good.png' || s === 'https://img.example/bad-img.png') return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      return new Response('missing', { status: 404 });
    };

    const domMap = new Map();
    function makeEl(id, tag) {
      const classes = new Set();
      const listeners = new Map();
      const attrs = {};
      const el = {
        id, tagName: tag || 'DIV', innerHTML: '', textContent: '', value: '', src: '', download: '', disabled: false,
        width: 0, height: 0, videoWidth: 640, videoHeight: 360, clientWidth: 640, clientHeight: 360, readyState: 4,
        style: {},
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? classes.add(c) : classes.delete(c), !!f)),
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
        click() {},
        querySelector: () => null,
        querySelectorAll: () => [{ classList: { toggle() {} } }, { classList: { toggle() {} } }],
        getContext: () => ({
          fillStyle: '', fillRect() {}, drawImage() {},
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(180) })
        }),
        toDataURL: () => 'data:image/jpeg;base64,QUJD'
      };
      return el;
    }
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerCancelGateBtn',
      'closeScannerModalBtn', 'scannerOpenManagerBtn', 'scannerViewManagerBtn', 'scannerBackToScanBtn',
      'scannerVideo', 'scannerCanvas', 'scannerReticle', 'scannerReticleLabel', 'scannerLightHint',
      'scannerCodePill', 'scannerLivePill', 'scannerHudStatus', 'scannerFrameCounter', 'scannerManualResult',
      'scannerHudPrimaryCard', 'scannerHudOnlineStatus', 'scannerDetailsDrawer', 'scannerDetailsSummary',
      'scannerManualInput', 'scannerManualSubmitBtn', 'scannerManagerPacksList', 'scannerPreDownloadAllBtn',
      'scannerWipeBtn', 'scannerCacheFootprint', 'scannerCapsText', 'scannerBatchToggleBtn',
      'scannerSoundToggleBtn', 'scannerGuideToggleBtn', 'scannerBatchTray', 'scannerBatchList',
      'scannerBatchSummary', 'scannerBatchCommitBtn', 'scannerCommitBatchBtn', 'scannerClearBatchBtn',
      'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerTorchBtn', 'scannerSwitchCamBtn',
      'scannerStartCamBtn', 'scannerCamError', 'scannerCamErrorRow',
      'scannerModeBarcodeBtn', 'scannerModeSpineBtn', 'scannerModeCoverBtn', 'scannerSpineOrientBtn',
      'scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', 'scannerCancelSpineOcrBtn',
      'scannerCoverOptInOverlay', 'scannerCoverOptInText', 'scannerEnableCoverBtn', 'scannerCancelCoverBtn',
      'scannerSpineLiveBar', 'scannerSpineLiveText', 'scannerDebugToggleBtn', 'scannerDebugPanel',
      'scannerDebugCanvas', 'scannerDebugText',
      'scannerCoverActionBar', 'scannerSnapCoverBtn', 'scannerSyncCoverIndexBtn', 'scannerCoverIndexSummary',
      'scannerCoverResultsBox', 'scannerCoverSnapImg', 'scannerCoverMatchSummary', 'scannerCoverAddPhotoBtn',
      'scannerCoverCandList', 'scannerShareLensBtn', 'scannerLensInput', 'scannerLensLookupBtn', 'scannerLensHint',
      'scannerViewfinderWrap', 'scannerZoomBtn', 'scannerZoomBar', 'scannerZoomOutBtn',
      'scannerZoomSlider', 'scannerZoomInBtn', 'scannerZoomValue',
      'scannerPauseOverlay', 'scannerPauseText', 'scannerResumeCamBtn',
      'scannerCoverCollapsedBar', 'scannerRetakeCoverBtn', 'scannerCollapsedToBarcodeBtn', 'scannerCollapsedToSpineBtn',
      'scannerResumeScanBtn'
    ].forEach((id) => domMap.set(id, makeEl(id)));

    const intervalTimers = new Set();
    let nextTimerId = 1;
    const openedUrls = [];
    const revokedUrls = [];
    const createdDownloads = [];
    const uiBox = {
      console, URL: {
        createObjectURL: () => 'blob:mock-obj',
        revokeObjectURL: (u) => { revokedUrls.push(u); }
      },
      URLSearchParams, TextDecoder, Uint8Array, Uint8ClampedArray, ArrayBuffer, Response, Promise, Map, Set, Math, Date,
      Blob, atob, btoa,
      setTimeout, clearTimeout,
      setInterval: () => { const id = nextTimerId++; intervalTimers.add(id); return id; },
      clearInterval: (id) => { intervalTimers.delete(id); },
      open: (u) => { openedUrls.push(u); },
      Image: class FakeImg {
        set src(s) {
          if (String(s).includes('bad')) { if (this.onerror) this.onerror(); return; }
          if (this.onload) this.onload();
        }
      },
      DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement: (tag) => {
          const el = makeEl('dyn-' + tag, tag);
          if (tag === 'a') createdDownloads.push(el);
          return el;
        },
        getElementById: (id) => domMap.get(id) || null,
        addEventListener() {}
      }
    };
    uiBox.window = uiBox; uiBox.self = uiBox; uiBox.globalThis = uiBox;
    runScannerUiInSandbox(uiBox);
    const ui = uiBox.DiskCrate.scannerUI;

    let activeEmbedMode = 'high';
    class CoverMockWorker {
      constructor() { this.onmessage = null; this.onerror = null; }
      terminate() {}
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
        else if (m.type === 'init-cover') {
          if (activeEmbedMode === 'init-err') this.onmessage({ data: { type: 'error', error: 'bad cover model' } });
          else this.onmessage({ data: { type: 'cover-ready', provider: 'wasm', coverEngine: 'mobileclip-s0-fp16' } });
        } else if (m.type === 'embed-cover') {
          if (activeEmbedMode === 'embed-err' || (activeEmbedMode === 'pass2-null' && m.crops.includes('right80'))) {
            this.onerror({ message: 'crash in wasm' });
            return;
          }
          if (activeEmbedMode === 'empty-vec') {
            this.onmessage({ data: { type: 'cover-embedded', requestId: m.requestId, vectors: {}, dims: 0, ms: 1 } });
            return;
          }
          const isIndex = m.crops.length === 3;
          const vecFull = isIndex
            ? new Int8Array([100, 10, 0])
            : activeEmbedMode === 'multi'
              ? new Int8Array([98, 20, 0])
              : activeEmbedMode === 'low'
                ? new Int8Array([0, 0, 120])
                : new Int8Array([100, 10, 0]);
          const vectors = {};
          if (m.crops.includes('full')) vectors.full = vecFull;
          if (m.crops.includes('right80')) vectors.right80 = activeEmbedMode === 'low' ? new Int8Array([0, 0, 120]) : new Int8Array([115, 0, 0]);
          if (m.crops.includes('top75')) vectors.top75 = activeEmbedMode === 'low' ? new Int8Array([0, 0, 120]) : new Int8Array([105, 5, 0]);
          this.onmessage({ data: { type: 'cover-embedded', requestId: m.requestId, vectors, dims: 3, ms: activeEmbedMode === 'low' ? 0 : 12 } });
        }
      }
    }

    const dbRows = new Map();
    const mockDb = {
      async getAllScannerCoverEntries() { return Array.from(dbRows.values()); },
      async putScannerCoverEntry(rec) { dbRows.set(rec.entryKey, rec); return rec; },
      async clearScannerCoverIndex() { dbRows.clear(); return true; }
    };

    let navShareImpl = null;
    let navOnLine = true;
    const addedPhotos = [];
    let resolvedMissing = false;
    let snapOverride = null;
    const manager = scannerManagerMod.createScannerManager({
      baseUrl: 'https://assets.example/scanner/',
      fetchImpl, cachesImpl: caches, storage, db: mockDb
    });
    await manager.downloadRequiredPacks(manifest);

    await ui.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: {
        get onLine() { return navOnLine; },
        mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } },
        canShare: ({ files }) => Boolean(navShareImpl && files && files.length),
        share: (payload) => navShareImpl(payload)
      },
      captureCoverFrame: snapOverride ? undefined : null,
      getIndexableCovers: () => {
        const list = [
          { entryKey: 'hunt:h1|Reg', scope: 'hunt', itemId: 'h1', title: 'Cover A', artist: 'Act A', catNo: 'CAT-A', variantLabel: 'Regular', coverUrl: 'https://img.example/good.png' },
          { entryKey: 'owned:o1|Reg', scope: 'owned', itemId: 'o1', title: 'Cover B', artist: 'Act B', catNo: 'CAT-B', variantLabel: 'Regular', coverUrl: 'https://img.example/bad-fail.png' }
        ];
        if (resolvedMissing) {
          list.push({ entryKey: 'hunt:h2|Reg', scope: 'hunt', itemId: 'h2', title: 'Cover C', artist: 'Act C', catNo: 'CAT-C', variantLabel: 'Regular', coverUrl: 'data:image/png;base64,AA==' });
        }
        return { totalReleases: 3, covers: list, missingReleases: resolvedMissing ? [] : [{ scope: 'hunt', itemId: 'h2' }] };
      },
      resolveCoverForIndex: async () => { resolvedMissing = true; return []; },
      lookupLocalItemById: (scope, itemId) => scope === 'owned'
        ? { status: 'owned', owned: { id: itemId, artist: 'Act B', title: 'Cover B', catNo: 'CAT-B' } }
        : { status: 'hunt', hunt: { id: itemId, artist: 'Act A', title: 'Cover A', regCatNo: 'CAT-A' }, acquired: false },
      lookupExternalRelease: async (parsed) => parsed.kind === 'text' ? [] : [{ artist: 'Aimer', title: 'SCOPE', catNo: 'VVCL-2656' }],
      openAddReleaseWithCover: (cand, code, photo) => addedPhotos.push({ cand, code, photo }),
      showToast() {}
    });

    // Barcode mode started interval; switching via Cover tab button clears intervals & shows opt-in overlay
    assert.equal(intervalTimers.size > 0, true);
    await domMap.get('scannerModeCoverBtn').trigger('click');
    const swRes = await ui.switchScanMode('cover');
    assert.equal(swRes.optInRequired, true);
    assert.equal(intervalTimers.size, 0, 'Cover mode must never run background setInterval');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerReticle').classList.contains('scanner-reticle--cover'), true);
    assert.equal(domMap.get('scannerReticleLabel').textContent, 'TOP · Align Front Cover');

    // Independent Cover zoom persistence
    await domMap.get('scannerZoomInBtn').trigger('click');
    assert.equal(storage.getItem('disk_crate_scanner_zoom_cover'), '1.5');

    // Failed cover download shows error -> then succeeds -> cover-ready
    failCoverDownload = true;
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInText').textContent.includes('500') || domMap.get('scannerCoverOptInOverlay').classList.contains('hidden') === false, true);
    failCoverDownload = false;
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), true);
    assert.ok(domMap.get('scannerHudStatus').textContent.includes('Cover Matcher Ready'));

    // Snap before sync -> empty index prompt & collapses viewfinder into Retake Cover review bar
    await domMap.get('scannerSnapCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerViewfinderWrap').classList.contains('hidden'), true);
    assert.ok(domMap.get('scannerCoverMatchSummary').textContent.includes('Sync Index'));
    await domMap.get('scannerRetakeCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), true);
    assert.equal(domMap.get('scannerViewfinderWrap').classList.contains('hidden'), false);

    // Sync Index via button & concurrent busy guard: resolves missing release, rasterizes blob & data URLs (including failed image -> null & File/Blob check)
    uiBox.File = class MockFile extends Blob {
      constructor(parts, name, opts) { super(parts, opts); this.name = name; }
    };
    const [sync1, syncBusy] = await Promise.all([
      domMap.get('scannerSyncCoverIndexBtn').trigger('click').then(() => ({ triggered: true })),
      ui.syncCoverIndex()
    ]);
    assert.equal(sync1.triggered, true);
    assert.equal(syncBusy.busy, true);
    assert.ok(revokedUrls.includes('blob:mock-obj'));
    const sync2 = await ui.syncCoverIndex({ resolveMissing: false });
    assert.equal(sync2.cached, 2);
    assert.equal(sync2.indexed, 0);

    // Empty vector response in handleSnapCover
    domMap.get('scannerVideo').videoWidth = 640;
    activeEmbedMode = 'empty-vec';
    assert.equal((await ui.handleSnapCover()).ok, false);
    activeEmbedMode = 'high';

    // Put second mock vector in DB including sparse metadata (no artist/title/coverUrl) so 3-crop path exercises fallback markup & empty lookupLocalItemById
    dbRows.set('owned:o1|Reg', {
      entryKey: 'owned:o1|Reg', scope: 'owned', itemId: 'o1', title: '', artist: '', catNo: '',
      variantLabel: '', coverUrl: '', modelVersion: 'mobileclip-s0-fp16',
      vectors: {
        full: scannerDecodersMod.encodeInt8Base64(new Int8Array([95, 30, 0])),
        right80: scannerDecodersMod.encodeInt8Base64(new Int8Array([115, 0, 0])),
        top75: scannerDecodersMod.encodeInt8Base64(new Int8Array([40, 100, 0]))
      }
    });
    await ui.switchScanMode('cover');

    // Low-confidence 3-crop snap
    activeEmbedMode = 'low';
    const lowSnap = await ui.handleSnapCover();
    assert.equal(lowSnap.confidence, 'low');

    // Pass 1 ambiguous -> automatic 2-pass adaptive 3-crop -> click candidate 1 & invalid index 99
    activeEmbedMode = 'multi';
    const snap3Crop = await ui.handleSnapCover();
    assert.equal(snap3Crop.cropsUsed, 3);
    assert.ok(domMap.get('scannerCoverMatchSummary').textContent.includes('3-crop'));
    // Click candidate 1, invalid index 99, & click outside candidate button
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '1' : null) }) }
    });
    assert.ok(domMap.get('scannerHudPrimaryCard').innerHTML.includes('On Hunt List'));
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '99' : null) }) }
    });
    await domMap.get('scannerCoverCandList').trigger('click', { target: {} });

    // Swipe mode switch buttons from collapsed Cover bar cleanly uncollapse and switch mode
    await domMap.get('scannerCollapsedToBarcodeBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), true);
    await ui.switchScanMode('cover');
    await ui.handleSnapCover();
    await domMap.get('scannerCollapsedToSpineBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), true);
    await ui.switchScanMode('cover');

    // Google Lens Share (Web Share w/ File + non-Abort error fallback to desktop + AbortError) & Paste Lookup
    navShareImpl = async (payload) => { assert.equal(payload.files[0].name, 'disk-crate-cover.jpg'); };
    await domMap.get('scannerShareLensBtn').trigger('click');
    delete uiBox.File;
    navShareImpl = async () => { throw new Error('share unsupported'); };
    assert.equal((await ui.handleShareToLens()).method, 'desktop-fallback');
    navShareImpl = async () => { const e = new Error('abort'); e.name = 'AbortError'; throw e; };
    assert.equal((await ui.handleShareToLens()).cancelled, true);
    navShareImpl = null;
    const deskRes = await ui.handleShareToLens();
    assert.equal(deskRes.method, 'desktop-fallback');
    assert.ok(openedUrls.includes('https://lens.google.com/'));

    // Paste: empty via button click, opaque-url, catno, barcode, mbid online, text empty online, offline guard, Enter key
    domMap.get('scannerLensInput').value = '';
    await domMap.get('scannerLensLookupBtn').trigger('click');
    assert.equal(domMap.get('scannerLensHint').classList.contains('hidden'), false);
    domMap.get('scannerLensInput').value = 'https://www.amazon.co.jp/dp/B000001';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'opaque-url');
    assert.equal(domMap.get('scannerLensHint').classList.contains('hidden'), false);
    domMap.get('scannerLensInput').value = 'https://www.cdjapan.co.jp/product/CAT-1001';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'catno');
    domMap.get('scannerLensInput').value = '4988002526055';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'barcode');
    domMap.get('scannerLensInput').value = 'https://music.apple.com/jp/album/scope/1791234567';
    assert.equal((await ui.handleLensPasteLookup()).kind, 'itunes');
    domMap.get('scannerLensInput').value = 'https://musicbrainz.org/release/11111111-1111-4111-8111-111111111111';
    await domMap.get('scannerLensInput').trigger('keydown', { key: 'Enter', preventDefault() {} });
    assert.ok(domMap.get('scannerHudPrimaryCard').innerHTML.includes('Aimer'));
    domMap.get('scannerLensInput').value = 'Unknown Query Text';
    assert.equal((await ui.handleLensPasteLookup()).candidates, 0);
    navOnLine = false;
    assert.equal((await ui.handleLensPasteLookup()).offline, true);
    navOnLine = true;

    // Worker crash on embed-cover + clearHudResult reset
    activeEmbedMode = 'embed-err';
    const crashedSnap = await ui.handleSnapCover();
    assert.equal(crashedSnap.ok, false);
    activeEmbedMode = 'high';
    const clearEvt = { target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-clear' ? '1' : null) }) } };
    await domMap.get('scannerManualResult').trigger('click', clearEvt);
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), true);

    // Delete 'cover-embed' in Engine Manager & Wipe resets cover index + cancel button returns to Barcode
    await domMap.get('scannerManagerPacksList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-scanner-del' ? 'cover-embed' : null) }) }
    });
    await ui.switchScanMode('cover');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), false);
    await domMap.get('scannerCancelCoverBtn').trigger('click');
    assert.equal(domMap.get('scannerCoverOptInOverlay').classList.contains('hidden'), true);
    await domMap.get('scannerWipeBtn').trigger('click');
    assert.ok(domMap.get('scannerWipeBtn').textContent.includes('Confirm Wipe'));
    await domMap.get('scannerWipeBtn').trigger('click');
    assert.equal(dbRows.size, 0);

    // "+ Add with This Photo" closes modal & forwards captured photo data URL
    await ui.handleShareToLens(); // captures frame into lastCoverCapturedDataUrl
    await domMap.get('scannerCoverAddPhotoBtn').trigger('click');
    assert.equal(addedPhotos[0].photo, 'data:image/jpeg;base64,QUJD');
    assert.equal(ui.isOpen(), false);

    // Offline/missing DB/videoWidth=0/unavailable cover-embed pack/worker init error edge guards
    domMap.get('scannerVideo').videoWidth = 0;
    const ui2 = uiBox.DiskCrate.scannerUI.createScannerUI();
    await ui2.open({
      manager: null, fetchImpl: null, cachesImpl: caches, storage, db: null,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: false },
      showToast() {}
    });
    assert.equal((await ui2.switchScanMode('cover')).unavailable, true);
    assert.equal((await ui2.syncCoverIndex()).ok, false);
    assert.equal((await ui2.handleShareToLens()).shared, false);
    assert.equal((await ui2.handleSnapCover()).ok, false);
    domMap.get('scannerVideo').videoWidth = 640;

    // Enable button without manifest & addPhoto without openAddReleaseWithCover callback are safe no-ops
    await ui2.switchScanMode('cover');
    await domMap.get('scannerEnableCoverBtn').trigger('click');
    await domMap.get('scannerCoverAddPhotoBtn').trigger('click');

    // Unavailable cover-embed pack (v3 manifest without cover-embed available) & fallback without lookupLocalItemById
    const v3OnlyManifest = buildScannerManifest(shellWasm);
    const mgrV3 = scannerManagerMod.createScannerManager({
      baseUrl: 'https://assets.example/scanner/',
      fetchImpl: async (u) => String(u).endsWith('/manifest.json') ? new Response(JSON.stringify(v3OnlyManifest), { status: 200 }) : new Response(shellWasm, { status: 200 }),
      cachesImpl: caches, storage, db: mockDb
    });
    const ui3 = uiBox.DiskCrate.scannerUI.createScannerUI();
    await ui3.open({
      manager: mgrV3, cachesImpl: caches, storage, db: mockDb, globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      showToast() {}
    });
    assert.equal((await ui3.switchScanMode('cover')).unavailable, true);

    // Installed cover-embed pack where worker init-cover fires error + sparse fallback paths
    await manager.downloadRequiredPacks(manifest);
    await manager.downloadPack('cover-embed', manifest);
    activeEmbedMode = 'init-err';
    await ui.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      getIndexableCovers: () => ({ totalReleases: 0, covers: [], missingReleases: [] }),
      showToast() {}
    });
    const [errSwitch, errBusy] = await Promise.all([ui.switchScanMode('cover'), ui.switchScanMode('cover')]);
    assert.equal(errSwitch.ok, false);
    assert.equal(errBusy.ok, false);
    assert.equal((await ui.syncCoverIndex()).ok, false);
    activeEmbedMode = 'high';
    await ui.close();

    // High-confidence snap with malformed dataUrl and missing lookupLocalItemById fallback
    dbRows.set('hunt:h1|Reg', {
      entryKey: 'hunt:h1|Reg', scope: 'hunt', itemId: 'h1', modelVersion: 'mobileclip-s0-fp16',
      vectors: { full: scannerDecodersMod.encodeInt8Base64(new Int8Array([100, 10, 0])) }
    });
    await ui3.open({
      manager, fetchImpl, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      captureCoverFrame: () => ({ width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(220), dataUrl: 'malformed' }),
      showToast() {}
    });
    await ui3.switchScanMode('cover');
    const fallbackSnap = await ui3.handleSnapCover();
    assert.equal(fallbackSnap.ok, true);
    assert.equal((await ui3.handleShareToLens()).method, 'desktop-fallback');
    await ui3.close();

    // Corrupt/empty ORT & cover-embed pack files hit readOrtRuntimeBytes & initCoverInWorkerFromCache missing-file guards
    const missingCoverManifest = buildScannerManifest(shellWasm);
    const fakeReadyMgr = {
      async fetchManifest() { return this._mf; },
      async getPackStatus() { return { ready: true, packs: [{ id: 'cover-embed', available: true, installed: true, dependenciesInstalled: true }] }; },
      async readCachedFileBytes(p) { return p.includes('missing.onnx') ? null : fakeOrtWasm; }
    };
    const uiMissingBytes = uiBox.DiskCrate.scannerUI.createScannerUI();
    fakeReadyMgr._mf = missingCoverManifest;
    await uiMissingBytes.open({
      manager: fakeReadyMgr, cachesImpl: caches, storage, db: mockDb, globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      showToast() {}
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !coverPack
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: { version: '1.18.0', files: [] },
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [{ path: 'cover-embed/missing.onnx', contentType: 'application/octet-stream', bytes: 4, sha256: 'c'.repeat(64) }] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !ort (missing .js/.wasm)
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !coverModelFile
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      coverEmbedPack: { version: 'mobileclip-s0-fp16', files: [{ path: 'cover-embed/missing.onnx', contentType: 'application/octet-stream', bytes: 4, sha256: 'c'.repeat(64) }] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('cover')).ok, false); // !modelBytes
    // Also exercise Spine initOcrInWorkerFromCache missing-pack / missing-files guards + concurrent handleEnableCoverEmbed
    fakeReadyMgr.getPackStatus = async () => ({ ready: true, packs: [{ id: 'catno-ocr', available: true, installed: true, dependenciesInstalled: true }, { id: 'cover-embed', available: true, installed: true, dependenciesInstalled: true }] });
    fakeReadyMgr._mf = buildScannerManifest(shellWasm);
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // !ocrPack
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      catnoOcrPack: { version: 'ppocr-v4', files: [{ path: 'catno-ocr/ch_PP-OCRv4_det_infer.onnx', contentType: 'a', bytes: 1, sha256: 'a'.repeat(64) }, { path: 'catno-ocr/en_PP-OCRv4_rec_infer.onnx', contentType: 'a', bytes: 1, sha256: 'b'.repeat(64) }, { path: 'catno-ocr/en_dict.txt', contentType: 't', bytes: 1, sha256: 'c'.repeat(64) }] }
    });
    fakeReadyMgr.readCachedFileBytes = async (p) => p.includes('dict') ? null : fakeOrtWasm;
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // loaded.some(!b)
    fakeReadyMgr._mf = buildScannerManifest(shellWasm, {
      onnxRuntimePack: manifest.packs.find((p) => p.id === 'onnx-runtime'),
      catnoOcrPack: { version: 'ppocr-v4', files: [] }
    });
    assert.equal((await uiMissingBytes.switchScanMode('spine')).ok, false); // !detFile/recFile/dictFile
    await uiMissingBytes.close();

    // Worker error during syncCoverIndex (emb === null), HTTP 200 image onerror, missing url/global fetch fallback, null canvas ctx, and pass2-null resilience
    uiBox.fetch = fetchImpl;
    const uiSparse = uiBox.DiskCrate.scannerUI.createScannerUI();
    await uiSparse.open({
      manager, cachesImpl: caches, storage, db: mockDb,
      globalObj: uiBox, WorkerCtor: CoverMockWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      getIndexableCovers: () => ({
        totalReleases: 0,
        covers: [
          { entryKey: 'sparse:1', scope: 'hunt', itemId: 'sp1', coverUrl: 'data:image/png;base64,AA==' },
          { entryKey: 'badimg:2', scope: 'hunt', itemId: 'sp2', coverUrl: 'https://img.example/bad-fail.png' },
          { entryKey: 'bad200:4', scope: 'hunt', itemId: 'sp4', coverUrl: 'https://img.example/bad-img.png' },
          { entryKey: 'emptyurl:3', scope: 'hunt', itemId: 'sp3', coverUrl: '' }
        ],
        missingReleases: [{ scope: 'hunt', itemId: 'throwMe' }]
      }),
      resolveCoverForIndex: async () => { throw new Error('flaky'); },
      showToast() {}
    });
    await uiSparse.switchScanMode('cover');
    activeEmbedMode = 'empty-vec';
    const sparseSyncRes = await uiSparse.syncCoverIndex();
    assert.equal(sparseSyncRes.failed, 4);
    activeEmbedMode = 'embed-err';
    assert.equal((await uiSparse.syncCoverIndex({ resolveMissing: false })).failed, 4);
    activeEmbedMode = 'pass2-null';
    const pass2FailSnap = await uiSparse.handleSnapCover();
    assert.equal(pass2FailSnap.cropsUsed, 1);
    // canvas.getContext null + non-array DB result + click candidate after clear + no global.open fallback
    const origGetAll = mockDb.getAllScannerCoverEntries;
    mockDb.getAllScannerCoverEntries = async () => null;
    await uiSparse.switchScanMode('cover');
    mockDb.getAllScannerCoverEntries = origGetAll;
    const origOpenFn = uiBox.open;
    delete uiBox.open;
    await uiSparse.handleShareToLens();
    uiBox.open = origOpenFn;
    await domMap.get('scannerCoverCandList').trigger('click', {
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-cover-cand-idx' ? '0' : null) }) }
    });
    const origScanGetCtx = domMap.get('scannerCanvas').getContext;
    domMap.get('scannerCanvas').getContext = () => null;
    assert.equal((await uiSparse.handleSnapCover()).ok, false);
    domMap.get('scannerCanvas').getContext = origScanGetCtx;

    // Exercise viewfinder zoom buttons/slider, pinch gestures, guide toggle, spine orientation cycle, cancel, and photo-add buttons
    const triggerIfPresent = async (id, type, ev) => {
      const el = domMap.get(id);
      if (el && typeof el.trigger === 'function') await el.trigger(type, ev);
    };
    await triggerIfPresent('scannerZoomOutBtn', 'click');
    await triggerIfPresent('scannerZoomInBtn', 'click');
    if (domMap.get('scannerZoomSlider')) {
      domMap.get('scannerZoomSlider').value = '1.8';
      await triggerIfPresent('scannerZoomSlider', 'input');
    }
    await triggerIfPresent('scannerViewfinderWrap', 'touchend');
    await triggerIfPresent('scannerViewfinderWrap', 'touchstart', { touches: [{ clientX: 0, clientY: 0 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchstart', { touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 40 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchmove', { touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 80 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchmove', { preventDefault() {}, touches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: 90 }] });
    await triggerIfPresent('scannerViewfinderWrap', 'touchend');
    await triggerIfPresent('scannerViewfinderWrap', 'touchcancel');
    await triggerIfPresent('scannerGuideToggleBtn', 'click');
    await triggerIfPresent('scannerGuideToggleBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerSpineOrientBtn', 'click');
    await triggerIfPresent('scannerCancelSpineOcrBtn', 'click');
    await triggerIfPresent('scannerCancelCoverBtn', 'click');
    await triggerIfPresent('scannerCoverCandList', 'click', { target: null });
    await triggerIfPresent('scannerCoverCandList', 'click', { target: { closest: () => null } });
    await triggerIfPresent('scannerCoverAddPhotoBtn', 'click');

    const canvasEl = domMap.get('scannerCanvas');
    const origToDataUrl = canvasEl.toDataURL;
    canvasEl.toDataURL = undefined;
    try {
      await uiSparse.handleSnapCover();
    } finally {
      canvasEl.toDataURL = origToDataUrl;
    }
    await uiSparse.handleShareToLens();
    const pasteEl = domMap.get('scannerLensPasteInput');
    if (pasteEl) {
      pasteEl.value = 'https://music.apple.com/jp/album/test/id555';
      await uiSparse.handleLensPasteLookup();
    }
    await uiSparse.close();
  });

  it('persists Cover/Lens draft in sessionStorage across pagehide, clears on Retake/mode switch, and handles initialLensQuery', async () => {
    const { buildEngineShellWasmBytes, buildScannerManifest } = await import('../scripts/build-scanner-assets.mjs');
    const shellWasm = buildEngineShellWasmBytes();
    const fakeOrtJs = Buffer.from('self.ort={env:{wasm:{}},InferenceSession:{async create(){return{inputNames:["pixel_values"],outputNames:["emb"],async run(){return{emb:{data:new Float32Array([1,0,0])}}};};}}};\n');
    const fakeOrtWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const manifest = buildScannerManifest(shellWasm, {
      onnxRuntimePack: {
        version: '1.18.0',
        files: [
          { path: 'onnx-runtime/ort.wasm.min.js', contentType: 'application/javascript', bytes: fakeOrtJs.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtJs) },
          { path: 'onnx-runtime/ort-wasm-simd.wasm', contentType: 'application/wasm', bytes: fakeOrtWasm.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtWasm) }
        ]
      },
      coverEmbedPack: {
        version: 'mobileclip-s0-fp16',
        files: [
          { path: 'cover-embed/mobileclip_s0_vision_fp16.onnx', contentType: 'application/octet-stream', bytes: fakeOrtWasm.length, sha256: await scannerManagerMod.sha256Hex(fakeOrtWasm) }
        ]
      }
    });
    const fileMap = new Map([
      ['https://assets.example/scanner/manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['https://assets.example/scanner/engine-shell.wasm', shellWasm],
      ['https://assets.example/scanner/onnx-runtime/ort.wasm.min.js', fakeOrtJs],
      ['https://assets.example/scanner/onnx-runtime/ort-wasm-simd.wasm', fakeOrtWasm],
      ['https://assets.example/scanner/cover-embed/mobileclip_s0_vision_fp16.onnx', fakeOrtWasm]
    ]);
    const fetchImpl = async (u) => {
      const b = fileMap.get(String(u));
      return b ? new Response(b, { status: 200 }) : new Response('Missing', { status: 404 });
    };
    const caches = makeMockCacheStorage();
    const storage = makeMemoryStorage();
    const manager = scannerManagerMod.createScannerManager({
      baseUrl: 'https://assets.example/scanner/',
      fetchImpl, cachesImpl: caches, storage
    });
    await manager.downloadRequiredPacks(manifest);
    await manager.downloadPack('cover-embed', manifest);

    const domMap = new Map();
    const makeEl = (id, tag) => {
      const classes = new Set();
      const attrs = {};
      const listeners = new Map();
      const el = {
        id, tagName: (tag || 'DIV').toUpperCase(),
        innerHTML: '', textContent: '', value: '', src: '',
        width: 256, height: 256, videoWidth: 640, videoHeight: 480, clientWidth: 320, clientHeight: 240,
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? (classes.add(c), true) : (classes.delete(c), false))),
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; if (k === 'src') el.src = ''; },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        async trigger(ev, evObj) {
          for (const fn of (listeners.get(ev) || [])) await fn(evObj || { target: el });
        },
        click() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getContext: () => ({
          fillStyle: '', fillRect() {}, drawImage() {},
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(180) })
        }),
        toDataURL: () => 'data:image/jpeg;base64,QUJD'
      };
      return el;
    };
    [
      'scannerModal', 'scannerGatePanel', 'scannerViewfinderPanel', 'scannerManagerPanel',
      'scannerGateSizeText', 'scannerGateError', 'scannerConfirmDownloadBtn', 'scannerCancelGateBtn',
      'closeScannerModalBtn', 'scannerOpenManagerBtn', 'scannerViewManagerBtn', 'scannerBackToScanBtn',
      'scannerVideo', 'scannerCanvas', 'scannerReticle', 'scannerReticleLabel', 'scannerLightHint',
      'scannerCodePill', 'scannerLivePill', 'scannerHudStatus', 'scannerFrameCounter', 'scannerManualResult',
      'scannerHudPrimaryCard', 'scannerHudOnlineStatus', 'scannerDetailsDrawer', 'scannerDetailsSummary',
      'scannerManualInput', 'scannerManualSubmitBtn', 'scannerManagerPacksList', 'scannerPreDownloadAllBtn',
      'scannerWipeBtn', 'scannerCacheFootprint', 'scannerCapsText', 'scannerBatchToggleBtn',
      'scannerSoundToggleBtn', 'scannerGuideToggleBtn', 'scannerBatchTray', 'scannerBatchList',
      'scannerBatchSummary', 'scannerCommitBatchBtn', 'scannerClearBatchBtn',
      'scannerBatchDefaultsToggleBtn', 'scannerBatchDefaultsRow', 'scannerTorchBtn', 'scannerSwitchCamBtn',
      'scannerStartCamBtn', 'scannerCamError', 'scannerCamErrorRow',
      'scannerModeBarcodeBtn', 'scannerModeSpineBtn', 'scannerModeCoverBtn', 'scannerSpineOrientBtn',
      'scannerSpineOptInOverlay', 'scannerSpineOptInText', 'scannerEnableSpineOcrBtn', 'scannerCancelSpineOcrBtn',
      'scannerCoverOptInOverlay', 'scannerCoverOptInText', 'scannerEnableCoverBtn', 'scannerCancelCoverBtn',
      'scannerSpineLiveBar', 'scannerSpineLiveText', 'scannerDebugToggleBtn', 'scannerDebugPanel',
      'scannerDebugCanvas', 'scannerDebugText',
      'scannerCoverActionBar', 'scannerSnapCoverBtn', 'scannerSyncCoverIndexBtn', 'scannerCoverIndexSummary',
      'scannerCoverResultsBox', 'scannerCoverSnapImg', 'scannerCoverMatchSummary', 'scannerCoverAddPhotoBtn',
      'scannerCoverCandList', 'scannerShareLensBtn', 'scannerLensInput', 'scannerLensLookupBtn', 'scannerLensHint',
      'scannerViewfinderWrap', 'scannerZoomBtn', 'scannerZoomBar', 'scannerZoomOutBtn',
      'scannerZoomSlider', 'scannerZoomInBtn', 'scannerZoomValue',
      'scannerPauseOverlay', 'scannerPauseText', 'scannerResumeCamBtn',
      'scannerCoverCollapsedBar', 'scannerRetakeCoverBtn', 'scannerCollapsedToBarcodeBtn', 'scannerCollapsedToSpineBtn',
      'scannerResumeScanBtn'
    ].forEach((id) => domMap.set(id, makeEl(id)));

    const winListeners = {};
    const ssMap = new Map();
    const ssImpl = {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => { ssMap.set(k, String(v)); },
      removeItem: (k) => { ssMap.delete(k); }
    };

    const uiBox = {
      console, URL, URLSearchParams, TextDecoder, Uint8Array, Uint8ClampedArray, ArrayBuffer, Response, Promise, Map, Set, Math, Date,
      Blob, atob, btoa, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
      open() {},
      sessionStorage: ssImpl,
      addEventListener: (ev, fn) => {
        if (!winListeners[ev]) winListeners[ev] = [];
        winListeners[ev].push(fn);
      },
      DiskCrate: { scannerManager: scannerManagerMod, scannerDecoders: scannerDecodersMod },
      document: {
        visibilityState: 'visible',
        body: { appendChild() {} },
        createElement: (tag) => makeEl('dyn-' + tag, tag),
        getElementById: (id) => domMap.get(id) || null,
        addEventListener() {}
      }
    };
    uiBox.window = uiBox; uiBox.self = uiBox; uiBox.globalThis = uiBox;
    runScannerUiInSandbox(uiBox);

    class MockDraftWorker {
      postMessage(m) {
        if (m.type === 'init') this.onmessage({ data: { type: 'ready', engineVersion: 1 } });
        else if (m.type === 'init-cover') this.onmessage({ data: { type: 'cover-ready', provider: 'wasm', coverEngine: 'mobileclip-s0-fp16' } });
        else if (m.type === 'embed-cover') this.onmessage({ data: { type: 'cover-embedded', requestId: m.requestId, vectors: { full: new Int8Array([100, 0, 0]) }, ms: 3 } });
      }
      terminate() {}
    }

    const baseCtx = {
      manager, fetchImpl, cachesImpl: caches, storage,
      db: {
        async getAllScannerCoverEntries() { return []; },
        async saveScannerCoverEntries() {},
        async clearScannerCoverIndex() {}
      },
      globalObj: uiBox,
      WorkerCtor: MockDraftWorker,
      navigatorImpl: { onLine: true, mediaDevices: { async getUserMedia() { return { getVideoTracks: () => [{}], getTracks: () => [{ stop() {} }] }; } } },
      lookupCodeLocally: (code) => code === 'KSCL-737'
        ? { status: 'hunt', code: 'KSCL-737', hunt: { id: 'h-kscl', title: 'Kessoku Band', catNo: 'KSCL-737' }, acquired: false }
        : { status: 'unknown', code },
      showToast() {}
    };

    const ui = uiBox.DiskCrate.scannerUI.createScannerUI();
    await ui.open(baseCtx);

    // Cross-mode manual input cleanup (Barcode -> Cover clears stale input unless focused)
    domMap.get('scannerManualInput').value = 'SRCL-13050';
    await ui.switchScanMode('cover');
    assert.equal(domMap.get('scannerManualInput').value, '');

    // Handle snap & type in #scannerLensInput -> saves Cover/Lens draft to sessionStorage
    await ui.handleSnapCover();
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), false);
    domMap.get('scannerLensInput').value = 'KSCL-737';
    await domMap.get('scannerLensInput').trigger('input');
    const saved = JSON.parse(ssMap.get('disk_crate_cover_lens_draft_v1'));
    assert.equal(saved.dataUrl, 'data:image/jpeg;base64,QUJD');
    assert.equal(saved.lensInput, 'KSCL-737');

    // pagehide preserves draft while closing modal cleanly
    for (const fn of (winListeners.pagehide || [])) await fn();
    assert.equal(ui.isOpen(), false);
    assert.ok(ssMap.has('disk_crate_cover_lens_draft_v1'));

    // Reopening restores collapsed Cover review with thumbnail & Lens query, without starting camera
    const uiRestored = uiBox.DiskCrate.scannerUI.createScannerUI();
    await uiRestored.open(baseCtx);
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerCoverResultsBox').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerCoverSnapImg').src, 'data:image/jpeg;base64,QUJD');
    assert.equal(domMap.get('scannerCoverSnapImg').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerCoverAddPhotoBtn').classList.contains('hidden'), false);
    assert.equal(domMap.get('scannerLensInput').value, 'KSCL-737');

    // Retake Cover clears draft and boots camera + Cover mode cleanly
    await domMap.get('scannerRetakeCoverBtn').trigger('click');
    assert.equal(ssMap.has('disk_crate_cover_lens_draft_v1'), false);
    assert.equal(domMap.get('scannerCoverCollapsedBar').classList.contains('hidden'), true);

    // Expired TTL, corrupt JSON, and throwing sessionStorage are handled safely
    ssMap.set('disk_crate_cover_lens_draft_v1', JSON.stringify({ savedAt: Date.now() - 40 * 60 * 1000, dataUrl: 'data:image/jpeg;base64,AA==' }));
    await uiRestored.close();
    ssMap.set('disk_crate_cover_lens_draft_v1', JSON.stringify({ savedAt: Date.now() - 40 * 60 * 1000, dataUrl: 'data:image/jpeg;base64,AA==' }));
    await uiRestored.open(baseCtx);
    assert.equal(ssMap.has('disk_crate_cover_lens_draft_v1'), false);
    ssMap.set('disk_crate_cover_lens_draft_v1', '{bad json');
    await uiRestored.close();
    await uiRestored.open(Object.assign({}, baseCtx, {
      sessionStorageImpl: {
        getItem() { throw new Error('denied'); },
        setItem() { throw new Error('quota'); },
        removeItem() { throw new Error('denied'); }
      },
      initialLensQuery: 'KSCL-737'
    }));
    // Incoming Lens query without captured cover hides cover snap img & add-photo button and resolves HUD
    assert.equal(domMap.get('scannerCoverSnapImg').classList.contains('hidden'), true);
    assert.equal(domMap.get('scannerCoverAddPhotoBtn').classList.contains('hidden'), true);
    assert.ok(domMap.get('scannerHudPrimaryCard').innerHTML.includes('KSCL-737'));

    // img without removeAttribute fallback + throwing globalObj.sessionStorage getter
    delete domMap.get('scannerCoverSnapImg').removeAttribute;
    await uiRestored.close();
    const throwGlobal = Object.assign({}, uiBox);
    Object.defineProperty(throwGlobal, 'sessionStorage', { get() { throw new Error('sandbox'); } });
    await uiRestored.open(Object.assign({}, baseCtx, { globalObj: throwGlobal, initialLensQuery: 'KSCL-737' }));
    assert.equal(domMap.get('scannerCoverSnapImg').src, '');
    await uiRestored.close();
  });
});
