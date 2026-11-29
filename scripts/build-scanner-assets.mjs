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

/**
 * Download (or read local) pinned zxing-wasm@3.1.8 reader pack, verify SHA-256 checksums,
 * validate the single-threaded WebAssembly module, and return in-memory buffers + metadata.
 * @param {object} [options]
 */
export async function extractZxingReaderPack(options = {}) {
  const fetchFn = options.fetchImpl !== undefined
    ? options.fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const targetUrl = options.url || ZXING_WASM_TARBALL_URL;

  let tgzBytes;
  if (options.tarballBytes) {
    tgzBytes = Buffer.isBuffer(options.tarballBytes) ? options.tarballBytes : Buffer.from(options.tarballBytes);
  } else if (options.tarballPath) {
    tgzBytes = fs.readFileSync(path.resolve(options.tarballPath));
  } else {
    if (!fetchFn) throw new Error('No fetch implementation available for zxing-wasm download');
    const res = await fetchFn(targetUrl, { redirect: 'follow' });
    if (!res || !res.ok) {
      throw new Error(`Failed to fetch zxing-wasm tarball (${res ? res.status : 'network error'}) from ${targetUrl}`);
    }
    tgzBytes = Buffer.from(await res.arrayBuffer());
  }

  const expectedTarSha =
    options.expectedTarballSha256 !== undefined
      ? options.expectedTarballSha256
      : (options.tarballBytes ? null : ZXING_WASM_TARBALL_SHA256);

  if (expectedTarSha) {
    const actualTarSha = sha256HexSync(tgzBytes);
    if (actualTarSha !== String(expectedTarSha).toLowerCase()) {
      throw new Error(`zxing-wasm tarball SHA-256 mismatch: expected ${expectedTarSha}, got ${actualTarSha}`);
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-zxing-'));
  try {
    const tgzFile = path.join(tmpRoot, 'zxing-wasm.tgz');
    const stageDir = path.join(tmpRoot, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(tgzFile, tgzBytes);

    execFileSync(
      'tar',
      ['-xzf', tgzFile, '-C', stageDir, 'package/dist/iife/reader/index.js', 'package/dist/reader/zxing_reader.wasm'],
      { stdio: 'pipe' }
    );

    const jsBuf = fs.readFileSync(path.join(stageDir, 'package/dist/iife/reader/index.js'));
    const wasmBuf = fs.readFileSync(path.join(stageDir, 'package/dist/reader/zxing_reader.wasm'));

    if (!options.skipWasmValidate && typeof WebAssembly !== 'undefined' && !WebAssembly.validate(wasmBuf)) {
      throw new Error('zxing_reader.wasm failed WebAssembly.validate');
    }

    const jsSha = sha256HexSync(jsBuf);
    const wasmSha = sha256HexSync(wasmBuf);
    if (options.verifyFileDigests !== false) {
      if (jsSha !== ZXING_READER_JS_SHA256) {
        throw new Error(`zxing-reader.iife.js SHA-256 mismatch: expected ${ZXING_READER_JS_SHA256}, got ${jsSha}`);
      }
      if (wasmSha !== ZXING_READER_WASM_SHA256) {
        throw new Error(`zxing_reader.wasm SHA-256 mismatch: expected ${ZXING_READER_WASM_SHA256}, got ${wasmSha}`);
      }
    }

    return {
      version: options.version || ZXING_WASM_VERSION,
      files: [
        {
          path: 'barcode-wasm/zxing-reader.iife.js',
          contentType: 'application/javascript',
          bytes: jsBuf.length,
          sha256: jsSha,
          data: jsBuf
        },
        {
          path: 'barcode-wasm/zxing_reader.wasm',
          contentType: 'application/wasm',
          bytes: wasmBuf.length,
          sha256: wasmSha,
          data: wasmBuf
        }
      ]
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Build the schemaVersion 1 scanner asset manifest matching PHASE3_CAMERA_SCANNER.md.
 * @param {Uint8Array} wasmBytes
 * @param {{ barcodePack?: { version?: string, files?: Array<object> }, releaseTag?: string }} [options]
 */
export function buildScannerManifest(wasmBytes, options = {}) {
  const bytes = wasmBytes || buildEngineShellWasmBytes();
  const wasmSha = sha256HexSync(bytes);
  const barcodePack = options && options.barcodePack && Array.isArray(options.barcodePack.files) && options.barcodePack.files.length > 0
    ? options.barcodePack
    : null;

  const barcodeTotalBytes = barcodePack
    ? barcodePack.files.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0)
    : 0;
  const barcodeFiles = barcodePack
    ? barcodePack.files.map((f) => ({
        path: f.path,
        bytes: f.bytes,
        contentType: f.contentType,
        sha256: f.sha256
      }))
    : [];

  return {
    schemaVersion: 1,
    releaseTag: options.releaseTag || (barcodePack ? 'scanner-assets-v2' : 'scanner-assets-v1'),
    packs: [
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
            totalBytes: barcodeTotalBytes,
            files: barcodeFiles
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
          },
      {
        id: 'catno-ocr',
        title: 'Spine Catalog Number OCR Pack',
        description: 'Compact [A-Z0-9-~] spine & back-insert recognizer for occluded barcodes (Planned Stage 3b).',
        stage: '3b',
        required: false,
        available: false,
        version: 'planned-3b',
        totalBytes: 0,
        files: []
      },
      {
        id: 'cover-embed',
        title: 'Front-Cover Visual Matcher Pack',
        description: 'Closed-set int8 vision embeddings with dual full/obi-crop index (Planned Stage 3c).',
        stage: '3c',
        required: false,
        available: false,
        version: 'planned-3c',
        totalBytes: 0,
        files: []
      }
    ]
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
    } else if (arg === '--release-tag' && argv[i + 1]) {
      out.releaseTag = argv[++i];
    }
  }
  return out;
}

export async function runCli(argv = process.argv.slice(2), cliOpts = {}) {
  const { outDir, tarPath, includeBarcodeWasm, barcodeTgz, releaseTag } = parseArgs(argv);
  if (!outDir) {
    throw new Error('Usage: node scripts/build-scanner-assets.mjs --out <dir> [--tar <tarPath>] [--include-barcode-wasm]');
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

  const manifest = buildScannerManifest(wasmBytes, {
    barcodePack: barcodePack,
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

  if (barcodePack) {
    for (const f of barcodePack.files) {
      const destPath = path.join(resolvedOut, f.path);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, f.data);
      checksumLines.push(`${f.sha256}  ${f.path}`);
    }
    tarEntries.push('barcode-wasm');
  }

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
