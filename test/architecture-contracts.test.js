'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const sw = require('../sw.js');

const ROOT_DIR = path.resolve(__dirname, '..');

function extractHtmlCoreAssets(html) {
  const stylesheets = [];
  const icons = [];
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const relMatch = tag.match(/\brel\s*=\s*["']([^"']+)["']/i);
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!relMatch || !hrefMatch) continue;
    const rel = relMatch[1].toLowerCase();
    const href = hrefMatch[1];
    if (rel === 'stylesheet') {
      stylesheets.push(href);
    } else if (rel.includes('icon')) {
      icons.push(href);
    }
  }

  const scripts = [];
  const scriptTags = html.match(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi) || [];
  for (const tag of scriptTags) {
    const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (srcMatch) scripts.push(srcMatch[1]);
  }

  return { stylesheets, icons, scripts };
}

describe('Architecture & Hygiene Contracts', () => {
  it('enforces index.html <-> sw.js core shell parity with zero CDN or eager scanner assets', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.webmanifest'), 'utf8'));
    const { stylesheets, icons, scripts } = extractHtmlCoreAssets(html);

    assert.ok(stylesheets.length >= 4, 'Expected modular CSS stylesheets in index.html');
    assert.ok(scripts.length >= 10, 'Expected modular core JS scripts in index.html');

    const htmlLoadedAssets = [...stylesheets, ...scripts];
    for (const assetPath of [...htmlLoadedAssets, ...icons]) {
      assert.ok(assetPath.startsWith('./'), `Core asset must be local relative path: ${assetPath}`);
      assert.equal(/^(?:https?:)?\/\//i.test(assetPath), false, `External URL prohibited: ${assetPath}`);
      assert.equal(assetPath.toLowerCase().includes('scanner'), false, `Scanner asset prohibited on startup: ${assetPath}`);
      const abs = path.resolve(ROOT_DIR, assetPath.slice(2));
      assert.equal(fs.existsSync(abs), true, `Missing referenced file on disk: ${assetPath}`);
    }

    const precacheSet = new Set(sw.CORE_PRECACHE_PATHS);
    assert.ok(precacheSet.has('./'), 'sw.js must precache ./');
    assert.ok(precacheSet.has('./index.html'), 'sw.js must precache ./index.html');
    assert.ok(precacheSet.has('./manifest.webmanifest'), 'sw.js must precache ./manifest.webmanifest');

    const manifestIcons = (manifest.icons || []).map((i) => i && i.src).filter(Boolean);
    for (const reqPath of [...htmlLoadedAssets, ...icons, ...manifestIcons]) {
      assert.ok(precacheSet.has(reqPath), `sw.js CORE_PRECACHE_PATHS missing ${reqPath}`);
    }

    const htmlAssetSet = new Set(htmlLoadedAssets);
    for (const cachedPath of sw.CORE_PRECACHE_PATHS) {
      assert.equal(cachedPath.toLowerCase().includes('scanner'), false, `sw.js must never precache scanner path: ${cachedPath}`);
      if (cachedPath === './') continue;
      assert.ok(cachedPath.startsWith('./'), `sw.js precache path must start with ./: ${cachedPath}`);
      const abs = path.resolve(ROOT_DIR, cachedPath.slice(2));
      assert.equal(fs.existsSync(abs), true, `Stale sw.js precache path (missing on disk): ${cachedPath}`);
      if (cachedPath.endsWith('.css') || cachedPath.endsWith('.js')) {
        assert.ok(htmlAssetSet.has(cachedPath), `Stale sw.js precache asset not loaded by index.html: ${cachedPath}`);
      }
    }
  });

  it('enforces design-token CSS hygiene (zero raw hex outside tokens.css) and zero inline styles in shell & scanner JS', () => {
    const cssDir = path.join(ROOT_DIR, 'css');
    const cssFiles = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css'));
    assert.ok(cssFiles.includes('tokens.css'), 'Expected css/tokens.css to exist');

    for (const file of cssFiles) {
      if (file === 'tokens.css') continue;
      const rawCss = fs.readFileSync(path.join(cssDir, file), 'utf8');
      const strippedComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
      const hexMatches = strippedComments.match(/#[0-9a-fA-F]{3,8}\b/g);
      assert.equal(
        hexMatches,
        null,
        `css/${file} contains raw hex color literals outside tokens.css: ${hexMatches ? hexMatches.join(', ') : ''}`
      );
    }

    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    assert.equal(/\bstyle\s*=/i.test(html), false, 'index.html must not contain inline style= attributes');

    const jsDir = path.join(ROOT_DIR, 'js');
    const scannerJsFiles = fs.readdirSync(jsDir).filter((f) => /^scanner-.*\.js$/.test(f));
    assert.ok(scannerJsFiles.length >= 7, 'Expected modular scanner-*.js files in js/');
    for (const file of scannerJsFiles) {
      const src = fs.readFileSync(path.join(jsDir, file), 'utf8');
      assert.equal(/\bstyle\s*=/i.test(src), false, `js/${file} must not contain inline style= attributes`);
    }
  });

  it('keeps scripts/smoke-live.mjs asset verification in sync with index.html', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const { stylesheets, scripts } = extractHtmlCoreAssets(html);
    const smokeSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'smoke-live.mjs'), 'utf8');

    for (const relDotPath of [...stylesheets, ...scripts]) {
      const plainPath = relDotPath.replace(/^\.\//, '');
      assert.ok(
        smokeSrc.includes(plainPath),
        `scripts/smoke-live.mjs must verify core asset ${plainPath}`
      );
    }
  });

  it('preserves zero-dependency static repo hygiene (no npm manifests or committed binary packs)', () => {
    for (const forbidden of ['package.json', 'package-lock.json', 'node_modules', 'scanner-assets']) {
      assert.equal(
        fs.existsSync(path.join(ROOT_DIR, forbidden)),
        false,
        `Forbidden artifact present in repo root: ${forbidden}`
      );
    }
  });

  it('keeps Cloudflare Worker wrangler entrypoint and modular lib/routes loadable via CommonJS & ESM', async () => {
    const wranglerToml = fs.readFileSync(path.join(ROOT_DIR, 'worker', 'wrangler.toml'), 'utf8');
    assert.match(wranglerToml, /^\s*main\s*=\s*"index\.mjs"/m);

    for (const subDir of ['lib', 'routes']) {
      const dirPath = path.join(ROOT_DIR, 'worker', subDir);
      const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.js'));
      assert.ok(files.length >= 3, `Expected modular files in worker/${subDir}/`);
      for (const file of files) {
        const mod = require(path.join(dirPath, file));
        assert.equal(typeof mod, 'object', `Expected worker/${subDir}/${file} to export an object`);
        assert.ok(Object.keys(mod).length > 0, `Expected non-empty exports in worker/${subDir}/${file}`);
      }
    }

    const mjsUrl = pathToFileURL(path.join(ROOT_DIR, 'worker', 'index.mjs')).href;
    const workerEsm = await import(mjsUrl);
    assert.ok(workerEsm && workerEsm.default, 'Expected default export from worker/index.mjs');
    assert.equal(typeof workerEsm.default.fetch, 'function');
  });
});
