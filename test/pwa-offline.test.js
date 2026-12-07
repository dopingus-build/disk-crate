'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT_DIR, readAppHtml, bootApp, makeValidRemoteCatalog } = require('./helpers/app-harness.js');
const sw = require('../sw.js');

const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.webmanifest');
const SW_PATH = path.join(ROOT_DIR, 'sw.js');
const DEPLOY_YML_PATH = path.join(ROOT_DIR, '.github', 'workflows', 'deploy-pages.yml');

function readPngDimensions(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Expected PNG signature');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

function makeMockCaches() {
  const buckets = new Map();
  const deleted = [];
  function ensureBucket(name) {
    if (!buckets.has(name)) {
      const store = new Map();
      buckets.set(name, {
        _store: store,
        async addAll(urls) {
          for (const u of urls) {
            store.set(u, new Response('cached:' + u, { status: 200 }));
          }
        },
        async put(reqOrUrl, res) {
          const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
          store.set(key, res);
        },
        async match(reqOrUrl, matchOpts) {
          const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
          if (store.has(key)) return store.get(key).clone();
          if (matchOpts && matchOpts.ignoreSearch) {
            const targetNoQuery = key.split('?')[0];
            for (const [k, v] of store.entries()) {
              if (k.split('?')[0] === targetNoQuery) return v.clone();
            }
          }
          return undefined;
        }
      });
    }
    return buckets.get(name);
  }
  return {
    _buckets: buckets,
    _deleted: deleted,
    async open(name) {
      return ensureBucket(name);
    },
    async keys() {
      return Array.from(buckets.keys());
    },
    async delete(name) {
      deleted.push(name);
      return buckets.delete(name);
    }
  };
}

describe('PWA manifest, icons, HTML meta tags, and Pages staging', () => {
  it('provides valid manifest.webmanifest, raster/SVG icons, HTML PWA tags, and deploy staging', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    assert.equal(manifest.id, './');
    assert.equal(manifest.start_url, './');
    assert.equal(manifest.scope, './');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.background_color, '#11100f');
    assert.equal(manifest.theme_color, '#11100f');
    assert.deepEqual(manifest.share_target, {
      action: './',
      method: 'GET',
      params: {
        title: 'share_title',
        text: 'share_text',
        url: 'share_url'
      }
    });

    assert.equal(readPngDimensions(fs.readFileSync(path.join(ROOT_DIR, 'icons', 'icon-512.png'))).width, 512);
    assert.equal(readPngDimensions(fs.readFileSync(path.join(ROOT_DIR, 'icons', 'icon-192.png'))).width, 192);
    assert.equal(readPngDimensions(fs.readFileSync(path.join(ROOT_DIR, 'icons', 'apple-touch-icon.png'))).width, 180);
    const svg = fs.readFileSync(path.join(ROOT_DIR, 'icons', 'icon.svg'), 'utf8');
    assert.ok(svg.includes('<svg') && svg.includes('viewBox="0 0 512 512"'));

    const html = readAppHtml();
    assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />'));
    assert.ok(html.includes('id="offlineBadge"'));
    assert.ok(html.includes('<meta id="themeColorMeta" name="theme-color" content="#11100f" />'));
    assert.ok(html.includes('<link rel="manifest" href="./manifest.webmanifest" />'));
    assert.ok(html.includes('<link rel="apple-touch-icon" sizes="180x180" href="./icons/apple-touch-icon.png" />'));
    for (const cssFile of ['styles.css', 'modals.css', 'scanner.css']) {
      const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'css', cssFile), 'utf8');
      assert.ok(cssSrc.includes('env(safe-area-inset-'), `Expected safe-area-inset support in css/${cssFile}`);
    }
    for (const eagerScanner of ['scanner-manager.js', 'scanner-decoders.js', 'scanner-dom.js', 'scanner-hud.js', 'scanner-cover-flow.js', 'scanner-camera.js', 'scanner-worker-client.js', 'scanner-ui.js', 'scanner-bridge.js', 'scanner-worker.js', 'scanner.css']) {
      assert.equal(html.includes(eagerScanner), false);
    }

    const deployYml = fs.readFileSync(DEPLOY_YML_PATH, 'utf8');
    assert.ok(deployYml.includes('manifest.webmanifest'));
    assert.ok(deployYml.includes('sw.js'));
    assert.ok(deployYml.includes('icons'));
    assert.ok(deployYml.includes('include-hidden-files: true'));
  });
});

