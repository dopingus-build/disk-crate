import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');
const SCHEMA_PATH = path.join(ROOT_DIR, 'worker', 'schema.sql');
const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const SAMPLE_COVER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#38bdf8"/></svg>';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.wasm': 'application/wasm'
};

function createSqliteD1Database() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));

  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...params) {
          return {
            async first() {
              const row = stmt.get(...params);
              return row === undefined ? null : row;
            },
            async all() {
              const results = stmt.all(...params);
              return { results, success: true };
            },
            async run() {
              const info = stmt.run(...params);
              return { success: true, meta: { changes: Number(info.changes) || 0 } };
            }
          };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    queryRaw(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    close() {
      db.close();
    }
  };
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function attachExternalRoutes(context, appOrigin, workerBaseUrl, opts = {}) {
  const authCode = opts.authCode || 'code_alice';
  const stateFlags = opts.stateFlags || {};
  const sampleSheetCsv = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'sample-catalog-sheet.csv'), 'utf8');
  const dupSheetCsv = opts.dupSheetCsv || '';

  await context.route(
    (url) => url.origin + url.pathname === `${workerBaseUrl}/auth/login`,
    async (route) => {
      // Execute real local Worker /auth/login without letting Chromium follow the 302 to live github.com
      const workerRes = await fetch(route.request().url(), { redirect: 'manual' });
      assert.equal(workerRes.status, 302, 'Expected Worker /auth/login to return 302');
      const ghAuthUrl = new URL(workerRes.headers.get('location'));
      assert.equal(ghAuthUrl.origin + ghAuthUrl.pathname, 'https://github.com/login/oauth/authorize');
      assert.equal(ghAuthUrl.searchParams.get('scope'), null, 'GitHub OAuth authorize URL must omit scope');
      assert.equal(ghAuthUrl.searchParams.get('client_id'), 'gh-e2e-client');
      const state = ghAuthUrl.searchParams.get('state');
      const redirectUri = ghAuthUrl.searchParams.get('redirect_uri');
      assert.ok(state && redirectUri);

      const callbackTarget = `${redirectUri}?code=${encodeURIComponent(authCode)}&state=${encodeURIComponent(state)}`;
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><script>window.location.replace(${JSON.stringify(callbackTarget)});</script>`
      });
    }
  );

  await context.route(
    (url) => url.hostname !== '127.0.0.1' && url.hostname !== 'localhost',
    async (route) => {
      const reqUrl = new URL(route.request().url());

      if (reqUrl.href === 'https://raw.githubusercontent.com/alice/cd-metadata/main/index.json') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({
            schemaVersion: 1,
            catalogs: [{ title: 'Alice E2E List', url: `${appOrigin}/docs/sample-catalog.json` }]
          })
        });
        return;
      }

      if (reqUrl.href === 'https://raw.githubusercontent.com/bob/cd-metadata/main/index.json') {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ error: 'Not found' })
        });
        return;
      }

      if (reqUrl.href === 'https://docs.google.com/spreadsheets/d/e2eSheet01/export?format=csv') {
        if (stateFlags.sheetOffline) {
          await route.abort('failed');
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/csv; charset=utf-8',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: sampleSheetCsv
        });
        return;
      }

      if (reqUrl.href === 'https://docs.google.com/spreadsheets/d/e2eDupSheet/export?format=csv') {
        if (stateFlags.dupSheetOffline) {
          await route.abort('failed');
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'text/csv; charset=utf-8',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: dupSheetCsv
        });
        return;
      }

      if (reqUrl.href === 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/index.json') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ schemaVersion: 1, catalogs: [] })
        });
        return;
      }

      if (reqUrl.hostname === 'itunes.apple.com') {
        const term = reqUrl.searchParams.get('term') || '';
        const country = reqUrl.searchParams.get('country') || '';
        const results =
          country === 'jp' && term.includes('yama slash')
            ? [
                {
                  trackName: 'slash',
                  collectionName: 'slash (通常盤)',
                  artistName: 'yama',
                  artworkUrl100: 'https://custom.e2e.example/itunes-100x100bb.svg'
                }
              ]
            : country === 'jp' && term.includes('Scanner E2E Artist')
              ? [
                  {
                    collectionName: 'Scanner E2E Release (通常盤)',
                    artistName: 'Scanner E2E Artist',
                    artworkUrl100: 'https://custom.e2e.example/scanner-e2e-100x100bb.svg'
                  }
                ]
              : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ results })
        });
        return;
      }

      if (reqUrl.hostname === 'musicbrainz.org') {
        if (stateFlags.mbOffline) {
          await route.abort('failed');
          return;
        }
        const queryParam = reqUrl.searchParams.get('query') || '';
        if (reqUrl.pathname === '/ws/2/release/' && queryParam.includes('CPCA-1004')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              releases: [
                {
                  id: '10040000-0000-4000-8000-000000000001',
                  title: 'Breath of Fire III OST',
                  status: 'Official',
                  'label-info': [{ 'catalog-number': 'CPCA-1004' }]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/10040000-0000-4000-8000-000000000001') {
          stateFlags.mbTrackFetchCount = (stateFlags.mbTrackFetchCount || 0) + 1;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              id: '10040000-0000-4000-8000-000000000001',
              title: 'Breath of Fire III OST',
              'label-info': [{ 'catalog-number': 'CPCA-1004' }],
              media: [
                {
                  position: 1,
                  format: 'CD',
                  tracks: [
                    { position: 1, title: "Ryu's Theme", length: 195000, 'artist-credit': [{ name: 'Capcom' }] },
                    { position: 2, title: 'To a Distant Place', length: 242000, 'artist-credit': [{ name: 'Yoshino Aoki' }] }
                  ]
                },
                {
                  position: 2,
                  format: 'CD',
                  tracks: [
                    { position: 1, title: 'Bonus Disk Track', length: 160000, 'artist-credit': [{ name: 'Capcom' }] }
                  ]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/' && queryParam.includes('barcode:4988002901234')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              releases: [
                {
                  id: '24156000-0000-4000-8000-000000000002',
                  title: 'Live Scan Album',
                  barcode: '4988002901234',
                  'artist-credit': [{ name: 'Live Scan Artist' }],
                  'label-info': [{ 'catalog-number': 'LACM-24156' }]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/24156000-0000-4000-8000-000000000002') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              id: '24156000-0000-4000-8000-000000000002',
              title: 'Live Scan Album',
              barcode: '4988002901234',
              'artist-credit': [{ name: 'Live Scan Artist' }],
              'label-info': [{ 'catalog-number': 'LACM-24156' }],
              media: [
                {
                  position: 1,
                  format: 'CD',
                  tracks: [
                    { position: 1, title: 'Scanner Overture', length: 180000 },
                    { position: 2, title: 'Crate Finale', length: 210000 }
                  ]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/' && queryParam.includes('barcode:4988004222221')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              releases: [
                {
                  id: '42222000-0000-4000-8000-000000000003',
                  title: 'Scanner E2E Release',
                  barcode: '4988004222221',
                  'artist-credit': [{ name: 'Scanner E2E Artist' }],
                  'label-info': [{ 'catalog-number': 'E2E-SCN-1' }]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/42222000-0000-4000-8000-000000000003') {
          assert.ok(reqUrl.searchParams.get('inc')?.includes('labels'), 'Expected +labels in MusicBrainz detail query');
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              id: '42222000-0000-4000-8000-000000000003',
              title: 'Scanner E2E Release',
              barcode: '4988004222221',
              'artist-credit': [{ name: 'Scanner E2E Artist' }],
              media: []
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/' && queryParam.includes('barcode:4988002526055')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              releases: [
                {
                  id: '52605500-0000-4000-8000-000000000004',
                  title: 'Sol-fa (romanesque E2E)',
                  status: 'Pseudo-Release',
                  country: 'JP',
                  barcode: '4988002526055',
                  'artist-credit': [{ name: 'Asian Kung-Fu Generation' }],
                  'label-info': [{ 'catalog-number': 'KSCL-737' }]
                },
                {
                  id: '52605500-0000-4000-8000-000000000005',
                  title: 'Sol-fa',
                  status: 'Official',
                  country: 'JP',
                  barcode: '4988002526055',
                  'artist-credit': [{ name: 'Asian Kung-Fu Generation' }],
                  'label-info': [{ 'catalog-number': 'KSCL-737' }]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/52605500-0000-4000-8000-000000000005') {
          assert.ok(reqUrl.searchParams.get('inc')?.includes('labels'), 'Expected +labels in MusicBrainz detail query');
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              id: '52605500-0000-4000-8000-000000000005',
              title: 'Sol-fa',
              'artist-credit': [{ name: 'Asian Kung-Fu Generation' }],
              media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Siren', length: 320000 }] }]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/' && queryParam.includes('SRCL-13050')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              releases: [
                {
                  id: '13050000-0000-4000-8000-000000000006',
                  title: 'Spine OCR Album',
                  status: 'Official',
                  country: 'JP',
                  'artist-credit': [{ name: 'Spine OCR Artist' }],
                  'label-info': [{ 'catalog-number': 'SRCL-13050' }]
                }
              ]
            })
          });
          return;
        }
        if (reqUrl.pathname === '/ws/2/release/13050000-0000-4000-8000-000000000006') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({
              id: '13050000-0000-4000-8000-000000000006',
              title: 'Spine OCR Album',
              'artist-credit': [{ name: 'Spine OCR Artist' }],
              'label-info': [{ 'catalog-number': 'SRCL-13050' }],
              media: [{ position: 1, format: 'CD', tracks: [{ position: 1, title: 'Spine Track One', length: 205000 }] }]
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ releases: [] })
        });
        return;
      }

      if (reqUrl.hostname === 'coverartarchive.org' && reqUrl.pathname.endsWith('/front-500')) {
        await route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: SAMPLE_COVER_SVG
        });
        return;
      }

      if (/^(?:coverartarchive\.org|itunes\.apple\.com)$/.test(reqUrl.hostname)) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ releases: [], images: [], results: [] })
        });
        return;
      }

      if (
        reqUrl.href === 'https://custom.e2e.example/itunes-600x600bb.svg' ||
        reqUrl.href === 'https://custom.e2e.example/scanner-e2e-600x600bb.svg' ||
        reqUrl.href === 'https://custom.e2e.example/owned-cover.svg'
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: SAMPLE_COVER_SVG
        });
        return;
      }

      if (reqUrl.href === 'https://custom.e2e.example/cover.png') {
        await route.fulfill({
          status: 200,
          contentType: 'image/png',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: ONE_BY_ONE_PNG
        });
        return;
      }

      if (reqUrl.href === 'https://custom.e2e.example/paged-catalog.json') {
        const items = [];
        for (let i = 1; i <= 65; i++) {
          const code = String(i).padStart(3, '0');
          items.push({
            id: `e2e-pg-${code}`,
            category: i <= 35 ? 'Game' : 'Anime',
            artist: `Paged Artist ${code}`,
            title: `Paged Album ${code}`,
            regCatNo: `PG-${code}`,
            catalog: `PG-${code}`,
            kana: 'あ',
            filing: `Shelf ${code}`,
            price: '¥1200'
          });
        }
        for (let j = 1; j <= 2; j++) {
          const code = String(j).padStart(3, '0');
          items.push({
            id: `e2e-dig-${code}`,
            category: 'Anime',
            artist: `Digital Artist ${code}`,
            title: `Digital Single ${code}`,
            regCatNo: `DIG-${code}`,
            catalog: `DIG-${code}`,
            kana: 'い',
            filing: 'Streaming only',
            price: 'Digital',
            digitalOnly: true
          });
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ schemaVersion: 1, meta: { title: 'Paged E2E Catalog' }, items })
        });
        return;
      }

      throw new Error(`Unexpected external browser request in offline E2E: ${reqUrl.href}`);
    }
  );
}

function installFakeBarcodeCamera(opts) {
  const options = opts || {};
  if (options.disableNativeBarcodeDetector) {
    try {
      Object.defineProperty(window, 'BarcodeDetector', { value: undefined, configurable: true, writable: true });
    } catch (e) {
      delete window.BarcodeDetector;
    }
  } else if (options.mockNativeBarcodeDetector) {
    window.BarcodeDetector = class MockBrowserBarcodeDetector {
      static async getSupportedFormats() {
        return ['ean_13', 'ean_8', 'upc_a'];
      }
      async detect() {
        return window.__e2eBarcode ? [{ rawValue: window.__e2eBarcode, format: 'ean_13' }] : [];
      }
    };
  }

  window.__e2eCamTracks = [];
  window.__e2eDenyCamera = false;
  window.__e2eBarcode = null;
  window.__e2eSpine = null;
  window.__e2eCoverPattern = false;
  const L_CODES = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const G_CODES = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
  const R_CODES = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
  const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  function drawEan13OnCanvas(ctx, code, w, h) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    if (!code || !/^\d{13}$/.test(code)) {
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(40, 60, w - 80, h - 120);
      return;
    }
    let bits = '101';
    const p = PARITY[Number(code[0])];
    for (let i = 1; i <= 6; i++) bits += (p[i - 1] === 'L' ? L_CODES : G_CODES)[Number(code[i])];
    bits += '01010';
    for (let i = 7; i <= 12; i++) bits += R_CODES[Number(code[i])];
    bits += '101';
    const barW = 4;
    const startX = Math.round((w - bits.length * barW) / 2);
    const topY = Math.round(h * 0.25);
    const barH = Math.round(h * 0.5);
    ctx.fillStyle = '#000000';
    for (let b = 0; b < bits.length; b++) {
      if (bits[b] === '1') ctx.fillRect(startX + b * barW, topY, barW, barH);
    }
  }
  function drawCameraFrame(ctx, barcode, spine, w, h) {
    if (window.__e2eCoverPattern) {
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);
      const side = Math.round(h * 0.78);
      const cx = Math.round((w - side) / 2);
      const cy = Math.round((h - side) / 2);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(cx, cy, side, side);
      ctx.fillStyle = '#06b6d4';
      for (let i = 0; i < 6; i += 2) {
        ctx.fillRect(cx + Math.round((side * i) / 6), cy, Math.round(side / 6), side);
      }
      ctx.fillStyle = '#facc15';
      ctx.beginPath();
      ctx.arc(cx + side / 2, cy + side / 2, side * 0.28, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#111827';
      ctx.font = 'bold 28px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('VIS01', cx + side / 2, cy + side / 2);
      return;
    }
    if (spine && Array.isArray(spine.lines) && spine.lines.length) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.save();
      ctx.translate(w / 2, h / 2);
      if (spine.vertical) ctx.rotate(Math.PI / 2);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 34px Arial, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      const lineGap = 48;
      const startY = -((spine.lines.length - 1) * lineGap) / 2;
      spine.lines.forEach((line, idx) => {
        ctx.fillText(line, 0, startY + idx * lineGap);
      });
      ctx.restore();
      return;
    }
    drawEan13OnCanvas(ctx, barcode, w, h);
  }
  const fakeDevices = {
    async getUserMedia() {
      if (window.__e2eDenyCamera) {
        const denied = new Error('Permission denied');
        denied.name = 'NotAllowedError';
        throw denied;
      }
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      drawCameraFrame(ctx, window.__e2eBarcode, window.__e2eSpine, canvas.width, canvas.height);
      const redrawTimer = setInterval(() => {
        drawCameraFrame(ctx, window.__e2eBarcode, window.__e2eSpine, canvas.width, canvas.height);
      }, 120);
      const stream = canvas.captureStream(15);
      stream.getTracks().forEach((tr) => {
        const origStop = tr.stop.bind(tr);
        tr.stop = () => {
          clearInterval(redrawTimer);
          origStop();
        };
        window.__e2eCamTracks.push(tr);
      });
      return stream;
    }
  };
  try {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: fakeDevices,
      configurable: true
    });
  } catch (e) {
    navigator.mediaDevices = fakeDevices;
  }
}

async function assertNoHorizontalOverflow(page, label) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  assert.ok(
    dims.scrollWidth <= dims.innerWidth,
    `${label}: horizontal overflow detected (${dims.scrollWidth} > ${dims.innerWidth})`
  );
}

async function main() {
  const { default: worker } = await import('../worker/index.mjs');
  const { fetchAndVerifyScannerAssets } = await import('./fetch-scanner-assets.mjs');
  const tmpScannerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-crate-e2e-assets-'));
  await fetchAndVerifyScannerAssets({ outDir: tmpScannerDir });
  let scannerOfflineFlag = false;
  const scannerRequestLog = [];
  const db = createSqliteD1Database();

  const staticServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname.includes('scanner')) {
      scannerRequestLog.push(reqUrl.pathname);
    }
    if (reqUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (reqUrl.pathname.startsWith('/scanner-assets/v1/')) {
      if (scannerOfflineFlag) {
        res.writeHead(503);
        res.end('Offline');
        return;
      }
      const relAsset = reqUrl.pathname.slice('/scanner-assets/v1/'.length);
      const assetPath = path.resolve(tmpScannerDir, relAsset);
      if (!assetPath.startsWith(tmpScannerDir) || !fs.existsSync(assetPath) || fs.statSync(assetPath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(assetPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(assetPath).pipe(res);
      return;
    }
    const relPath = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
    const resolved = path.resolve(ROOT_DIR, '.' + relPath);
    if (!resolved.startsWith(ROOT_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(resolved).pipe(res);
  });

  const e2eUsers = {
    code_alice: { id: 1001, login: 'alice', avatar_url: 'https://avatars.example/alice.png', token: 'gho_e2e_alice' },
    code_bob: { id: 2002, login: 'bob', avatar_url: 'https://avatars.example/bob.png', token: 'gho_e2e_bob' }
  };

  const mockGithubServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && reqUrl.pathname === '/login/oauth/access_token') {
      const payload = JSON.parse(bodyText);
      const u = e2eUsers[payload.code];
      if (!u) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: u.token, token_type: 'bearer', scope: '' }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/user') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const matched = Object.values(e2eUsers).find((u) => u.token === token);
      if (!matched) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: matched.id, login: matched.login, avatar_url: matched.avatar_url }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const pkcs8B64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
  const saPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const saBotEmail = 'cd-hunt-e2e@e2e-project.iam.gserviceaccount.com';
  const sheetBatchUpdates = [];
  const e2eOwnedSheetWrites = [];
  const e2eDupOwnedSheetWrites = [];
  const e2eHuntSheetAppends = [];
  const dupSheetTabs = [{ properties: { sheetId: 0, title: 'Sheet1' } }];
  const dupSheetRows = [
    ['Got it?', 'Aisle / Category', 'Artist / Franchise', 'Title / Release Details', 'Catalog Number'],
    ['FALSE', 'Video Game Soundtracks', 'Capcom (カプコン)', 'Breath of Fire III OST', 'CPCA-1004'],
    ['TRUE', 'Video Game Soundtracks', 'Capcom', 'Breath of Fire III OST (Dup)', 'CPCA-1004'],
    ['FALSE', 'J-Rock', 'Asian Kung-Fu Generation', 'Sol-fa', 'KSCL-737']
  ];
  const dupSheetBatchUpdates = [];
  const e2eDupSheetCsv = [
    'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
    'FALSE,Video Game Soundtracks,Capcom (カプコン),Breath of Fire III OST,CPCA-1004,Look under ブ,"¥3,000",,',
    'TRUE,Video Game Soundtracks,Capcom,Breath of Fire III OST (Dup),CPCA-1004,Look under ブ,"¥3,500",High,Mandarake',
    'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
  ].join('\n');

  const mockGoogleServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ya29.e2e-sheet-token', expires_in: 3600 }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/e2eSheet01/values/A1:I500') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          values: [
            ['CD Hunt Title'],
            ['Got it?', 'Aisle / Category', 'Artist / Franchise', 'Title / Release Details', 'Catalog Number'],
            ['FALSE', 'Video Game Soundtracks', 'Capcom (カプコン)', 'Breath of Fire III OST', 'CPCA-1004']
          ]
        })
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/e2eSheet01/values:batchUpdate') {
      const body = JSON.parse(bodyText);
      sheetBatchUpdates.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ totalUpdatedCells: body.data.length }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/e2eDupSheet/values/A1:I500') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ values: dupSheetRows }));
      return;
    }
    if (req.method === 'GET' && decodeURIComponent(reqUrl.pathname) === '/v4/spreadsheets/e2eDupSheet/values/A1:F3') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ values: dupSheetRows.slice(0, 3) }));
      return;
    }
    if (req.method === 'GET' && decodeURIComponent(reqUrl.pathname) === "/v4/spreadsheets/e2eDupSheet/values/'Owned Collection'!A1:F3") {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ values: [] }));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/e2eDupSheet/values:batchUpdate') {
      const body = JSON.parse(bodyText);
      dupSheetBatchUpdates.push(body);
      for (const item of body.data || []) {
        const m = String(item.range || '').match(/A(\d+)$/);
        if (m) {
          const rowIdx = Number(m[1]) - 1;
          if (dupSheetRows[rowIdx]) {
            dupSheetRows[rowIdx][0] = String(item.values[0][0]);
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ totalUpdatedCells: (body.data || []).length }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/e2eOwnedSheet') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sheets: [{ properties: { sheetId: 77, title: 'Owned' } }] }));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname.startsWith('/v4/spreadsheets/e2eOwnedSheet/values/') && reqUrl.pathname.endsWith(':clear')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === 'PUT' && reqUrl.pathname.startsWith('/v4/spreadsheets/e2eOwnedSheet/values/')) {
      e2eOwnedSheetWrites.push({ path: decodeURIComponent(reqUrl.pathname), body: JSON.parse(bodyText) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ updatedRows: 2 }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/v4/spreadsheets/e2eDupSheet') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sheets: dupSheetTabs }));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/v4/spreadsheets/e2eDupSheet:batchUpdate') {
      const body = JSON.parse(bodyText);
      const reqTitle = body?.requests?.[0]?.addSheet?.properties?.title || 'Owned Collection';
      const created = { properties: { sheetId: 88, title: reqTitle } };
      dupSheetTabs.push(created);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ replies: [{ addSheet: created }] }));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname.startsWith('/v4/spreadsheets/e2eDupSheet/values/') && reqUrl.pathname.endsWith(':clear')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === 'PUT' && reqUrl.pathname.startsWith('/v4/spreadsheets/e2eDupSheet/values/')) {
      e2eDupOwnedSheetWrites.push({ path: decodeURIComponent(reqUrl.pathname), body: JSON.parse(bodyText) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ updatedRows: 1 }));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname.startsWith('/v4/spreadsheets/') && reqUrl.pathname.endsWith(':append')) {
      e2eHuntSheetAppends.push({ path: decodeURIComponent(reqUrl.pathname), body: JSON.parse(bodyText) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ updates: { updatedRows: 1 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const [appOrigin, githubBaseUrl, googleBaseUrl] = await Promise.all([
    listenServer(staticServer),
    listenServer(mockGithubServer),
    listenServer(mockGoogleServer)
  ]);

  let workerBaseUrl = '';
  let collectionBatchPostCount = 0;
  const workerEnv = {
    DB: db,
    ALLOWED_ORIGINS: appOrigin,
    ALLOW_LOCALHOST: 'true',
    APP_REDIRECT_URL: `${appOrigin}/index.html`,
    GITHUB_CLIENT_ID: 'gh-e2e-client',
    GITHUB_CLIENT_SECRET: 'gh-e2e-secret',
    JWT_SECRET: 'e2e-browser-jwt-secret-0123456789abcdef',
    GITHUB_OAUTH_TOKEN_URL: `${githubBaseUrl}/login/oauth/access_token`,
    GITHUB_USER_API_URL: `${githubBaseUrl}/user`,
    GOOGLE_OAUTH_TOKEN_URL: `${googleBaseUrl}/oauth/token`,
    GOOGLE_SHEETS_API_BASE_URL: googleBaseUrl,
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: saBotEmail,
      private_key: saPem,
      token_uri: `${googleBaseUrl}/oauth/token`
    }),
    DAILY_REQ_LIMIT: '80000',
    DAILY_WRITE_LIMIT: '80000',
    USER_HOURLY_WRITE_LIMIT: '60',
    MAX_PAYLOAD_BYTES: '131072',
    PAUSE_SYNC: 'false'
  };

  const workerServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, workerBaseUrl);
    if (req.method === 'POST' && reqUrl.pathname === '/api/collection/batch') {
      collectionBatchPostCount++;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined) {
        headers.set(k, v);
      }
    }
    const init = { method: req.method, headers };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = bodyBuf;

    const workerRes = await worker.fetch(new Request(reqUrl.toString(), init), workerEnv);
    res.statusCode = workerRes.status;
    for (const [k, v] of workerRes.headers.entries()) res.setHeader(k, v);
    res.end(Buffer.from(await workerRes.arrayBuffer()));
  });
  workerBaseUrl = await listenServer(workerServer);

  const browser = await chromium.launch({ headless: true });
  const appUrlWithSync = `${appOrigin}/index.html?syncApi=${encodeURIComponent(workerBaseUrl)}`;

  try {
    // Device A: Desktop + Mobile layout + full OAuth login + edits + reload persistence
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxA, appOrigin, workerBaseUrl);
    const pageA = await ctxA.newPage();
    const pageAErrors = [];
    const requestFailedA = [];
    pageA.on('pageerror', (err) => pageAErrors.push(err.message));
    pageA.on('requestfailed', (req) => requestFailedA.push(`${req.url()}: ${req.failure()?.errorText}`));

    try {
      await pageA.goto(appUrlWithSync);
      await pageA.waitForSelector('#githubAuthBtn:not(.hidden)');
      await assertNoHorizontalOverflow(pageA, 'Signed-out desktop');
      await pageA.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageA, 'Signed-out mobile');
      await pageA.setViewportSize({ width: 1280, height: 800 });

      await pageA.click('#githubAuthBtn');
      await pageA.waitForSelector('#githubSignOutBtn:not(.hidden)');
      await pageA.waitForSelector('#copyAgentLinkBtn:not(.hidden)');
      await pageA.waitForFunction(() => {
        const pill = document.getElementById('syncStatusPill');
        return pill && pill.textContent.includes('@alice') && !pill.textContent.includes('Syncing');
      });
      assert.equal(await pageA.evaluate(() => window.location.hash), '');

      await pageA.waitForSelector('[data-action="load-preset"]');
      assert.ok((await pageA.textContent('#catalogPresetsList')).includes('Alice E2E List'));
      await pageA.click('[data-action="load-preset"]');
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');

      // Toggle sample-01 acquired, switch to 1-Col view, add custom cover in Crate Flip, wait for Synced
      await pageA.click('.check-btn[data-action="toggle-acq"][data-id="sample-01"]');
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');

      await pageA.click('#viewModeBtn');
      await pageA.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');

      await pageA.click('#openCrateFlipBtn');
      await pageA.waitForSelector('#lightboxModal.open');
      await pageA.click('#lbToggleCustomBtn');
      await pageA.selectOption('#customCoverLabel', 'Custom Jacket');
      await pageA.fill('#customCoverInput', 'https://custom.e2e.example/cover.png');
      await pageA.click('#saveCustomCoverBtn');
      await pageA.waitForFunction(() => document.getElementById('lbVariantsList')?.textContent.includes('Custom Jacket'));
      await pageA.click('#closeLightboxBtn');

      await pageA.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));

      // Reload Device A and confirm state survives in real localStorage + sync pull
      await pageA.reload({ waitUntil: 'domcontentloaded' });
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      await pageA.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');
      await pageA.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));
      await pageA.waitForSelector('img[src="https://custom.e2e.example/cover.png"]');
      assert.equal(pageAErrors.length, 0, `Unexpected Device A errors: ${pageAErrors.join('; ')}`);
    } catch (err) {
      console.error('Device A debug:', { url: pageA.url(), errors: pageAErrors, requestFailed: requestFailedA });
      throw err;
    } finally {
      await ctxA.close();
    }

    // Device B: Separate clean context at 375x812 mobile viewport -> signs in -> restores SQLite state
    const ctxB = await browser.newContext({ viewport: { width: 375, height: 812 } });
    await attachExternalRoutes(ctxB, appOrigin, workerBaseUrl);
    const pageB = await ctxB.newPage();
    const pageBErrors = [];
    const requestFailedB = [];
    pageB.on('pageerror', (err) => pageBErrors.push(err.message));
    pageB.on('requestfailed', (req) => requestFailedB.push(`${req.url()}: ${req.failure()?.errorText}`));

    try {
      await pageB.goto(appUrlWithSync);
      await pageB.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageB.click('#githubAuthBtn');
      await pageB.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));
      await pageB.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      await pageB.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');
      await pageB.waitForSelector('img[src="https://custom.e2e.example/cover.png"]');
      await assertNoHorizontalOverflow(pageB, 'Signed-in mobile 375px');

      // Verify immediate visibilitychange keepalive flush beats the 2500ms debounce
      await pageB.click('.check-btn[data-action="toggle-acq"][data-id="sample-01"]');
      await pageB.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');
      await pageB.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });

      const deadline = Date.now() + 1200;
      let persistedUncheck = false;
      while (Date.now() < deadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          const catEntry = Object.values(parsed.catalogs || {})[0];
          if (catEntry && !catEntry.checklist['sample-01']) {
            persistedUncheck = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(persistedUncheck, true, 'Expected keepalive flush on visibilitychange to persist within 1200ms');
      assert.equal(pageBErrors.length, 0, `Unexpected Device B errors: ${pageBErrors.join('; ')}`);
    } catch (err) {
      console.error('Device B debug:', { url: pageB.url(), errors: pageBErrors, requestFailed: requestFailedB });
      throw err;
    } finally {
      await ctxB.close();
    }

    // Device C: Standalone Google Sheet mode + Bot Email Banner + Write-Back + /api/share + Offline CSV Cache + Search/Filters + Crate Flip Swipe + Backup + Duplicate Sheets + Local CSV + Sign-out
    const stateFlags = { sheetOffline: false, dupSheetOffline: false, mbOffline: false, mbTrackFetchCount: 0 };
    const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
    await attachExternalRoutes(ctxC, appOrigin, workerBaseUrl, {
      authCode: 'code_bob',
      stateFlags,
      dupSheetCsv: e2eDupSheetCsv
    });
    const pageC = await ctxC.newPage();
    const pageCErrors = [];
    let latestShareUrl = null;
    pageC.on('pageerror', (err) => pageCErrors.push(err.message));
    pageC.on('response', async (res) => {
      if (res.url().startsWith(`${workerBaseUrl}/api/state`) && res.status() === 200) {
        try {
          const data = await res.json();
          if (data && data.shareUrl) latestShareUrl = data.shareUrl;
        } catch (err) {}
      }
    });

    try {
      await pageC.goto(appUrlWithSync);
      await pageC.waitForSelector('#sheetSyncBotBanner:not(.hidden)');
      const botBannerText = await pageC.textContent('#sheetSyncBotText');
      assert.ok(botBannerText.includes(saBotEmail), `Expected #sheetSyncBotBanner to show ${saBotEmail}`);
      await assertNoHorizontalOverflow(pageC, 'Device C signed-out desktop with Bot Banner');
      await pageC.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageC, 'Device C signed-out mobile 375px with Bot Banner');
      await pageC.setViewportSize({ width: 1280, height: 800 });

      await pageC.click('#githubAuthBtn');
      await pageC.waitForSelector('#copyAgentLinkBtn:not(.hidden)');
      await pageC.waitForFunction(() => {
        const pill = document.getElementById('syncStatusPill');
        return pill && pill.textContent.includes('@bob') && !pill.textContent.includes('Syncing');
      });

      // Paste standalone Google Sheet /edit URL directly (zero JSON) and load it
      await pageC.fill('#catalogUrlInput', 'https://docs.google.com/spreadsheets/d/e2eSheet01/edit?usp=drivesdk');
      await pageC.click('#loadCatalogUrlBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 3');

      // Switch to 1-Col view to verify Priority + Recommended Shops parsed from CSV render cleanly
      await pageC.click('#viewModeBtn');
      await pageC.waitForFunction(() => document.getElementById('albumGrid')?.textContent.includes('Mandarake Grandchaos'));

      // Check off CPCA-1004 -> waits for Synced -> verifies Service Account Sheet write-back + SQLite stripped sheetSync
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 3');
      await pageC.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));

      assert.ok(sheetBatchUpdates.length >= 1, 'Expected Worker to batchUpdate Google Sheet Column A');
      assert.deepEqual(sheetBatchUpdates[sheetBatchUpdates.length - 1].data, [{ range: 'A3', values: [['TRUE']] }]);
      const bobRow = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
      assert.equal(bobRow.length, 1);
      assert.equal(JSON.parse(bobRow[0].state_json).sheetSync, undefined);

      // Click Agent Link & fetch /api/share/<token>?format=markdown from external origin without GitHub credentials
      await pageC.click('#copyAgentLinkBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Copied semi-private Agent status link'));
      assert.ok(latestShareUrl, 'Expected shareUrl from /api/state response');

      const shareMdRes = await fetch(`${latestShareUrl}?format=markdown`, { headers: { Origin: 'https://agent.example' } });
      assert.equal(shareMdRes.status, 200);
      assert.equal(shareMdRes.headers.get('access-control-allow-origin'), '*');
      const shareMd = await shareMdRes.text();
      assert.ok(shareMd.includes('# Disk Crate Live Status (@bob)'));
      assert.ok(shareMd.includes('`sheet-cpca-1004`'));

      // Search, clear, category pills, hunting-only toggle, and empty state reset
      await pageC.fill('#searchInput', 'Sol-fa');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('1 of 3'));
      await pageC.click('#clearSearchBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));
      await pageC.click('[data-action="set-cat"][data-cat="J-Rock / J-Pop"]');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('1 of 3'));
      await pageC.click('[data-action="set-cat"][data-cat="All"]');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));
      await pageC.click('#huntingOnlyBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 2 physical'));
      await pageC.fill('#searchInput', 'zzzz-no-match');
      await pageC.waitForSelector('#emptyState:not(.hidden)');
      await pageC.click('#resetFiltersBtn');
      await pageC.waitForSelector('#emptyState', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));

      // Mobile Crate Flip touch swipe scoping (cover area only, touch-action: pan-y), cleaned Jacket Search URL, & iTunes cover verification
      await pageC.setViewportSize({ width: 375, height: 812 });
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '1 / 4');

      const coverTouchAction = await pageC.evaluate(() => getComputedStyle(document.getElementById('lbCoverFrame')).touchAction);
      assert.equal(coverTouchAction, 'pan-y');

      const item1Href = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(item1Href.includes('CPCA-1004 Capcom Breath of Fire III Original Soundtrack 通常盤 CD'));
      assert.equal(item1Href.includes('2-CD Set'), false);

      async function dispatchRealTouchSwipe(selector, dx, dy) {
        await pageC.evaluate(({ sel, deltaX, deltaY }) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('Missing element for touch swipe: ' + sel);
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const rect = el.getBoundingClientRect();
          const startX = rect.left + rect.width / 2;
          const startY = rect.top + rect.height / 2;
          const endX = startX + deltaX;
          const endY = startY + deltaY;
          const tStart = new Touch({
            identifier: 1,
            target: el,
            clientX: startX,
            clientY: startY,
            screenX: startX,
            screenY: startY,
            pageX: startX,
            pageY: startY
          });
          el.dispatchEvent(new TouchEvent('touchstart', {
            bubbles: true,
            cancelable: true,
            composed: true,
            touches: [tStart],
            targetTouches: [tStart],
            changedTouches: [tStart]
          }));
          const tEnd = new Touch({
            identifier: 1,
            target: el,
            clientX: endX,
            clientY: endY,
            screenX: endX,
            screenY: endY,
            pageX: endX,
            pageY: endY
          });
          el.dispatchEvent(new TouchEvent('touchend', {
            bubbles: true,
            cancelable: true,
            composed: true,
            touches: [],
            targetTouches: [],
            changedTouches: [tEnd]
          }));
        }, { sel: selector, deltaX: dx, deltaY: dy });
      }

      // Swiping horizontally outside cover (#lbFiling in .lb-details) must NOT flip Crate Flip
      await dispatchRealTouchSwipe('#lbFiling', -100, 0);
      assert.equal(await pageC.textContent('#lbCounter'), '1 / 4');

      // Vertical scroll gesture inside cover area (#lbArtBox) must NOT flip Crate Flip
      await dispatchRealTouchSwipe('#lbArtBox', -60, 140);
      assert.equal(await pageC.textContent('#lbCounter'), '1 / 4');

      // Horizontal swipe on #lbArtBox bubbles cleanly to #lbCoverFrame -> advances to yama (2 / 4) & resolves mocked iTunes SVG cover
      await dispatchRealTouchSwipe('#lbArtBox', -100, 4);
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '2 / 4');
      await pageC.waitForSelector('#lbArtBox img[src="https://custom.e2e.example/itunes-600x600bb.svg"]');
      const item2Href = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(item2Href.includes('SRCL-12539 yama slash 通常盤 CD'));
      assert.equal(item2Href.includes('Gundam'), false);

      // Horizontal swipe right on #lbArtBox returns to 1 / 4
      await dispatchRealTouchSwipe('#lbArtBox', 100, -4);
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '1 / 4');

      // Lazy Track List fetch on 375px mobile viewport + horizontal overflow assertion
      await pageC.click('#lbTracksToggleBtn');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'MusicBrainz · CPCA-1004');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('lbTracksList')?.innerHTML || '';
        return html.includes("Ryu's Theme") && html.includes('Disc 2 · CD') && html.includes('Bonus Disk Track');
      });
      const mobileTracksOverflow = await pageC.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(mobileTracksOverflow, false, 'Mobile 375px Crate Flip with expanded tracks must not overflow horizontally');

      // Wrap backwards to digital-only Hanatan (4 / 4) and verify digital Jacket Search string
      await pageC.click('#lbPrevBtn');
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '4 / 4');
      const digHref = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(digHref.includes('Hanatan gradation ジャケット'));
      assert.equal(digHref.includes('通常盤 CD'), false);

      await pageC.click('#closeLightboxBtn');
      await pageC.waitForSelector('#lightboxModal', { state: 'hidden' });
      await pageC.setViewportSize({ width: 1280, height: 800 });

      // Backup & Restore modal export + import + SQLite sync
      await pageC.click('#backupBtn');
      await pageC.waitForSelector('#backupModal.open');
      const backupPayload = JSON.parse(await pageC.inputValue('#backupTextarea'));
      assert.equal(backupPayload.checklist['sheet-cpca-1004'], true);
      backupPayload.checklist['sheet-kscl-737'] = true;
      await pageC.fill('#backupTextarea', JSON.stringify(backupPayload));
      await pageC.click('#importBackupBtn');
      await pageC.waitForSelector('#backupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 / 3');
      const backupDeadline = Date.now() + 4500;
      let syncedBackupKscl = false;
      while (Date.now() < backupDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          const hasKscl = Object.values(parsed.catalogs || {}).some((c) => c && c.checklist && c.checklist['sheet-kscl-737']);
          if (hasKscl) {
            syncedBackupKscl = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedBackupKscl, true, 'Expected Backup import to sync sheet-kscl-737 to SQLite');

      // Flip Google Sheet + MusicBrainz offline and reload Chromium -> restores offline CSV cache + real IndexedDB tracklist without refetching
      stateFlags.sheetOffline = true;
      stateFlags.mbOffline = true;
      const mbFetchesBeforeReload = stateFlags.mbTrackFetchCount;
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 / 3');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Loaded cached Google Sheet (offline)'));

      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'MusicBrainz · CPCA-1004');
      await pageC.waitForFunction(() => (document.getElementById('lbTracksList')?.innerHTML || '').includes("Ryu's Theme"));
      assert.equal(stateFlags.mbTrackFetchCount, mbFetchesBeforeReload, 'Offline reload must restore tracks from IndexedDB without network fetch');

      // Manual paste override -> Custom badge, IndexedDB persistence, & #searchInput track search match chip
      await pageC.click('#lbEditTracksBtn');
      await pageC.waitForSelector('#lbTrackEditorDrawer:not(.hidden)');
      await pageC.fill('#lbTrackEditorInput', '1. Custom E2E Track (3:33)\n2. Hidden B-Side Track (4:44)');
      await pageC.waitForFunction(() => document.getElementById('lbTrackEditorPreview')?.textContent === '2 tracks');
      await pageC.click('#saveManualTracksBtn');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'Custom');
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForSelector('#lightboxModal', { state: 'hidden' });

      await pageC.fill('#searchInput', 'Hidden B-Side Track');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 1'));
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('Hidden B-Side Track'));
      await pageC.click('#clearSearchBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));

      // Load duplicate Google Sheet e2eDupSheet -> auto-deduplicates 3 rows into 2 physical items & reconciles duplicate rows
      await pageC.click('#openCatalogLoaderBtn');
      await pageC.waitForSelector('#catalogLoaderScreen:not(.hidden)');
      await pageC.fill('#catalogUrlInput', 'https://docs.google.com/spreadsheets/d/e2eDupSheet/edit');
      await pageC.click('#loadCatalogUrlBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Merged 1 duplicate row (CPCA-1004)'));

      async function waitForDupBatchUpdateCount(minLen) {
        const dl = Date.now() + 4500;
        while (Date.now() < dl) {
          if (dupSheetBatchUpdates.length >= minLen) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for dupSheetBatchUpdates >= ${minLen} (got ${dupSheetBatchUpdates.length})`);
      }

      await waitForDupBatchUpdateCount(1);
      assert.equal(dupSheetRows[1][0], 'TRUE');
      assert.equal(dupSheetRows[2][0], 'TRUE');

      const beforeUncheck = dupSheetBatchUpdates.length;
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 2');
      await waitForDupBatchUpdateCount(beforeUncheck + 1);
      assert.deepEqual(dupSheetBatchUpdates[dupSheetBatchUpdates.length - 1].data, [
        { range: 'A2', values: [['FALSE']] },
        { range: 'A3', values: [['FALSE']] }
      ]);

      const beforeRecheck = dupSheetBatchUpdates.length;
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await waitForDupBatchUpdateCount(beforeRecheck + 1);
      assert.deepEqual(dupSheetBatchUpdates[dupSheetBatchUpdates.length - 1].data, [
        { range: 'A2', values: [['TRUE']] },
        { range: 'A3', values: [['TRUE']] }
      ]);

      const dupShareMd = await (await fetch(`${latestShareUrl}?format=markdown`, { headers: { Origin: 'https://agent.example' } })).text();
      assert.ok(dupShareMd.includes('`sheet-cpca-1004`'));
      assert.equal(dupShareMd.includes('sheet-cpca-1004-2'), false);

      stateFlags.dupSheetOffline = true;
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => {
        const msg = document.getElementById('toast')?.textContent || '';
        return msg.includes('Loaded cached Google Sheet (offline)') && msg.includes('Merged 1 duplicate row (CPCA-1004)');
      });

      // ── Phase 2 Collection Mode, MB Lookup, Cross-Ref, Graduation, Custom Cover Keepalive, Merge, Quick Filters & Tombstones ──
      await pageC.click('#modeCollectionBtn');
      await pageC.waitForSelector('#addReleaseBtn:not(.hidden)');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 releases · 0 tracks');

      // MusicBrainz release lookup inside #releaseFormModal -> applies candidate catNo & tracks, then cancels cleanly
      stateFlags.mbOffline = false;
      await pageC.click('#addReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#releaseLookupInput', 'CPCA-1004');
      await pageC.click('#releaseLookupBtn');
      await pageC.waitForSelector('.lookup-cand-btn[data-lookup-idx="0"]');
      await pageC.click('.lookup-cand-btn[data-lookup-idx="0"]');
      assert.equal(await pageC.inputValue('#rfCatNo'), 'CPCA-1004');
      assert.ok((await pageC.inputValue('#rfTracksInput')).includes("Ryu's Theme"));
      await pageC.click('#cancelReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      stateFlags.mbOffline = true;

      await pageC.click('#addReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#rfArtist', 'E2E Artist');
      await pageC.fill('#rfTitle', 'E2E Collection Disc');
      await pageC.fill('#rfCatNo', 'E2E-1001');
      await pageC.fill('#rfCategory', 'Game');
      await pageC.fill('#rfNotes', 'Initial E2E copy');
      await pageC.fill('#rfTracksInput', '1. Custom E2E Track (3:33)\n2. Hidden B-Side Track (4:44)');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 release · 2 tracks');

      const ownedSyncDeadline = Date.now() + 4500;
      let syncedOwnedAdd = false;
      while (Date.now() < ownedSyncDeadline) {
        const rows = db.queryRaw("SELECT release_id, data_json, deleted_at FROM owned_releases WHERE github_id = '2002' AND release_id = 'own-e2e-1001'");
        if (rows.length === 1 && rows[0].deleted_at === null && JSON.parse(rows[0].data_json).catNo === 'E2E-1001') {
          syncedOwnedAdd = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedOwnedAdd, true, 'Expected Collection release E2E-1001 to sync to SQLite owned_releases');

      // Verify auto-sync created 'Owned Collection' (#gid=88) 2nd tab on active Hunt Sheet e2eDupSheet without overwriting Sheet1
      const dupAutoSheetDeadline = Date.now() + 4500;
      while (Date.now() < dupAutoSheetDeadline && e2eDupOwnedSheetWrites.length === 0) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(e2eDupOwnedSheetWrites.length >= 1, 'Expected Collection add to auto-sync to 2nd tab of Hunt Sheet');
      assert.ok(e2eDupOwnedSheetWrites[0].path.includes('Owned Collection'));
      assert.equal(e2eDupOwnedSheetWrites[0].body.values.length, 2);
      assert.equal(e2eDupOwnedSheetWrites[0].body.values[0].length, 11);
      assert.equal(dupSheetTabs.length, 2);

      // Switch to Hunt mode -> verify Tracks Owned overlap badge renders from shared manual tracklist + graduate CPCA-1004
      await pageC.click('#modeHuntBtn');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('Tracks Owned: 2/2'));
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => (document.getElementById('lbOwnedCrossRefBox')?.innerHTML || '').includes('E2E-1001'));
      await pageC.click('#lbGraduateBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('✓ Owned'));

      // Switch to Collection -> reload page with ?mode=collection (offline IndexedDB restore) & assert zero 375px mobile overflow
      await pageC.click('#modeCollectionBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForSelector('#addReleaseBtn:not(.hidden)');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('E2E-1001'));

      await pageC.setViewportSize({ width: 375, height: 812 });
      const colMobileOverflow = await pageC.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(colMobileOverflow, false, 'Mobile 375px Collection mode must not overflow horizontally');
      await pageC.setViewportSize({ width: 1280, height: 800 });

      // Add custom cover in Collection Crate Flip -> flush immediately via visibilitychange keepalive -> verify SQLite + /api/share?include=collection stripping
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.click('#lbToggleCustomBtn');
      await pageC.fill('#customCoverInput', 'https://custom.e2e.example/owned-cover.svg');
      await pageC.selectOption('#customCoverLabel', { index: 0 });
      await pageC.click('#saveCustomCoverBtn');
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Pending...'));

      await pageC.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });

      const coverSyncDeadline = Date.now() + 1200;
      let syncedCustomCover = false;
      while (Date.now() < coverSyncDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '2002'");
        if (rows.some((r) => (r.data_json || '').includes('owned-cover.svg'))) {
          syncedCustomCover = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(syncedCustomCover, true, 'Expected Collection custom cover keepalive flush within 1200ms');

      const shareWithColJson = await (
        await fetch(`${latestShareUrl}?include=collection`, { headers: { Origin: 'https://agent.example' } })
      ).json();
      assert.equal(shareWithColJson.collection.count, 2);
      assert.equal(shareWithColJson.collection.items.some((it) => it.catNo === 'E2E-1001'), true);
      assert.equal(JSON.stringify(shareWithColJson).includes('owned-cover.svg'), false);

      // Backup Modal: Copy Collection Agent Link + JSON Merge import (adds trackless/noteless E2E-MRG-1 -> 3 releases)
      await pageC.click('#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');
      await pageC.click('#copyCollectionAgentLinkBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Copied Agent Collection status link'));
      await pageC.fill(
        '#collectionBackupTextarea',
        JSON.stringify({
          schemaVersion: 1,
          items: [{ id: 'own-e2e-mrg-1', artist: 'Merge Artist', title: 'Merge Album', category: 'Rock', catNo: 'E2E-MRG-1' }]
        })
      );
      await pageC.click('#importCollectionMergeBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('3 releases'));

      // Exercise Collection Quick Filters (#collectionQuickFilters)
      await pageC.click('#collectionQuickFilters [data-filter="missing-tracks"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-MRG-1') && !html.includes('E2E-1001');
      });
      await pageC.click('#collectionQuickFilters [data-filter="has-notes"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && !html.includes('E2E-MRG-1');
      });
      await pageC.click('#collectionQuickFilters [data-filter="has-tracks"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && !html.includes('E2E-MRG-1');
      });
      await pageC.click('#collectionQuickFilters [data-filter="all"]');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('E2E-MRG-1'));

      // Edit first release & soft-delete active release -> verify tombstone synced to SQLite
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.click('#lbEditReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#rfNotes', 'Edited E2E note');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      assert.ok((await pageC.textContent('#lbCatalogText')).includes('CPCA-1004'));
      await pageC.click('#lbDeleteReleaseBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.click('#closeLightboxBtn');

      const delDeadline = Date.now() + 4500;
      let sawTombstone = false;
      while (Date.now() < delDeadline) {
        const rows = db.queryRaw("SELECT deleted_at FROM owned_releases WHERE github_id = '2002' AND deleted_at IS NOT NULL");
        if (rows.length === 1) {
          sawTombstone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(sawTombstone, true, 'Expected Collection soft-delete to persist deleted_at tombstone in SQLite');

      await pageC.click('#modeHuntBtn');
      await pageC.waitForSelector('#openCatalogLoaderBtn:not(.hidden)');

      // Batch Graduate (#batchGraduateBtn) on checked un-owned Hunt items sheet-cpca-1004 (soft-deleted earlier) and sheet-kscl-737
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-kscl-737"]');
      await pageC.waitForSelector('#batchGraduateBtn:not(.hidden)');
      assert.equal(await pageC.textContent('#batchGraduateBtn'), 'Move Found to Collection (2)');
      await pageC.click('#batchGraduateBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Added 2 releases to Owned Collection'));
      await pageC.waitForSelector('#batchGraduateBtn', { state: 'hidden' });
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('✓ Owned'));

      // Gap 4: Collection Backup Download + real <input type="file"> Replace All + Owned Sheet two-way push
      await pageC.click('#modeCollectionBtn');
      await pageC.waitForSelector('#collectionBackupBtn:not(.hidden)');
      await pageC.click('#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');

      await pageC.click('#downloadCollectionJsonBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Downloaded owned-collection.json'));

      const replacePayload = {
        schemaVersion: 1,
        items: [
          {
            id: 'own-e2e-1001',
            artist: 'E2E Artist',
            title: 'E2E Collection Disc',
            category: 'Game',
            catNo: 'E2E-1001',
            tracks: [
              { disc: 1, mediaType: 'CD', number: 1, title: 'Custom E2E Track' },
              { disc: 1, mediaType: 'CD', number: 2, title: 'Hidden B-Side Track' }
            ],
            trackSource: 'manual',
            customCovers: { variants: [{ url: 'https://custom.e2e.example/owned-cover.svg', label: 'Custom', source: 'custom' }], selectedIndex: 0 },
            selectedVariant: { url: 'https://custom.e2e.example/owned-cover.svg', label: 'Custom', selectedIndex: 0 }
          },
          {
            id: 'own-e2e-repl-2',
            artist: 'Replace Artist',
            title: 'Replaced Album',
            category: 'Anime',
            catNo: 'E2E-REPL-2'
          }
        ]
      };
      await pageC.setInputFiles('#collectionJsonFileInput', {
        name: 'collection-replace.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(replacePayload), 'utf8')
      });
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Loaded collection-replace.json'));
      await pageC.click('#importCollectionReplaceBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');

      const replaceDeadline = Date.now() + 4500;
      let replaceSynced = false;
      while (Date.now() < replaceDeadline) {
        const rows = db.queryRaw("SELECT release_id, deleted_at FROM owned_releases WHERE github_id = '2002'");
        const activeIds = rows.filter((r) => r.deleted_at === null).map((r) => r.release_id);
        const mrgRow = rows.find((r) => r.release_id === 'own-e2e-mrg-1');
        if (activeIds.includes('own-e2e-1001') && activeIds.includes('own-e2e-repl-2') && mrgRow && mrgRow.deleted_at !== null) {
          replaceSynced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(replaceSynced, true, 'Expected Replace All import to persist active releases and tombstones in SQLite');

      await pageC.click('#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');
      await pageC.waitForSelector('#ownedSheetBotBanner:not(.hidden)');
      assert.ok((await pageC.textContent('#ownedSheetBotBanner')).includes(saBotEmail));
      await pageC.fill('#ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/e2eOwnedSheet/edit#gid=77');
      await pageC.click('#pushOwnedSheetBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Synced 2 owned row(s) to Google Sheet'));
      assert.ok(e2eOwnedSheetWrites.length >= 1, 'Expected Owned Google Sheet write');
      assert.equal(e2eOwnedSheetWrites[e2eOwnedSheetWrites.length - 1].body.values.length, 3);
      assert.equal(e2eOwnedSheetWrites.length > 0 && e2eOwnedSheetWrites[e2eOwnedSheetWrites.length - 1].body.values[0].length, 11);
      const userStateDeadline = Date.now() + 3000;
      let syncedOwnedUrlToD1 = false;
      while (Date.now() < userStateDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
        if (rows[0] && (rows[0].state_json || '').includes('e2eOwnedSheet/edit#gid=77')) {
          syncedOwnedUrlToD1 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(syncedOwnedUrlToD1, true, 'Expected ownedSheetUrl preference to sync to Cloudflare D1 user_state');
      await pageC.click('#closeCollectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });

      await pageC.click('#modeHuntBtn');
      await pageC.waitForSelector('#openCatalogLoaderBtn:not(.hidden)');

      // Local .csv upload via real <input type="file"> + Sign-out keeps local progress
      await pageC.click('#openCatalogLoaderBtn');
      await pageC.waitForSelector('#catalogLoaderScreen:not(.hidden)');
      await pageC.setInputFiles('#catalogFileInput', {
        name: 'local-dup.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(e2eDupSheetCsv, 'utf8')
      });
      await pageC.waitForSelector('#catalogLoaderScreen', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => {
        const msg = document.getElementById('toast')?.textContent || '';
        return msg.includes('Loaded local CSV: local-dup.csv') && msg.includes('Merged 1 duplicate row (CPCA-1004)');
      });

      await pageC.click('#githubSignOutBtn');
      await pageC.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageC.waitForSelector('#copyAgentLinkBtn', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Signed out of cloud sync'));
      assert.equal(await pageC.textContent('#progressBadge'), '1 / 2');
      assert.equal(pageCErrors.length, 0, `Unexpected Device C errors: ${pageCErrors.join('; ')}`);
    } catch (err) {
      console.error('Device C debug:', { url: pageC.url(), errors: pageCErrors });
      throw err;
    } finally {
      await ctxC.close();
    }

    // ── Gap 2: Device C2 clean Chromium context at 375x812 signs in as @bob -> converges Owned Collection & offline reload ──
    const ctxC2 = await browser.newContext({ viewport: { width: 375, height: 812 } });
    await attachExternalRoutes(ctxC2, appOrigin, workerBaseUrl, { authCode: 'code_bob' });
    const pageC2 = await ctxC2.newPage();
    const pageC2Errors = [];
    pageC2.on('pageerror', (err) => pageC2Errors.push(err.message));

    try {
      await pageC2.goto(`${appOrigin}/index.html?mode=collection&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageC2.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageC2.click('#githubAuthBtn');
      await pageC2.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageC2.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');
      await pageC2.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && html.includes('E2E-REPL-2') && !html.includes('E2E-MRG-1');
      });
      await pageC2.waitForSelector('img[src="https://custom.e2e.example/owned-cover.svg"]');
      await pageC2.click('#collectionBackupBtn');
      await pageC2.waitForSelector('#collectionBackupModal.open');
      assert.equal(await pageC2.inputValue('#ownedSheetUrlInput'), 'https://docs.google.com/spreadsheets/d/e2eOwnedSheet/edit#gid=77');
      assert.equal(await pageC2.isChecked('#ownedSheetAutoSyncCheckbox'), true);
      await pageC2.click('#closeCollectionBackupBtn');
      await pageC2.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await assertNoHorizontalOverflow(pageC2, 'Device C2 multi-device Collection mobile 375px');

      // Block Worker network requests & reload -> restores converged Collection cleanly from Chromium IndexedDB offline
      await ctxC2.route((url) => url.origin === workerBaseUrl, (route) => route.abort('failed'));
      await pageC2.reload({ waitUntil: 'domcontentloaded' });
      await pageC2.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');
      await pageC2.waitForSelector('img[src="https://custom.e2e.example/owned-cover.svg"]');
      assert.equal(pageC2Errors.length, 0, `Unexpected Device C2 errors: ${pageC2Errors.join('; ')}`);
    } catch (err) {
      console.error('Device C2 debug:', { url: pageC2.url(), errors: pageC2Errors });
      throw err;
    } finally {
      await ctxC2.close();
    }

    // ── Device D: Forced zxing-wasm@3.1.8 Web Worker E2E, Offline Decode, visibilitychange Teardown, Hunt Mark Acquired, Online CatNo->Owned Upgrade, Batch Commit -> SQLite, Partial Delete, & Wipe ──
    const deviceDStateFlags = { mbOffline: false };
    const ctxD = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxD, appOrigin, workerBaseUrl, { authCode: 'code_alice', stateFlags: deviceDStateFlags });
    await ctxD.addInitScript(installFakeBarcodeCamera, { disableNativeBarcodeDetector: true });
    const pageD = await ctxD.newPage();
    const pageDErrors = [];
    pageD.on('pageerror', (err) => pageDErrors.push(err.message));

    try {
      scannerRequestLog.length = 0;
      await pageD.goto(appUrlWithSync);
      await pageD.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageD.click('#githubAuthBtn');
      await pageD.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');
      assert.equal(scannerRequestLog.length, 0, 'Startup & signed-in Hunt hydration must fetch 0 scanner files');

      // Switch to Collection & seed Owned release with barcode
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForSelector('#openScannerBtn:not(.hidden)');
      await pageD.click('#addReleaseBtn');
      await pageD.waitForSelector('#releaseFormModal.open');
      await pageD.fill('#rfArtist', 'Scanner E2E Artist');
      await pageD.fill('#rfTitle', 'Scanner E2E Release');
      await pageD.fill('#rfCatNo', 'E2E-SCN-1');
      await pageD.fill('#rfBarcode', '4547366611397');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 release · 0 tracks');
      assert.equal(scannerRequestLog.length, 0, 'Collection writes must fetch 0 scanner files before opt-in');

      // Open Scan -> Gate must require 2 packs (~962.0 KB) when native BarcodeDetector is absent; ZERO WASM fetched yet
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerModal.open');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForFunction(() => {
        const txt = document.getElementById('scannerGateSizeText')?.textContent || '';
        return txt.includes('962.0 KB') && txt.includes('2 packs');
      });
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm') || p.endsWith('zxing_reader.wasm')), false);
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), false);

      // Camera permission denied -> downloads engine-shell + barcode-wasm -> Restart Camera recovers into WASM Live (ZXing)
      await pageD.evaluate(() => { window.__e2eDenyCamera = true; });
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('zxing-reader.iife.js')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('zxing_reader.wasm')), true);
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), true);
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('ZXing Barcode Ready'));
      await pageD.waitForSelector('#scannerCamError:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerCamError')).toLowerCase().includes('denied'));

      await pageD.evaluate(() => { window.__e2eDenyCamera = false; });
      await pageD.click('#scannerStartCamBtn');
      await pageD.waitForSelector('#scannerCamError', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      await pageD.waitForFunction(() => parseInt(document.getElementById('scannerFrameCounter')?.textContent || '0', 10) >= 1);

      async function assertReticleCenteredInVideo(label) {
        const box = await pageD.evaluate(() => {
          const wrap = document.querySelector('.scanner-viewfinder-wrap')?.getBoundingClientRect();
          const video = document.getElementById('scannerVideo')?.getBoundingClientRect();
          const reticle = document.getElementById('scannerReticle')?.getBoundingClientRect();
          const rLabel = document.getElementById('scannerReticleLabel')?.getBoundingClientRect();
          return { wrap, video, reticle, rLabel };
        });
        assert.ok(box.wrap && box.video && box.reticle && box.rLabel, `${label}: missing viewfinder elements`);
        assert.ok(box.video.width > 100 && box.video.height > 100, `${label}: video must have non-zero size`);
        assert.ok(box.reticle.left >= box.video.left - 1 && box.reticle.right <= box.video.right + 1, `${label}: reticle must sit horizontally inside video`);
        assert.ok(box.reticle.top >= box.video.top - 1 && box.reticle.bottom <= box.video.bottom + 1, `${label}: reticle must sit vertically inside video`);
        assert.ok(box.rLabel.bottom <= box.wrap.bottom + 1 && box.rLabel.top >= box.wrap.top - 1, `${label}: reticle label must sit inside viewfinder wrap`);
        const vidCx = box.video.left + box.video.width / 2;
        const vidCy = box.video.top + box.video.height / 2;
        const retCx = box.reticle.left + box.reticle.width / 2;
        const retCy = box.reticle.top + box.reticle.height / 2;
        assert.ok(Math.abs(retCx - vidCx) <= 2, `${label}: reticle X centered (${retCx} vs ${vidCx})`);
        assert.ok(Math.abs(retCy - vidCy) <= 2, `${label}: reticle Y centered (${retCy} vs ${vidCy})`);
      }

      await assertReticleCenteredInVideo('Desktop Scanner Viewfinder');

      // Check 375x812 mobile responsiveness while Scan modal is open
      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal');
      await assertReticleCenteredInVideo('Mobile 375px Scanner Viewfinder');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      // Background tab visibilitychange while camera + ZXing Worker are live -> closes modal & stops every stream track
      await pageD.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      const endedOnHidden = await pageD.evaluate(() =>
        window.__e2eCamTracks.length > 0 && window.__e2eCamTracks.every((tr) => tr.readyState === 'ended')
      );
      assert.equal(endedOnHidden, true, 'visibilitychange hidden must close scanner and stop all camera tracks');

      // Reopen 100% offline -> opens straight into WASM Live (ZXing) with ZERO network fetches & decodes live canvas barcode offline
      scannerOfflineFlag = true;
      deviceDStateFlags.mbOffline = true;
      await pageD.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
      });
      const reqCountBeforeOffline = scannerRequestLog.length;
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      assert.equal(
        scannerRequestLog.slice(reqCountBeforeOffline).some((p) =>
          p.includes('engine-shell.wasm') || p.includes('zxing-reader.iife.js') || p.includes('zxing_reader.wasm')
        ),
        false,
        'Offline reopen must load all WASM/JS packs from Cache Storage without network requests'
      );

      await pageD.evaluate(() => { window.__e2eBarcode = '4988003111113'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Offline'));
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerBatchList')?.innerHTML || '';
        return html.includes('4988003111113') && html.includes('Code Only');
      });
      await pageD.evaluate(() => {
        window.__e2eBarcode = null;
        delete navigator.onLine;
      });
      await pageD.click('#scannerClearBatchBtn');
      scannerOfflineFlag = false;
      deviceDStateFlags.mbOffline = false;

      // Manual barcode lookup matches seeded Owned release locally and resolves its cover art thumbnail
      await pageD.fill('#scannerManualInput', '4547366611397');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD.waitForFunction(() => {
        const img = document.querySelector('.scanner-hero-card--owned .scanner-thumb img');
        return Boolean(img && img.getAttribute('src')?.includes('scanner-e2e'));
      });

      // Close modal -> stops camera stream tracks cleanly
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      const allEnded = await pageD.evaluate(() =>
        window.__e2eCamTracks.length > 0 && window.__e2eCamTracks.every((tr) => tr.readyState === 'ended')
      );
      assert.equal(allEnded, true, 'Closing scanner modal must stop all active camera tracks');

      // Corrupted Cache Storage recovery -> test BOTH engine-shell.wasm and barcode-wasm/zxing_reader.wasm corruption
      await pageD.evaluate(async () => {
        const cache = await caches.open('disk-crate-scanner-assets-v1');
        const targetUrl = new URL('./scanner-assets/v1/engine-shell.wasm', window.location.href).href;
        await cache.put(targetUrl, new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }));
      });
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForSelector('#scannerGateError:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerGateError')).toLowerCase().includes('corrupted'));
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.evaluate(async () => {
        const cache = await caches.open('disk-crate-scanner-assets-v1');
        const targetUrl = new URL('./scanner-assets/v1/barcode-wasm/zxing_reader.wasm', window.location.href).href;
        await cache.put(targetUrl, new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }));
      });
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForSelector('#scannerGateError:not(.hidden)');
      const bcCorruptErr = (await pageD.textContent('#scannerGateError')) || '';
      assert.ok(bcCorruptErr.toLowerCase().includes('corrupted') && bcCorruptErr.includes('zxing_reader.wasm'));
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      // Manual Hunt catalog match (KSCL-737) -> Open in Hunt switches back to Hunt & opens Crate Flip
      await pageD.fill('#scannerManualInput', 'KSCL-737');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('On Hunt List'));
      await pageD.click('[data-scanner-jump="hunt"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#lightboxModal.open');
      assert.ok((await pageD.textContent('#lbCatalogText')).includes('KSCL-737'));
      await pageD.click('#closeLightboxBtn');
      await pageD.waitForSelector('#lightboxModal', { state: 'hidden' });

      // Hunt-mode scanner: live barcode 4988002526055 decodes via ZXing -> correlates via MusicBrainz catNo (KSCL-737) to Hunt item -> 1-click Mark Acquired -> SQLite /api/state
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(await pageD.textContent('#scannerBatchToggleBtn'), 'Batch: Off');
      await pageD.waitForSelector('#scannerBatchTray', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      await pageD.evaluate(() => { window.__e2eBarcode = '4988002526055'; });
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerHudPrimaryCard')?.innerHTML || '';
        return html.includes('On Hunt List') && html.includes('KSCL-737');
      });
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-acquire="sample-01"]');
      await pageD.evaluate(() => { window.__e2eBarcode = null; });
      await pageD.click('#scannerHudPrimaryCard [data-scanner-acquire="sample-01"]');
      await pageD.waitForFunction(() => (document.getElementById('toast')?.textContent || '').includes('Marked acquired'));
      await pageD.waitForSelector('[data-scanner-acquire="sample-01"]', { state: 'hidden' });
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      const huntAcqDeadline = Date.now() + 4500;
      let syncedHuntAcquire = false;
      while (Date.now() < huntAcqDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          if (Object.values(parsed.catalogs || {}).some((c) => c && c.checklist && c.checklist['sample-01'] === true)) {
            syncedHuntAcquire = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedHuntAcquire, true, 'Expected 1-click Hunt Mark Acquired to sync to SQLite user_state');

      // Switch to Collection & test manual unknown barcode -> + Add to Collection prefills barcode, saves, and syncs to SQLite
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForSelector('#openScannerBtn:not(.hidden)');
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.fill('#scannerManualInput', '4900000088888');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('[data-scanner-add="4900000088888"]');
      await pageD.click('[data-scanner-add="4900000088888"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#releaseFormModal.open');
      assert.equal(await pageD.inputValue('#rfBarcode'), '4900000088888');
      await pageD.fill('#rfArtist', 'Scanner E2E Added');
      await pageD.fill('#rfTitle', 'Scanned Disc 2');
      await pageD.fill('#rfCatNo', 'E2E-SCN-ADD');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 0 tracks');

      const scnAddDeadline = Date.now() + 4500;
      let syncedScannedAdd = false;
      while (Date.now() < scnAddDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001'");
        if (rows.some((r) => (r.data_json || '').includes('4900000088888'))) {
          syncedScannedAdd = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedScannedAdd, true, 'Expected release added from Scanner (+ Add to Collection) to sync to SQLite');

      // Phase 3b: Real zxing-wasm@3.1.8 EAN-13 canvas decoding -> Owned warning + Online CatNo->Owned upgrade -> MB enrichment + Edit & Add prefill -> 375px check -> Batch Commit + SQLite + Track Search
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4547366611397'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchSummary')?.textContent || '').includes('1 already owned'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4988004222221'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Already Owned (E2E-SCN-1)'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchSummary')?.textContent || '').includes('2 already owned'));
      assert.equal(await pageD.isDisabled('#scannerCommitBatchBtn'), true);
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4988002901234'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('Live Scan Album'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('2 tracks'));
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Live Scan Album'));

      // Edit & Add from resolved candidate prefills #releaseFormModal cleanly, then Cancel keeps Batch Tray intact
      await pageD.evaluate(() => { window.__e2eBarcode = null; });
      await pageD.click('#scannerHudPrimaryCard [data-scanner-edit-cand="0"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#releaseFormModal.open');
      assert.equal(await pageD.inputValue('#rfArtist'), 'Live Scan Artist');
      assert.equal(await pageD.inputValue('#rfTitle'), 'Live Scan Album');
      assert.equal(await pageD.inputValue('#rfCatNo'), 'LACM-24156');
      assert.equal(await pageD.inputValue('#rfBarcode'), '4988002901234');
      const prefilledTracks = await pageD.inputValue('#rfTracksInput');
      assert.ok(prefilledTracks.includes('Scanner Overture') && prefilledTracks.includes('Crate Finale'));
      await pageD.click('#cancelReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });

      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('Live Scan Album'));

      await pageD.click('#scannerBatchDefaultsToggleBtn');
      assert.equal(await pageD.textContent('#scannerBatchDefaultsToggleBtn'), 'Options ▴');
      await pageD.waitForSelector('#scannerBatchDefaultsRow:not(.hidden)');

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal with populated Batch Tray');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      await pageD.fill('#scannerBatchShop', 'Akihabara Book-Off');
      await pageD.fill('#scannerBatchDate', '2026-11-29');
      await pageD.fill('#scannerBatchCategory', 'Anime');
      const batchPostsBefore = collectionBatchPostCount;
      await pageD.click('#scannerCommitBatchBtn');
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '3 releases · 2 tracks');

      // Verify single batched POST /api/collection/batch persists metadata, shared defaults, and tracks in SQLite
      const batchDbDeadline = Date.now() + 4500;
      let syncedBatchRow = null;
      while (Date.now() < batchDbDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001'");
        const matched = rows
          .map((r) => JSON.parse(r.data_json))
          .find((obj) => obj && obj.catNo === 'LACM-24156');
        if (matched && collectionBatchPostCount > batchPostsBefore) {
          syncedBatchRow = matched;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(syncedBatchRow, 'Expected batch-committed LACM-24156 to persist in SQLite owned_releases');
      assert.equal(syncedBatchRow.barcode, '4988002901234');
      assert.equal(syncedBatchRow.purchaseShop, 'Akihabara Book-Off');
      assert.equal(syncedBatchRow.purchaseDate, '2026-11-29');
      assert.equal(syncedBatchRow.category, 'Anime');
      assert.equal(Array.isArray(syncedBatchRow.tracks) && syncedBatchRow.tracks.length, 2);
      assert.equal(collectionBatchPostCount - batchPostsBefore, 1, 'Expected single batched /api/collection/batch push');

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Reload & confirm batch-committed release + tracks survived and work in track search
      await pageD.reload({ waitUntil: 'domcontentloaded' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '3 releases · 2 tracks');
      await pageD.fill('#searchInput', 'Scanner Overture');
      await pageD.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('Live Scan Album') && html.includes('Scanner Overture');
      });
      await pageD.click('#clearSearchBtn');

      // Shop-First 1-tap Found & Add, Scan Next, and Option A + Hunt w/ reload persistence
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.fill('#scannerManualInput', 'KSCL-737');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-found-add="sample-01"]');
      await pageD.click('#scannerHudPrimaryCard [data-scanner-found-add="sample-01"]');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudPrimaryCard')?.innerHTML || '').includes('Already Owned'));
      assert.equal(await pageD.isVisible('#scannerModal'), true);
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('4 releases'));

      await pageD.click('#scannerHudPrimaryCard [data-scanner-clear="1"]');
      await pageD.waitForSelector('#scannerManualResult', { state: 'hidden' });
      await pageD.waitForSelector('#scannerCodePill', { state: 'hidden' });

      await pageD.fill('#scannerManualInput', '4988009999991');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-add-hunt-code="4988009999991"]');
      await pageD.click('#scannerHudPrimaryCard [data-scanner-add-hunt-code="4988009999991"]');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudPrimaryCard')?.innerHTML || '').includes('On Hunt List'));
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      await pageD.click('#modeHuntBtn');
      await pageD.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('4988009999991'));
      await pageD.reload({ waitUntil: 'domcontentloaded' });
      await pageD.click('#modeHuntBtn');
      await pageD.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('4988009999991'));
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('4 releases'));

      // Stage 3b Tier 2: Spine OCR E2E — opt-in on-demand ORT + PP-OCRv4, vertical ↕ 2-line stitch SRCL/13050 -> Spotlight HUD only (never Batch Queue)
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.includes('onnx-runtime') || p.includes('catno-ocr')), false, 'Spine OCR packs must not fetch before Spine opt-in');

      if ((await pageD.textContent('#scannerBatchToggleBtn')) === 'Batch: Off') {
        await pageD.click('#scannerBatchToggleBtn');
      }
      await pageD.waitForSelector('#scannerBatchTray:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      await pageD.click('#scannerModeSpineBtn');
      await pageD.waitForSelector('#scannerSpineOptInOverlay:not(.hidden)');
      const optInTxt = await pageD.textContent('#scannerSpineOptInText');
      assert.ok(optInTxt.includes('MB') && optInTxt.includes('SHA-256'), `Unexpected Spine opt-in text: ${optInTxt}`);
      await pageD.waitForSelector('#scannerSpineOrientBtn:not(.hidden)');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '⟳');
      assert.equal(await pageD.textContent('#scannerReticleLabel'), 'Align Catalog #');
      assert.equal(scannerRequestLog.some((p) => p.includes('onnx-runtime') || p.includes('catno-ocr')), false, 'Spine packs must wait for explicit download confirmation');

      await pageD.click('#scannerEnableSpineOcrBtn');
      await pageD.waitForSelector('#scannerSpineOptInOverlay', { state: 'hidden', timeout: 25000 });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('Spine OCR'), { timeout: 25000 });
      await pageD.waitForSelector('#scannerSpineLiveBar:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ort.wasm.min.js')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ort-wasm-simd.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ch_PP-OCRv4_det_infer.onnx')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('en_PP-OCRv4_rec_infer.onnx')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('en_dict.txt')), true);

      await pageD.click('#scannerDebugToggleBtn');
      await pageD.waitForSelector('#scannerDebugPanel:not(.hidden)');

      // Auto (⟳) detects vertical 2-line stacked SRCL / 13050 directly without switching orientation
      await pageD.evaluate(() => { window.__e2eSpine = { lines: ['SRCL', '13050'], vertical: true }; });
      await pageD.waitForFunction(() => (document.getElementById('scannerManualInput')?.value || '') === 'SRCL-13050', { timeout: 25000 });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Spine OCR Album'), { timeout: 10000 });
      assert.equal(await pageD.textContent('#scannerCodePill'), 'SRCL-13050');
      await pageD.waitForSelector('#scannerReticleLabel.hidden', { state: 'attached' });
      const resBox = await pageD.locator('#scannerManualResult').boundingBox();
      const dbgBox = await pageD.locator('#scannerDebugPanel').boundingBox();
      assert.ok(resBox && dbgBox && resBox.y < dbgBox.y, `Expected #scannerManualResult above #scannerDebugPanel (${resBox?.y} vs ${dbgBox?.y})`);
      const spineLiveTxt = await pageD.textContent('#scannerSpineLiveText');
      assert.ok(spineLiveTxt.includes('box') && spineLiveTxt.includes('SRCL'), `Unexpected spine live readout: ${spineLiveTxt}`);
      const spineDebugTxt = await pageD.textContent('#scannerDebugText');
      assert.ok(spineDebugTxt.includes('detMax:') && spineDebugTxt.includes('SRCL'), `Unexpected spine debug text: ${spineDebugTxt}`);
      const dbgCanvasW = await pageD.evaluate(() => document.getElementById('scannerDebugCanvas')?.width || 0);
      assert.ok(dbgCanvasW > 0, `Expected non-zero debug canvas width, got ${dbgCanvasW}`);
      const batchHtmlAfterSpine = await pageD.innerHTML('#scannerBatchList');
      assert.equal(batchHtmlAfterSpine.includes('SRCL-13050') || batchHtmlAfterSpine.includes('Spine OCR Album'), false, 'Spine scans must never auto-enqueue into Batch Queue');
      assert.equal(await pageD.isDisabled('#scannerCommitBatchBtn'), true);
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      // Verify manual orientation cycle: Auto (⟳) -> Horizontal (↔) -> Vertical (↕) -> Auto (⟳)
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '↔');
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '↕');
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '⟳');

      // Verify Viewfinder Zoom controls & independent Barcode vs Spine zoom persistence
      assert.equal(await pageD.textContent('#scannerZoomBtn'), '1×');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#scannerZoomBtn');
      assert.equal(await pageD.textContent('#scannerZoomBtn'), '2×');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2×');
      assert.equal(await pageD.inputValue('#scannerZoomSlider'), '2');
      await pageD.click('#scannerZoomInBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2.5×');
      const spineDebugAfterZoom = await pageD.textContent('#scannerDebugText');
      assert.ok(spineDebugAfterZoom.includes('zoom:'), `Expected zoom in debug text: ${spineDebugAfterZoom}`);

      await pageD.evaluate(() => { window.__e2eSpine = null; });
      await pageD.fill('#scannerManualInput', 'CPCA-1004');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Breath of Fire III OST'));

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal in Spine mode with Zoom & Debug panel');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      await pageD.click('#scannerDebugToggleBtn');
      await pageD.waitForSelector('#scannerDebugPanel', { state: 'hidden' });

      // Switching back to Barcode uses Barcode's independent zoom (1×), then switching back to Spine restores 2.5×
      await pageD.click('#scannerModeBarcodeBtn');
      await pageD.waitForSelector('#scannerSpineOrientBtn', { state: 'hidden' });
      await pageD.waitForSelector('#scannerSpineLiveBar', { state: 'hidden' });
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#scannerModeSpineBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2.5×');
      await pageD.click('#scannerModeBarcodeBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Stage 3c: Local Cover Photo capture (#releaseFormModal), opt-in MobileCLIP-S0 fp16 Cover Matcher, Sync Index, Snap Match, & Google Lens Fallback
      assert.equal(scannerRequestLog.some((p) => p.includes('mobileclip')), false, 'Cover embedder must not fetch before Cover opt-in');
      await pageD.click('#addReleaseBtn');
      await pageD.waitForSelector('#releaseFormModal.open');
      const coverPngB64 = await pageD.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 256;
        c.height = 256;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#dc2626';
        ctx.fillRect(0, 0, 256, 256);
        ctx.fillStyle = '#06b6d4';
        for (let i = 0; i < 6; i += 2) {
          ctx.fillRect(Math.round((256 * i) / 6), 0, Math.round(256 / 6), 256);
        }
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(128, 128, 256 * 0.28, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#111827';
        ctx.font = 'bold 26px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('VIS01', 128, 128);
        return c.toDataURL('image/png').split(',')[1];
      });
      await pageD.setInputFiles('#rfCoverFileInput', {
        name: 'vis01.png',
        mimeType: 'image/png',
        buffer: Buffer.from(coverPngB64, 'base64')
      });
      await pageD.waitForSelector('#rfCoverPreviewImg:not(.hidden)');
      await pageD.waitForSelector('#rfClearCoverBtn:not(.hidden)');
      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px #releaseFormModal with local cover photo');
      await pageD.setViewportSize({ width: 1280, height: 800 });
      await pageD.fill('#rfArtist', 'E2E Visual Artist');
      await pageD.fill('#rfTitle', 'E2E Visual Cover');
      await pageD.fill('#rfCatNo', 'VIS-001');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('5 releases'));

      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.click('#scannerModeCoverBtn');
      await pageD.waitForSelector('#scannerCoverOptInOverlay:not(.hidden)');
      const coverOptInTxt = await pageD.textContent('#scannerCoverOptInText');
      assert.ok(coverOptInTxt.includes('MB') && coverOptInTxt.includes('SHA-256'), `Unexpected Cover opt-in text: ${coverOptInTxt}`);
      assert.equal(scannerRequestLog.some((p) => p.includes('mobileclip')), false, 'Cover embedder must wait for explicit download confirmation');

      await pageD.click('#scannerEnableCoverBtn');
      await pageD.waitForSelector('#scannerCoverOptInOverlay', { state: 'hidden', timeout: 45000 });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('Cover Matcher Ready'), { timeout: 45000 });
      assert.equal(scannerRequestLog.some((p) => p.endsWith('mobileclip_s0_vision_fp16.onnx')), true);

      // Build closed-set MobileCLIP index in IndexedDB scanner_cover_index
      await pageD.click('#scannerSyncCoverIndexBtn');
      await pageD.waitForFunction(() => {
        const txt = document.getElementById('scannerCoverIndexSummary')?.textContent || '';
        return txt.includes('indexed') && !txt.startsWith('0 indexed');
      }, { timeout: 45000 });
      const idbCoverCount = await pageD.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('disk_crate_db_v1');
        req.onsuccess = () => {
          const tx = req.result.transaction('scanner_cover_index', 'readonly');
          const cReq = tx.objectStore('scanner_cover_index').count();
          cReq.onsuccess = () => resolve(cReq.result);
          cReq.onerror = () => reject(cReq.error);
        };
        req.onerror = () => reject(req.error);
      }));
      assert.ok(idbCoverCount >= 1, `Expected IndexedDB scanner_cover_index count >= 1, got ${idbCoverCount}`);

      // Snap live camera frame matching VIS-001 -> Top-1 real ONNX match + Already Owned Spotlight HUD
      await pageD.evaluate(() => { window.__e2eCoverPattern = true; });
      await new Promise((r) => setTimeout(r, 250));
      await pageD.click('#scannerSnapCoverBtn');
      await pageD.waitForSelector('#scannerCoverResultsBox:not(.hidden)', { timeout: 30000 });
      const topCandText = await pageD.textContent('#scannerCoverCandList [data-cover-cand-idx="0"]');
      assert.ok(topCandText && topCandText.includes('E2E Visual Cover'), `Expected Top-1 match to be E2E Visual Cover, got: ${topCandText}`);
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerHudPrimaryCard')?.innerHTML || '';
        return html.includes('Already Owned') && html.includes('VIS-001');
      });

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal in Cover mode with Top-3 & Lens box');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      // Google Lens Paste fallback: bare opaque URL shows hint; MusicBrainz release URL resolves into Spotlight
      await pageD.fill('#scannerLensInput', 'https://www.amazon.co.jp/dp/B000000001');
      await pageD.click('#scannerLensLookupBtn');
      await pageD.waitForSelector('#scannerLensHint:not(.hidden)');
      await pageD.fill('#scannerLensInput', 'https://musicbrainz.org/release/52605500-0000-4000-8000-000000000005');
      await pageD.click('#scannerLensLookupBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Sol-fa'), { timeout: 10000 });

      await pageD.evaluate(() => { window.__e2eCoverPattern = false; });
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Engine Manager partial pack deletion (barcode-wasm) -> Back to Scanner returns to Gate; then Wipe removes Cache Storage & cover index
      await pageD.click('#openScannerBtn');
      await pageD.click('#scannerViewManagerBtn');
      await pageD.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD.waitForSelector('[data-scanner-del="catno-ocr"]');
      await pageD.waitForSelector('[data-scanner-del="cover-embed"]');
      await pageD.click('[data-scanner-del="barcode-wasm"]');
      await pageD.waitForSelector('[data-scanner-dl="barcode-wasm"]');
      await pageD.click('#scannerBackToScanBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');

      await pageD.click('#scannerOpenManagerBtn');
      await pageD.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD.click('#scannerWipeBtn');
      await pageD.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Wiped Scanner Engine & Cache'));
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), false);
      const idbWipedCount = await pageD.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('disk_crate_db_v1');
        req.onsuccess = () => {
          const tx = req.result.transaction('scanner_cover_index', 'readonly');
          const cReq = tx.objectStore('scanner_cover_index').count();
          cReq.onsuccess = () => resolve(cReq.result);
          cReq.onerror = () => reject(cReq.error);
        };
        req.onerror = () => reject(req.error);
      }));
      assert.equal(idbWipedCount, 0, 'Wipe must clear IndexedDB scanner_cover_index');

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      assert.ok((await pageD.textContent('#progressBadge')).startsWith('5 releases'));
      assert.equal(pageDErrors.length, 0, `Unexpected Device D errors: ${pageDErrors.join('; ')}`);
    } catch (err) {
      console.error('Device D debug:', { url: pageD.url(), errors: pageDErrors });
      throw err;
    } finally {
      await ctxD.close();
    }

    // ── Device D2: Native BarcodeDetector skips barcode-wasm (54 B / 1 pack only), live native decode, Engine Manager Back -> Viewfinder ──
    const ctxD2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxD2, appOrigin, workerBaseUrl, { authCode: 'code_alice' });
    await ctxD2.addInitScript(installFakeBarcodeCamera, { mockNativeBarcodeDetector: true });
    const pageD2 = await ctxD2.newPage();
    const pageD2Errors = [];
    pageD2.on('pageerror', (err) => pageD2Errors.push(err.message));

    try {
      scannerRequestLog.length = 0;
      await pageD2.goto(`${appOrigin}/index.html?mode=collection&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageD2.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageD2.click('#githubAuthBtn');
      await pageD2.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageD2.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('5 releases'));

      await pageD2.click('#openScannerBtn');
      await pageD2.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD2.waitForFunction(() => {
        const txt = document.getElementById('scannerGateSizeText')?.textContent || '';
        return txt.includes('54 B') && txt.includes('1 pack');
      });

      await pageD2.click('#scannerConfirmDownloadBtn');
      await pageD2.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD2.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (Native)'));
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.includes('barcode-wasm') || p.includes('zxing')), false);

      await pageD2.evaluate(() => { window.__e2eBarcode = '4547366611397'; });
      await pageD2.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD2.evaluate(() => { window.__e2eBarcode = null; });

      await pageD2.click('#scannerViewManagerBtn');
      await pageD2.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD2.waitForFunction(() => (document.getElementById('scannerCapsText')?.textContent || '').includes('EAN-13 Native: Yes (0 MB)'));
      assert.ok((await pageD2.textContent('#scannerManagerPacksList')).includes('Download (962.0 KB)'));
      await pageD2.click('#scannerBackToScanBtn');
      await pageD2.waitForSelector('#scannerViewfinderPanel:not(.hidden)');

      await pageD2.click('#closeScannerModalBtn');
      await pageD2.waitForSelector('#scannerModal', { state: 'hidden' });
      assert.equal(pageD2Errors.length, 0, `Unexpected Device D2 errors: ${pageD2Errors.join('; ')}`);
    } catch (err) {
      console.error('Device D2 debug:', { url: pageD2.url(), errors: pageD2Errors });
      throw err;
    } finally {
      await ctxD2.close();
    }

    // ── Device E: Hunt & Collection Numbered Pagination, Per-Page Persistence, Crate Flip Sync, Independent Mode Pages, & Mobile 375px ──
    const ctxE = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxE, appOrigin, workerBaseUrl, { authCode: 'code_alice' });
    const pageE = await ctxE.newPage();
    const pageEErrors = [];
    pageE.on('pageerror', (err) => pageEErrors.push(err.message));

    try {
      await pageE.goto(`${appOrigin}/index.html?catalog=${encodeURIComponent('https://custom.e2e.example/paged-catalog.json')}&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageE.waitForSelector('#pagerTopBar:not(.hidden)');
      await pageE.waitForSelector('#pagerBottomBar:not(.hidden)');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–30 of 65');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 3');
      assert.equal(await pageE.locator('#albumGrid .cd-card').count(), 30);
      assert.equal(await pageE.locator('#digitalGrid .cd-card').count(), 2);

      const bottomPagerBox = await pageE.locator('#pagerBottomBar').boundingBox();
      const digSectionBox = await pageE.locator('#digitalOnlySection').boundingBox();
      assert.ok(
        bottomPagerBox && digSectionBox && bottomPagerBox.y + bottomPagerBox.height <= digSectionBox.y,
        `Expected #digitalOnlySection below #pagerBottomBar (${bottomPagerBox?.y} vs ${digSectionBox?.y})`
      );

      // Navigate Hunt to Page 2 -> open Crate Flip from Page 2 -> #lbPrevBtn syncs back to Page 1
      await pageE.click('#pagerBottomBar [data-page="2"]');
      assert.equal(await pageE.textContent('#pagerTopRange'), '31–60 of 65');
      const pg2Html = await pageE.innerHTML('#albumGrid');
      assert.ok(pg2Html.includes('PG-031'));
      assert.equal(pg2Html.includes('PG-001'), false);

      await pageE.click('#openCrateFlipBtn');
      await pageE.waitForSelector('#lightboxModal.open');
      assert.equal(await pageE.textContent('#lbCounter'), '31 / 67');
      await pageE.click('#lbPrevBtn');
      assert.equal(await pageE.textContent('#lbCounter'), '30 / 67');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–30 of 65');
      await pageE.click('#closeLightboxBtn');
      await pageE.waitForSelector('#lightboxModal', { state: 'hidden' });

      // Set Per page -> 20 & advance Hunt to Page 2 (21–40 of 65)
      await pageE.selectOption('#pageSizeSelect', '20');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 65');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 4');
      await pageE.click('#pagerBottomBar [data-page="2"]');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 65');

      // Switch to Collection & import 45 owned releases -> independent Page 1 -> Page 2
      await pageE.click('#modeCollectionBtn');
      await pageE.click('#collectionBackupBtn');
      await pageE.waitForSelector('#collectionBackupModal.open');
      const colImportItems = Array.from({ length: 45 }, (_, idx) => {
        const code = String(idx + 1).padStart(2, '0');
        return {
          id: `own-pg-${code}`,
          artist: `Owned Paged Artist ${code}`,
          title: `Owned Paged Album ${code}`,
          category: idx < 25 ? 'Game' : 'Anime',
          catNo: `OWN-PG-${code}`
        };
      });
      await pageE.fill('#collectionBackupTextarea', JSON.stringify({ schemaVersion: 1, items: colImportItems }));
      await pageE.click('#importCollectionMergeBtn');
      await pageE.waitForSelector('#collectionBackupModal', { state: 'hidden' });

      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 45');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 3');
      await pageE.click('#pagerTopNextBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 45');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '2 / 3');

      // Independent mode pages: switching back to Hunt keeps Page 2 (21–40 of 65), returning to Collection keeps Page 2 (21–40 of 45)
      await pageE.click('#modeHuntBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 65');
      await pageE.click('#modeCollectionBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 45');

      // Reload persists Per page = 20 in Collection mode
      await pageE.reload({ waitUntil: 'domcontentloaded' });
      await pageE.waitForSelector('#pagerTopBar:not(.hidden)');
      assert.equal(await pageE.inputValue('#pageSizeSelect'), '20');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 45');

      // Mobile 375px layout checks (Collection & Hunt)
      await pageE.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageE, 'Mobile 375px paginated Collection view');
      await pageE.click('#modeHuntBtn');
      await pageE.waitForSelector('#pagerBottomBar:not(.hidden)');
      await assertNoHorizontalOverflow(pageE, 'Mobile 375px paginated Hunt view');

      assert.equal(pageEErrors.length, 0, `Unexpected Device E errors: ${pageEErrors.join('; ')}`);
    } catch (err) {
      console.error('Device E debug:', { url: pageE.url(), errors: pageEErrors });
      throw err;
    } finally {
      await ctxE.close();
    }

    console.log('✓ Browser E2E checks passed (desktop + 375px mobile Hunt, Collection, Pagination, & Phase 3a/3b/3c Opt-In Barcode Scanner + Spine CatNo OCR + MobileCLIP Front-Cover Matcher + Google Lens Fallback + Batch Tray, OAuth, multi-device SQLite sync, Cache Storage + Web Worker + captureStream + Wipe isolation)');
  } finally {
    await browser.close();
    fs.rmSync(tmpScannerDir, { recursive: true, force: true });
    await Promise.all([
      closeServer(staticServer),
      closeServer(mockGithubServer),
      closeServer(mockGoogleServer),
      closeServer(workerServer)
    ]);
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
