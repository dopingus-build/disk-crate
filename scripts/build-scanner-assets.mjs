#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

export const ZXING_WASM_VERSION = '3.1.8';
export const ZXING_WASM_TARBALL_URL = 'https://registry.npmjs.org/zxing-wasm/-/zxing-wasm-3.1.8.tgz';
export const ZXING_WASM_TARBALL_SHA256 = '065e4b2a8130ea520428ca08510ca8ef48acb84d7900a64cfc1cf3909ed3695a';
export const ZXING_READER_JS_SHA256 = '7eae17ea3809796ea13b63d175a404dcea1e2f737697e90656fb374b16583758';
export const ZXING_READER_WASM_SHA256 = '8451d7fe72f3d8e9ced56c7b6805e8bab88a0c218bfcd25c47c0a999e8188f3d';

export const ORT_WASM_VERSION = '1.18.0';
export const ORT_WASM_TARBALL_URL = 'https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.18.0.tgz';
export const ORT_WASM_TARBALL_SHA256 = 'b4940dec2f4f63cd98d48597336809d45fdaa1c4ddc6d2e6e61183772a266e07';
export const ORT_JS_SHA256 = '90533a3fd7006df7f897c0d63c468996da5c8e430e39964d92ebe586c4996614';
export const ORT_SIMD_WASM_SHA256 = 'f533b5f21790563d7556c611c3835ac65848ee326da2689aac54ed7d9cc8c6a4';

export const PPOCR_VERSION = 'ppocr-v4-en';
export const PPOCR_DET_URL = 'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx';
export const PPOCR_DET_SHA256 = 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9';
export const PPOCR_REC_URL = 'https://huggingface.co/breezedeus/cnocr-ppocr-en_PP-OCRv4/resolve/main/en_PP-OCRv4_rec_infer.onnx';
export const PPOCR_REC_SHA256 = '5ca59a096cf493d5fd5044b9ccc1bdea9229fbcf656bd76040ff80a00201ee16';
export const PPOCR_DICT_URL = 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/en_dict.txt';
export const PPOCR_DICT_SHA256 = '5662df9d2d03f0e8ca0d3b0649d6acbab904b6a14b3d3521463c71c37c668ce3';

export const MOBILECLIP_VERSION = 'mobileclip-s0-fp16';
export const MOBILECLIP_VISION_URL = 'https://huggingface.co/Xenova/mobileclip_s0/resolve/main/onnx/vision_model_fp16.onnx';
export const MOBILECLIP_VISION_SHA256 = '22b1d36ecc6837e8205aee05003440a25e1c1ee0c7e2945dbb9dd597211c59dc';

/**
 * Encode an unsigned integer as LEB128 bytes.
 * @param {number} value
 * @returns {number[]}
 */
function encodeUleb128(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return bytes;
}

/**
 * Wrap a WASM section payload with its section ID and byte length.
 * @param {number} sectionId
 * @param {number[]} payload
 * @returns {number[]}
 */
function makeWasmSection(sectionId, payload) {
  return [sectionId, ...encodeUleb128(payload.length), ...payload];
}

/**
 * Build a minimal valid single-threaded WebAssembly 1.0 runtime shell module
 * exporting `ping() -> i32` (301) and `version() -> i32` (1).
 * @returns {Uint8Array}
 */
export function buildEngineShellWasmBytes() {
  // Section 1 (Type): 1 function signature: () -> i32
  const typeSection = makeWasmSection(1, [0x01, 0x60, 0x00, 0x01, 0x7f]);
  // Section 3 (Function): 2 functions, both using type index 0
  const funcSection = makeWasmSection(3, [0x02, 0x00, 0x00]);
  // Section 7 (Export): 'ping' -> func 0, 'version' -> func 1
  const pingName = Array.from(Buffer.from('ping', 'utf8'));
  const verName = Array.from(Buffer.from('version', 'utf8'));
  const exportSection = makeWasmSection(7, [
    0x02,
    pingName.length,
    ...pingName,
    0x00,
    0x00,
    verName.length,
    ...verName,
    0x00,
    0x01
  ]);
  // Section 10 (Code):
  // - ping(): i32.const 301 (signed LEB128: 0xad, 0x02), end
  // - version(): i32.const 1 (0x01), end
  const bodyPing = [0x00, 0x41, 0xad, 0x02, 0x0b];
  const bodyVer = [0x00, 0x41, 0x01, 0x0b];
  const codeSection = makeWasmSection(10, [
    0x02,
    ...encodeUleb128(bodyPing.length),
    ...bodyPing,
    ...encodeUleb128(bodyVer.length),
    ...bodyVer
  ]);

  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // "\0asm"
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...exportSection,
    ...codeSection
  ]);

  if (typeof WebAssembly !== 'undefined' && !WebAssembly.validate(bytes)) {
    throw new Error('Generated engine-shell.wasm failed WebAssembly.validate');
  }
  return bytes;
}