describe('Offline app-shell Service Worker (sw.js)', () => {
  it('precaches only non-scanner core files and preserves scanner asset cache on activate', async () => {
    assert.ok(sw.CORE_PRECACHE_PATHS.length >= 16);
    assert.equal(sw.CORE_PRECACHE_PATHS.some((p) => p.includes('scanner')), false);

    assert.equal(sw.resolveScopeUrl('https://example.com/app/'), 'https://example.com/app/');
    assert.equal(
      sw.resolveScopeUrl(null, { registration: { scope: 'https://example.com/crate/' } }),
      'https://example.com/crate/'
    );
    assert.equal(
      sw.resolveScopeUrl(null, { location: { href: 'https://example.com/disk/index.html' } }),
      'https://example.com/disk/'
    );
    assert.equal(sw.resolveScopeUrl(null, {}), 'http://127.0.0.1/');

    assert.deepEqual(await sw.installPrecache(null, 'https://example.com/'), []);
    assert.deepEqual(await sw.activateCleanup(null), []);

    const caches = makeMockCaches();
    await caches.open('disk-crate-app-shell-v3');
    await caches.open('disk-crate-app-shell-v4');
    await caches.open('disk-crate-scanner-assets-v1');
    await caches.open('unrelated-bucket');

    const precached = await sw.installPrecache(caches, 'https://example.com/disk-crate/');
    assert.equal(precached.length, sw.CORE_PRECACHE_PATHS.length);
    assert.equal(precached.some((u) => u.includes('scanner')), false);
    const shellBucket = await caches.open(sw.APP_SHELL_CACHE);
    assert.ok(await shellBucket.match('https://example.com/disk-crate/index.html'));
    assert.ok(await shellBucket.match('https://example.com/disk-crate/js/theme-init.js'));
    assert.ok(await shellBucket.match('https://example.com/disk-crate/js/app-catalog-loader.js'));
    assert.ok(await shellBucket.match('https://example.com/disk-crate/js/app-lightbox.js'));
    assert.ok(await shellBucket.match('https://example.com/disk-crate/js/app.js'));

    const deleted = await sw.activateCleanup(caches);
    assert.deepEqual(deleted.sort(), ['disk-crate-app-shell-v3', 'disk-crate-app-shell-v4']);
    assert.deepEqual((await caches.keys()).sort(), [
      'disk-crate-app-shell-v5',
      'disk-crate-scanner-assets-v1',
      'unrelated-bucket'
    ]);
  });

  it('filters fetches and serves network-first with offline cache fallback', async () => {
    const origin = 'https://dopingus-build.github.io';
    const scopeUrl = origin + '/disk-crate/';
    assert.equal(sw.shouldHandleFetch(null, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'POST', url: origin + '/disk-crate/index.html' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: 'not a url' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: 'https://api.musicbrainz.org/ws/2/release' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/disk-crate/scanner-assets/v1/manifest.json' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/disk-crate/sw.js' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/api/collection' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/auth/login' }, origin), false);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/disk-crate/' }, origin), true);
    assert.equal(sw.shouldHandleFetch({ method: 'GET', url: origin + '/disk-crate/js/scanner-ui.js' }, origin), true);

    const caches = makeMockCaches();
    await sw.installPrecache(caches, scopeUrl);

    // Online navigation stores normalized ./index.html entry
    const navReq = { method: 'GET', mode: 'navigate', url: origin + '/disk-crate/?catalog=foo&share_text=bar' };
    const navRes = await sw.handleFetch(navReq, async () => new Response('<html>online</html>', { status: 200 }), caches, scopeUrl);
    assert.equal(await navRes.text(), '<html>online</html>');

    // Online non-OK response does not overwrite cached shell
    const errRes = await sw.handleFetch(
      navReq,
      async () => new Response('bad gateway', { status: 502 }),
      caches,
      scopeUrl
    );
    assert.equal(errRes.status, 502);

    // Offline navigation falls back cleanly to cached ./index.html
    const offlineNavRes = await sw.handleFetch(
      navReq,
      async () => { throw new Error('offline'); },
      caches,
      scopeUrl
    );
    assert.equal(await offlineNavRes.text(), '<html>online</html>');

    // If index.html is removed, navigation falls back to cached ./ root
    const bucket = await caches.open(sw.APP_SHELL_CACHE);
    bucket._store.delete(origin + '/disk-crate/index.html');
    const rootFallback = await sw.handleFetch(navReq, async () => { throw new Error('offline'); }, caches, scopeUrl);
    assert.equal(rootFallback.status, 200);

    // Offline cache miss rethrows original error (for both navigation & static asset & null cachesApi)
    bucket._store.delete(origin + '/disk-crate/');
    await assert.rejects(() => sw.handleFetch(navReq, async () => { throw new Error('net down'); }, caches, scopeUrl), /net down/);
    await assert.rejects(() => sw.handleFetch(navReq, async () => { throw new Error('no cache'); }, null, scopeUrl), /no cache/);

    // Static asset online write + offline hit + miss
    const jsReq = { method: 'GET', mode: 'cors', url: origin + '/disk-crate/js/scanner-ui.js?v=1' };
    const liveJs = await sw.handleFetch(jsReq, async () => new Response('console.log(1)', { status: 200 }), caches, scopeUrl);
    assert.equal(await liveJs.text(), 'console.log(1)');
    const offlineJs = await sw.handleFetch(
      { method: 'GET', mode: 'cors', url: origin + '/disk-crate/js/scanner-ui.js' },
      async () => { throw new Error('offline'); },
      caches,
      scopeUrl
    );
    assert.equal(await offlineJs.text(), 'console.log(1)');
    await assert.rejects(
      () => sw.handleFetch(
        { method: 'GET', mode: 'cors', url: origin + '/disk-crate/missing.js' },
        async () => { throw new Error('missing'); },
        caches,
        scopeUrl
      ),
      /missing/
    );

    // Lie-fi timeout fallback: slow network returns cached response quickly and refreshes cache in background
    assert.equal(sw.NETWORK_TIMEOUT_MS, 3000);
    await bucket.put(
      origin + '/disk-crate/index.html',
      new Response('<html>cached-shell</html>', { status: 200 })
    );
    const slowSuccess = await sw.handleFetch(
      navReq,
      () => new Promise((resolve) => setTimeout(() => resolve(new Response('<html>refreshed-shell</html>', { status: 200 })), 55)),
      caches,
      scopeUrl,
      { networkTimeoutMs: 15 }
    );
    assert.equal(await slowSuccess.text(), '<html>cached-shell</html>');
    await new Promise((r) => setTimeout(r, 75));
    const bgUpdated = await bucket.match(origin + '/disk-crate/index.html');
    assert.equal(await bgUpdated.text(), '<html>refreshed-shell</html>');

    // Slow failing fetch after timeout returns cached response with zero unhandled rejection
    const slowFail = await sw.handleFetch(
      navReq,
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late timeout fail')), 40)),
      caches,
      scopeUrl,
      { networkTimeoutMs: 10 }
    );
    assert.equal(await slowFail.text(), '<html>refreshed-shell</html>');
    await new Promise((r) => setTimeout(r, 60));

    // Cache miss waits for slow network response normally instead of failing on timeout
    const uncachedSlow = await sw.handleFetch(
      { method: 'GET', mode: 'cors', url: origin + '/disk-crate/new-slow.js' },
      () => new Promise((resolve) => setTimeout(() => resolve(new Response('slow-ok', { status: 200 })), 35)),
      caches,
      scopeUrl,
      { networkTimeoutMs: 10 }
    );
    assert.equal(await uncachedSlow.text(), 'slow-ok');
  });

  it('wires ServiceWorkerGlobalScope install, activate, and fetch listeners', async () => {
    const caches = makeMockCaches();
    await caches.open('disk-crate-app-shell-legacy');
    const listeners = {};
    let skippedWaiting = false;
    let claimedClients = false;

    const mockSwGlobal = {
      URL,
      Response,
      Promise,
      setTimeout,
      clearTimeout,
      caches,
      registration: { scope: 'https://dopingus-build.github.io/disk-crate/' },
      skipWaiting: async () => { skippedWaiting = true; },
      clients: { claim: async () => { claimedClients = true; } },
      fetch: async (req) => new Response('live:' + req.url, { status: 200 }),
      addEventListener(type, fn) {
        listeners[type] = fn;
      }
    };
    mockSwGlobal.self = mockSwGlobal;
    mockSwGlobal.globalThis = mockSwGlobal;

    const swCode = fs.readFileSync(SW_PATH, 'utf8');
    vm.runInNewContext(swCode, mockSwGlobal, { filename: SW_PATH });

    let installPromise = null;
    listeners.install({ waitUntil(p) { installPromise = p; } });
    await installPromise;
    assert.equal(skippedWaiting, true);

    let activatePromise = null;
    listeners.activate({ waitUntil(p) { activatePromise = p; } });
    await activatePromise;
    assert.equal(claimedClients, true);
    assert.equal((await caches.keys()).includes('disk-crate-app-shell-legacy'), false);

    let responded = null;
    listeners.fetch({
      request: { method: 'GET', mode: 'navigate', url: 'https://dopingus-build.github.io/disk-crate/' },
      respondWith(p) { responded = p; }
    });
    assert.ok(responded);
    assert.ok((await (await responded).text()).includes('live:'));

    let skippedRespond = false;
    listeners.fetch({
      request: { method: 'GET', mode: 'cors', url: 'https://dopingus-build.github.io/disk-crate/scanner-assets/v1/manifest.json' },
      respondWith() { skippedRespond = true; }
    });
    assert.equal(skippedRespond, false);

    // Null workerScope and workerScope without skipWaiting / clients.claim
    sw.registerServiceWorkerListeners(null);
    const bareListeners = {};
    sw.registerServiceWorkerListeners({
      caches,
      registration: { scope: 'https://dopingus-build.github.io/disk-crate/' },
      addEventListener(type, fn) { bareListeners[type] = fn; }
    });
    let bareInstall = null;
    bareListeners.install({ waitUntil(p) { bareInstall = p; } });
    await bareInstall;
    let bareActivate = null;
    bareListeners.activate({ waitUntil(p) { bareActivate = p; } });
    await bareActivate;
  });
});

