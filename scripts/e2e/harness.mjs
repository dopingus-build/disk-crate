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
const ROOT_DIR = path.join(__dirname, '..', '..');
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
  '.webmanifest': 'application/manifest+json; charset=utf-8',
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

export async function attachExternalRoutes(context, appOrigin, workerBaseUrl, opts = {}) {
  const authCode = opts.authCode || 'code_alice';
  const stateFlags = opts.stateFlags || {};
  const sampleSheetCsv = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'sample-catalog-sheet.csv'), 'utf8');
  const dupSheetCsv = opts.dupSheetCsv || '';

  await context.addInitScript(() => {
    window.__cspViolations = window.__cspViolations || [];
    window.addEventListener('securitypolicyviolation', (ev) => {
      window.__cspViolations.push({
        directive: ev.violatedDirective,
        effectiveDirective: ev.effectiveDirective,
        blockedURI: ev.blockedURI
      });
    });
  });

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
            price: '¥1200',
            priority: i === 65 ? 'High' : i <= 30 ? 'Low' : 'Medium'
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

export function installFakeBarcodeCamera(opts) {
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

export async function assertNoHorizontalOverflow(page, label) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  assert.ok(
    dims.scrollWidth <= dims.innerWidth,
    `${label}: horizontal overflow detected (${dims.scrollWidth} > ${dims.innerWidth})`
  );
}

export async function openHeaderTools(page) {
  const isHidden = await page.evaluate(() => {
    const m = document.getElementById('headerToolsMenu');
    return !m || m.classList.contains('hidden');
  });
  if (isHidden) {
    await page.click('#headerToolsBtn');
    await page.waitForSelector('#headerToolsMenu:not(.hidden)');
  }
}

export async function clickHeaderTool(page, selector) {
  await openHeaderTools(page);
  await page.waitForSelector(`${selector}:not(.hidden)`);
  await page.click(selector);
  await page.waitForSelector('#headerToolsMenu', { state: 'hidden' });
}

export async function startE2eEnvironment() {
  const { default: worker } = await import('../../worker/index.mjs');
  const { fetchAndVerifyScannerAssets } = await import('../fetch-scanner-assets.mjs');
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

  return {
    browser,
    appOrigin,
    workerBaseUrl,
    appUrlWithSync,
    db,
    saBotEmail,
    sheetBatchUpdates,
    e2eOwnedSheetWrites,
    e2eDupOwnedSheetWrites,
    e2eHuntSheetAppends,
    dupSheetTabs,
    dupSheetRows,
    dupSheetBatchUpdates,
    e2eDupSheetCsv,
    scannerRequestLog,
    getScannerOffline: () => scannerOfflineFlag,
    setScannerOffline: (v) => { scannerOfflineFlag = !!v; },
    getCollectionBatchPostCount: () => collectionBatchPostCount,
    async close() {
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
  };
}