/**
 * Compute lowercase hex SHA-256 of bytes.
 * @param {Uint8Array|Buffer} buf
 * @returns {string}
 */
export function sha256HexSync(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function resolveFetchBytes(fetchFn, url, label) {
  if (!fetchFn) throw new Error(`No fetch implementation available for ${label} download`);
  const res = await fetchFn(url, { redirect: 'follow' });
  if (!res || !res.ok) {
    throw new Error(`Failed to fetch ${label} (${res ? res.status : 'network error'}) from ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function extractNpmTgzFilesPack(options, spec) {
  const fetchFn = options.fetchImpl !== undefined
    ? options.fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const targetUrl = options.url || spec.defaultUrl;

  let tgzBytes;
  if (options.tarballBytes) {
    tgzBytes = Buffer.isBuffer(options.tarballBytes) ? options.tarballBytes : Buffer.from(options.tarballBytes);
  } else if (options.tarballPath) {
    tgzBytes = fs.readFileSync(path.resolve(options.tarballPath));
  } else {
    tgzBytes = await resolveFetchBytes(fetchFn, targetUrl, `${spec.label} tarball`);
  }

  const expectedTarSha =
    options.expectedTarballSha256 !== undefined
      ? options.expectedTarballSha256
      : (options.tarballBytes ? null : spec.defaultTarSha256);

  if (expectedTarSha) {
    const actualTarSha = sha256HexSync(tgzBytes);
    if (actualTarSha !== String(expectedTarSha).toLowerCase()) {
      throw new Error(`${spec.label} tarball SHA-256 mismatch: expected ${expectedTarSha}, got ${actualTarSha}`);
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), spec.tmpPrefix));
  try {
    const tgzFile = path.join(tmpRoot, 'pack.tgz');
    const stageDir = path.join(tmpRoot, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(tgzFile, tgzBytes);

    execFileSync(
      'tar',
      ['-xzf', tgzFile, '-C', stageDir, ...spec.members.map((m) => m.srcRel)],
      { stdio: 'pipe' }
    );

    const loadedMembers = spec.members.map((m) => ({
      spec: m,
      buf: fs.readFileSync(path.join(stageDir, m.srcRel))
    }));
    for (const item of loadedMembers) {
      if (item.spec.validateWasm && !options.skipWasmValidate && typeof WebAssembly !== 'undefined' && !WebAssembly.validate(item.buf)) {
        throw new Error(`${item.spec.name} failed WebAssembly.validate`);
      }
    }
    const outFiles = [];
    for (const item of loadedMembers) {
      const m = item.spec;
      const sha = sha256HexSync(item.buf);
      if (options.verifyFileDigests !== false && sha !== m.expectedSha256) {
        throw new Error(`${m.name} SHA-256 mismatch: expected ${m.expectedSha256}, got ${sha}`);
      }
      outFiles.push({
        path: m.outPath,
        contentType: m.contentType,
        bytes: item.buf.length,
        sha256: sha,
        data: item.buf
      });
    }

    return {
      version: options.version || spec.defaultVersion,
      files: outFiles
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Download (or read local) pinned zxing-wasm@3.1.8 reader pack, verify SHA-256 checksums,
 * validate the single-threaded WebAssembly module, and return in-memory buffers + metadata.
 * @param {object} [options]
 */
export async function extractZxingReaderPack(options = {}) {
  return extractNpmTgzFilesPack(options, {
    label: 'zxing-wasm',
    tmpPrefix: 'disk-crate-zxing-',
    defaultUrl: ZXING_WASM_TARBALL_URL,
    defaultTarSha256: ZXING_WASM_TARBALL_SHA256,
    defaultVersion: ZXING_WASM_VERSION,
    members: [
      {
        name: 'zxing-reader.iife.js',
        srcRel: 'package/dist/iife/reader/index.js',
        outPath: 'barcode-wasm/zxing-reader.iife.js',
        contentType: 'application/javascript',
        expectedSha256: ZXING_READER_JS_SHA256
      },
      {
        name: 'zxing_reader.wasm',
        srcRel: 'package/dist/reader/zxing_reader.wasm',
        outPath: 'barcode-wasm/zxing_reader.wasm',
        contentType: 'application/wasm',
        expectedSha256: ZXING_READER_WASM_SHA256,
        validateWasm: true
      }
    ]
  });
}

/**
 * Download (or read local) pinned onnxruntime-web@1.18.0 runtime pack, verify SHA-256 checksums,
 * validate the single-threaded WebAssembly module, and return in-memory buffers + metadata.
 * @param {object} [options]
 */
export async function extractOnnxRuntimePack(options = {}) {
  return extractNpmTgzFilesPack(options, {
    label: 'onnxruntime-web',
    tmpPrefix: 'disk-crate-ort-',
    defaultUrl: ORT_WASM_TARBALL_URL,
    defaultTarSha256: ORT_WASM_TARBALL_SHA256,
    defaultVersion: ORT_WASM_VERSION,
    members: [
      {
        name: 'ort.wasm.min.js',
        srcRel: 'package/dist/ort.wasm.min.js',
        outPath: 'onnx-runtime/ort.wasm.min.js',
        contentType: 'application/javascript',
        expectedSha256: ORT_JS_SHA256
      },
      {
        name: 'ort-wasm-simd.wasm',
        srcRel: 'package/dist/ort-wasm-simd.wasm',
        outPath: 'onnx-runtime/ort-wasm-simd.wasm',
        contentType: 'application/wasm',
        expectedSha256: ORT_SIMD_WASM_SHA256,
        validateWasm: true
      }
    ]
  });
}

/**
 * Fetch (or read from `ocrDir`) pinned PP-OCRv4 English Spine OCR models & dict, verifying SHA-256 digests.
 * @param {object} [options]
 */
export async function extractCatnoOcrPack(options = {}) {
  const fetchFn = options.fetchImpl !== undefined
    ? options.fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const assets = [
    {
      name: 'ch_PP-OCRv4_det_infer.onnx',
      url: options.detUrl || PPOCR_DET_URL,
      outPath: 'catno-ocr/ch_PP-OCRv4_det_infer.onnx',
      contentType: 'application/octet-stream',
      expectedSha256: PPOCR_DET_SHA256
    },
    {
      name: 'en_PP-OCRv4_rec_infer.onnx',
      url: options.recUrl || PPOCR_REC_URL,
      outPath: 'catno-ocr/en_PP-OCRv4_rec_infer.onnx',
      contentType: 'application/octet-stream',
      expectedSha256: PPOCR_REC_SHA256
    },
    {
      name: 'en_dict.txt',
      url: options.dictUrl || PPOCR_DICT_URL,
      outPath: 'catno-ocr/en_dict.txt',
      contentType: 'text/plain; charset=utf-8',
      expectedSha256: PPOCR_DICT_SHA256
    }
  ];

  const outFiles = [];
  for (const a of assets) {
    const buf = options.ocrDir
      ? fs.readFileSync(path.join(path.resolve(options.ocrDir), a.name))
      : await resolveFetchBytes(fetchFn, a.url, a.name);
    const sha = sha256HexSync(buf);
    if (options.verifyFileDigests !== false && sha !== a.expectedSha256) {
      throw new Error(`${a.name} SHA-256 mismatch: expected ${a.expectedSha256}, got ${sha}`);
    }
    outFiles.push({
      path: a.outPath,
      contentType: a.contentType,
      bytes: buf.length,
      sha256: sha,
      data: buf
    });
  }

  return {
    version: options.version || PPOCR_VERSION,
    files: outFiles
  };
}

/**
 * Fetch (or read from `coverDir`) pinned MobileCLIP-S0 fp16 vision encoder ONNX model, verifying SHA-256 digest.
 * @param {object} [options]
 */
export async function extractCoverEmbedPack(options = {}) {
  const fetchFn = options.fetchImpl !== undefined
    ? options.fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const expectedSha = options.expectedSha256 || MOBILECLIP_VISION_SHA256;
  let buf;
  if (options.coverDir) {
    const dirPath = path.resolve(options.coverDir);
    const primaryPath = path.join(dirPath, 'mobileclip_s0_vision_fp16.onnx');
    const filePath = fs.existsSync(primaryPath) ? primaryPath : path.join(dirPath, 'vision_model_fp16.onnx');
    buf = fs.readFileSync(filePath);
  } else {
    buf = await resolveFetchBytes(fetchFn, options.modelUrl || MOBILECLIP_VISION_URL, 'mobileclip_s0_vision_fp16.onnx');
  }
  const sha = sha256HexSync(buf);
  if (options.verifyFileDigests !== false && sha !== expectedSha) {
    throw new Error(`mobileclip_s0_vision_fp16.onnx SHA-256 mismatch: expected ${expectedSha}, got ${sha}`);
  }
  return {
    version: options.version || MOBILECLIP_VERSION,
    files: [
      {
        path: 'cover-embed/mobileclip_s0_vision_fp16.onnx',
        contentType: 'application/octet-stream',
        bytes: buf.length,
        sha256: sha,
        data: buf
      }
    ]
  };
}

function mapPackFiles(pack) {
  const files = Array.isArray(pack && pack.files) ? pack.files : [];
  return {
    totalBytes: files.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0),
    files: files.map((f) => ({
      path: f.path,
      bytes: f.bytes,
      contentType: f.contentType,
      sha256: f.sha256
    }))
  };
}

/**
 * Build the schemaVersion 1 scanner asset manifest matching PHASE3_CAMERA_SCANNER.md.
 * Preserves the original 4-pack structure when `onnxRuntimePack`/`catnoOcrPack` are omitted.
 * @param {Uint8Array} wasmBytes
 * @param {{ barcodePack?: object, onnxRuntimePack?: object, catnoOcrPack?: object, releaseTag?: string }} [options]
 */
export function buildScannerManifest(wasmBytes, options = {}) {
  const bytes = wasmBytes || buildEngineShellWasmBytes();
  const wasmSha = sha256HexSync(bytes);
  const barcodePack = options.barcodePack && Array.isArray(options.barcodePack.files) && options.barcodePack.files.length > 0
    ? options.barcodePack
    : null;
  const ortPack = options.onnxRuntimePack && Array.isArray(options.onnxRuntimePack.files) && options.onnxRuntimePack.files.length > 0
    ? options.onnxRuntimePack
    : null;
  const ocrPack = options.catnoOcrPack && Array.isArray(options.catnoOcrPack.files) && options.catnoOcrPack.files.length > 0
    ? options.catnoOcrPack
    : null;
  const coverEmbedPack = options.coverEmbedPack && Array.isArray(options.coverEmbedPack.files) && options.coverEmbedPack.files.length > 0
    ? options.coverEmbedPack
    : null;

  const bcMeta = mapPackFiles(barcodePack);
  const packs = [
    {
      id: 'engine-shell',
      title: 'Scanner Engine Shell (Stage 3a)',
      description: 'Minimal single-threaded WASM runtime shell and frame telemetry loop.',
      stage: '3a',
      required: true,
      available: true,
      version: '1.0.0',
      totalBytes: bytes.length,
      files: [
        {
          path: 'engine-shell.wasm',
          bytes: bytes.length,
          contentType: 'application/wasm',
          sha256: wasmSha
        }
      ]
    },
    barcodePack
      ? {
          id: 'barcode-wasm',
          title: 'Barcode / JAN-13 Decoder Pack (ZXing WASM)',
          description: 'Offline EAN-13 / JAN-13 / EAN-8 / UPC-A single-threaded WASM reader for browsers without native BarcodeDetector.',
          stage: '3b',
          required: false,
          requiredWithoutNativeEan13: true,
          available: true,
          version: barcodePack.version || ZXING_WASM_VERSION,
          totalBytes: bcMeta.totalBytes,
          files: bcMeta.files
        }
      : {
          id: 'barcode-wasm',
          title: 'Barcode / JAN-13 Decoder Pack',
          description: 'Offline EAN-13/JAN-13 WASM fallback for browsers without native BarcodeDetector (Planned Stage 3b).',
          stage: '3b',
          required: false,
          available: false,
          version: 'planned-3b',
          totalBytes: 0,
          files: []
        }
  ];

  if (ortPack) {
    const ortMeta = mapPackFiles(ortPack);
    packs.push({
      id: 'onnx-runtime',
      title: 'ONNX Runtime Web (WASM SIMD)',
      description: 'Shared single-threaded ONNX inference runtime for Spine OCR & future Visual Cover Matching.',
      stage: '3b',
      required: false,
      available: true,
      version: ortPack.version || ORT_WASM_VERSION,
      totalBytes: ortMeta.totalBytes,
      files: ortMeta.files
    });
  }

  if (ocrPack) {
    const ocrMeta = mapPackFiles(ocrPack);
    packs.push({
      id: 'catno-ocr',
      title: 'Spine Catalog Number OCR Pack (PP-OCRv4)',
      description: 'Neural text detector & alphanumeric recognizer for CD spines, stacked JP codes & Western catalogs.',
      stage: '3b',
      required: false,
      dependsOn: ['onnx-runtime'],
      available: true,
      version: ocrPack.version || PPOCR_VERSION,
      totalBytes: ocrMeta.totalBytes,
      files: ocrMeta.files
    });
  } else {
    packs.push({
      id: 'catno-ocr',
      title: 'Spine Catalog Number OCR Pack',
      description: 'Compact [A-Z0-9-~] spine & back-insert recognizer for occluded barcodes (Planned Stage 3b).',
      stage: '3b',
      required: false,
      available: false,
      version: 'planned-3b',
      totalBytes: 0,
      files: []
    });
  }

  if (coverEmbedPack) {
    const coverMeta = mapPackFiles(coverEmbedPack);
    packs.push({
      id: 'cover-embed',
      title: 'Front-Cover Visual Matcher Pack (MobileCLIP-S0)',
      description: 'Closed-set MobileCLIP-S0 fp16 embedder with adaptive 3-crop matching for obis, stickers & glare.',
      stage: '3c',
      required: false,
      dependsOn: ['onnx-runtime'],
      available: true,
      version: coverEmbedPack.version || MOBILECLIP_VERSION,
      totalBytes: coverMeta.totalBytes,
      files: coverMeta.files
    });
  } else {
    packs.push({
      id: 'cover-embed',
      title: 'Front-Cover Visual Matcher Pack',
      description: 'Closed-set int8 vision embeddings with dual full/obi-crop index (Planned Stage 3c).',
      stage: '3c',
      required: false,
      available: false,
      version: 'planned-3c',
      totalBytes: 0,
      files: []
    });
  }

  return {
    schemaVersion: 1,
    releaseTag: options.releaseTag || (coverEmbedPack ? 'scanner-assets-v4' : ocrPack ? 'scanner-assets-v3' : barcodePack ? 'scanner-assets-v2' : 'scanner-assets-v1'),
    packs: packs
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      out.outDir = argv[++i];
    } else if (arg === '--tar' && argv[i + 1]) {
      out.tarPath = argv[++i];
    } else if (arg === '--include-barcode-wasm') {
      out.includeBarcodeWasm = true;
    } else if (arg === '--barcode-tgz' && argv[i + 1]) {
      out.barcodeTgz = argv[++i];
      out.includeBarcodeWasm = true;
    } else if (arg === '--include-catno-ocr') {
      out.includeCatnoOcr = true;
    } else if (arg === '--ort-tgz' && argv[i + 1]) {
      out.ortTgz = argv[++i];
      out.includeCatnoOcr = true;
    } else if (arg === '--ocr-dir' && argv[i + 1]) {
      out.ocrDir = argv[++i];
      out.includeCatnoOcr = true;
    } else if (arg === '--include-cover-embed') {
      out.includeCoverEmbed = true;
    } else if (arg === '--cover-dir' && argv[i + 1]) {
      out.coverDir = argv[++i];
      out.includeCoverEmbed = true;
    } else if (arg === '--release-tag' && argv[i + 1]) {
      out.releaseTag = argv[++i];
    }
  }
  return out;
}

export async function runCli(argv = process.argv.slice(2), cliOpts = {}) {
  const { outDir, tarPath, includeBarcodeWasm, barcodeTgz, includeCatnoOcr, ortTgz, ocrDir, includeCoverEmbed, coverDir, releaseTag } = parseArgs(argv);
  if (!outDir) {
    throw new Error('Usage: node scripts/build-scanner-assets.mjs --out <dir> [--tar <tarPath>] [--include-barcode-wasm] [--include-catno-ocr] [--include-cover-embed]');
  }

  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  const wasmBytes = buildEngineShellWasmBytes();
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const pingVal = instance.exports.ping();
  const verVal = instance.exports.version();
  if (pingVal !== 301 || verVal !== 1) {
    throw new Error(`WASM self-check failed: ping=${pingVal}, version=${verVal}`);
  }

  let barcodePack = null;
  if (includeBarcodeWasm) {
    barcodePack = await extractZxingReaderPack({
      tarballPath: barcodeTgz,
      fetchImpl: cliOpts.fetchImpl,
      expectedTarballSha256: cliOpts.expectedTarballSha256,
      verifyFileDigests: cliOpts.verifyFileDigests,
      skipWasmValidate: cliOpts.skipWasmValidate
    });
  }

  let onnxRuntimePack = null;
  let catnoOcrPack = null;
  let coverEmbedPack = null;
  if (includeCatnoOcr || includeCoverEmbed) {
    onnxRuntimePack = await extractOnnxRuntimePack({
      tarballPath: ortTgz,
      fetchImpl: cliOpts.fetchImpl,
      expectedTarballSha256: cliOpts.expectedOrtTarballSha256,
      verifyFileDigests: cliOpts.verifyFileDigests,
      skipWasmValidate: cliOpts.skipWasmValidate
    });
  }
  if (includeCatnoOcr) {
    catnoOcrPack = await extractCatnoOcrPack({
      ocrDir: ocrDir,
      fetchImpl: cliOpts.fetchImpl,
      verifyFileDigests: cliOpts.verifyFileDigests
    });
  }
  if (includeCoverEmbed) {
    coverEmbedPack = await extractCoverEmbedPack({
      coverDir: coverDir,
      fetchImpl: cliOpts.fetchImpl,
      verifyFileDigests: cliOpts.verifyFileDigests
    });
  }

  const manifest = buildScannerManifest(wasmBytes, {
    barcodePack: barcodePack,
    onnxRuntimePack: onnxRuntimePack,
    catnoOcrPack: catnoOcrPack,
    coverEmbedPack: coverEmbedPack,
    releaseTag: releaseTag
  });
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';

  fs.writeFileSync(path.join(resolvedOut, 'engine-shell.wasm'), wasmBytes);
  fs.writeFileSync(path.join(resolvedOut, 'manifest.json'), manifestJson, 'utf8');

  const checksumLines = [
    `${sha256HexSync(wasmBytes)}  engine-shell.wasm`,
    `${sha256HexSync(Buffer.from(manifestJson, 'utf8'))}  manifest.json`
  ];
  const tarEntries = ['manifest.json', 'engine-shell.wasm', 'SHA256SUMS.txt'];

  function writePackFiles(pack, dirEntry) {
    if (!pack) return;
    for (const f of pack.files) {
      const destPath = path.join(resolvedOut, f.path);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, f.data);
      checksumLines.push(`${f.sha256}  ${f.path}`);
    }
    tarEntries.push(dirEntry);
  }
  writePackFiles(barcodePack, 'barcode-wasm');
  writePackFiles(onnxRuntimePack, 'onnx-runtime');
  writePackFiles(catnoOcrPack, 'catno-ocr');
  writePackFiles(coverEmbedPack, 'cover-embed');

  fs.writeFileSync(path.join(resolvedOut, 'SHA256SUMS.txt'), checksumLines.join('\n') + '\n', 'utf8');

  console.log(`Built engine-shell.wasm (${wasmBytes.length} bytes, ping=${pingVal}, version=${verVal}) into ${resolvedOut}`);

  if (tarPath) {
    const resolvedTar = path.resolve(tarPath);
    fs.mkdirSync(path.dirname(resolvedTar), { recursive: true });
    execFileSync(
      'tar',
      ['-czf', resolvedTar, '-C', resolvedOut, ...tarEntries],
      { env: Object.assign({}, process.env, { COPYFILE_DISABLE: '1' }), stdio: 'inherit' }
    );
    const list = execFileSync('tar', ['-tzf', resolvedTar], { encoding: 'utf8' });
    if (list.includes('._')) {
      throw new Error(`Archive unexpectedly contains macOS AppleDouble files:\n${list}`);
    }
    const tarSha = sha256HexSync(fs.readFileSync(resolvedTar));
    console.log(`TAR_PATH=${resolvedTar}`);
    console.log(`ARCHIVE_SHA256=${tarSha}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