describe('App PWA theme-color, Service Worker registration, and Android share_target integration', () => {
  it('syncs <meta name="theme-color"> across themes and registers sw.js only on secure/localhost origins', async () => {
    const swCalls = [];
    const app = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      extraNavigator: {
        serviceWorker: {
          register(scriptUrl, opts) {
            swCalls.push({ scriptUrl, opts });
            return Promise.reject(new Error('sw blocked'));
          }
        }
      },
      matchMediaImpl: (query) => ({
        matches: query.includes('light'),
        addEventListener() {}
      })
    });

    assert.equal(app.elements.get('themeColorMeta').getAttribute('content'), '#11100f');
    await app.clickElement('themeBtnWashiLight');
    assert.equal(app.elements.get('themeColorMeta').getAttribute('content'), '#f6f3ec');
    await app.clickElement('themeBtnCrateSepia');
    assert.equal(app.elements.get('themeColorMeta').getAttribute('content'), '#ede4d3');
    await app.clickElement('themeBtnShibuyaNight');
    assert.equal(app.elements.get('themeColorMeta').getAttribute('content'), '#0d111a');
    await app.clickElement('themeBtnSystem');
    assert.equal(app.elements.get('themeColorMeta').getAttribute('content'), '#f6f3ec');

    assert.equal(swCalls.length, 1);
    assert.equal(swCalls[0].scriptUrl, './sw.js');
    assert.equal(swCalls[0].opts.scope, './');

    // Localhost & file:// / invalid location guards
    const localSwCalls = [];
    await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'http://127.0.0.1:4123',
      pathname: '/',
      extraNavigator: {
        serviceWorker: {
          register(scriptUrl) {
            localSwCalls.push(scriptUrl);
            return Promise.resolve({});
          }
        }
      }
    });
    assert.deepEqual(localSwCalls, ['./sw.js']);

    const fileSwCalls = [];
    await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'file://',
      pathname: '/Users/test/index.html',
      extraNavigator: {
        serviceWorker: {
          register() {
            fileSwCalls.push('called');
            return Promise.resolve({});
          }
        }
      }
    });
    assert.equal(fileSwCalls.length, 0);
  });

  it('handles Android Web Share Target (?share_title/text/url), strips share params cleanly, and opens Lens lookup', async () => {
    const app = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      search: '?share_title=Kessoku+Band&share_text=KSCL-737&share_url=https%3A%2F%2Fopen.spotify.com%2Falbum%2Fabc123'
    });
    await app.flush();

    // Share query params stripped cleanly while modal auto-opened in Cover/Lens review without requiring scanner packs
    assert.equal(app.window.location.search, '');
    assert.equal(app.elements.get('scannerModal').classList.contains('open'), true);
    assert.equal(app.elements.get('scannerCoverResultsBox').classList.contains('hidden'), false);
    assert.ok(app.elements.get('scannerLensInput').value.includes('KSCL-737'));
    assert.equal(app.elements.get('scannerCoverSnapImg').classList.contains('hidden'), true);
    assert.equal(app.elements.get('scannerCoverAddPhotoBtn').classList.contains('hidden'), true);
    assert.ok(app.elements.get('scannerHudPrimaryCard').innerHTML.includes('KSCL-737'));

    // Also verify empty/whitespace share query is a clean no-op (does not auto-open scanner)
    const emptyShareApp = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      search: '?mode=hunt&share_text=+++'
    });
    await emptyShareApp.flush();
    assert.equal(emptyShareApp.elements.get('scannerModal'), undefined);
    assert.equal(emptyShareApp.loadedDynamicAssets.length, 0);
  });

  it('shows Reload toast on Service Worker updates when controlled, ignores first install, and handles reg.waiting', async () => {
    const firstListeners = {};
    const firstRegListeners = {};
    const firstInstalling = {
      state: 'installing',
      addEventListener(type, fn) {
        if (type === 'statechange') firstListeners.state = fn;
      }
    };
    const firstApp = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      extraNavigator: {
        serviceWorker: {
          controller: null,
          addEventListener(type, fn) { firstListeners[type] = fn; },
          register() {
            return Promise.resolve({
              installing: firstInstalling,
              addEventListener(type, fn) { firstRegListeners[type] = fn; }
            });
          }
        }
      }
    });
    if (firstRegListeners.updatefound) firstRegListeners.updatefound();
    firstInstalling.state = 'installed';
    if (firstListeners.state) firstListeners.state();
    if (firstListeners.controllerchange) firstListeners.controllerchange();
    assert.equal(firstApp.elements.get('toastActionBtn').classList.contains('hidden'), true);

    const ctrlListeners = {};
    const regListeners = {};
    const workerListeners = {};
    const installingWorker = {
      state: 'installing',
      addEventListener(type, fn) { workerListeners[type] = fn; }
    };
    const controlledApp = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      extraNavigator: {
        serviceWorker: {
          controller: {},
          addEventListener(type, fn) { ctrlListeners[type] = fn; },
          register() {
            return Promise.resolve({
              installing: installingWorker,
              addEventListener(type, fn) { regListeners[type] = fn; }
            });
          }
        }
      }
    });
    let reloadCount = 0;
    controlledApp.window.location.reload = () => { reloadCount++; };

    regListeners.updatefound();
    installingWorker.state = 'installing';
    workerListeners.statechange();
    assert.equal(controlledApp.elements.get('toastActionBtn').classList.contains('hidden'), true);

    installingWorker.state = 'installed';
    workerListeners.statechange();
    assert.equal(controlledApp.elements.get('toastActionBtn').classList.contains('hidden'), false);
    assert.equal(controlledApp.elements.get('toastActionBtn').textContent, 'Reload');

    // Duplicate controllerchange does not re-trigger after updateToastShown = true
    ctrlListeners.controllerchange();
    await controlledApp.clickElement('toastActionBtn');
    assert.equal(reloadCount, 1);

    // Waiting worker already present on registration triggers immediately
    const waitingApp = await bootApp({
      catalogObject: makeValidRemoteCatalog(),
      origin: 'https://dopingus-build.github.io',
      pathname: '/disk-crate/',
      extraNavigator: {
        serviceWorker: {
          controller: {},
          addEventListener() {},
          register() { return Promise.resolve({ waiting: {} }); }
        }
      }
    });
    assert.equal(waitingApp.elements.get('toastActionBtn').textContent, 'Reload');
  });
});
