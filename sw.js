/**
 * @fileoverview Zero-dependency offline app-shell Service Worker for Disk Crate.
 * Precaches ONLY core non-scanner shell assets (0 KB of scanner JS/CSS/WASM on startup).
 * Uses network-first with Cache Storage fallback (`disk-crate-app-shell-v5`) and leaves
 * `/scanner-assets/` exclusively under `scanner-manager.js` (`disk-crate-scanner-assets-v1`).
 */
(function (root) {
  'use strict';

  const APP_SHELL_CACHE = 'disk-crate-app-shell-v5';
  const APP_SHELL_PREFIX = 'disk-crate-app-shell-';
  const NETWORK_TIMEOUT_MS = 3000;
  const CORE_PRECACHE_PATHS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './css/tokens.css',
    './css/styles.css',
    './css/cards.css',
    './css/modals.css',
    './icons/icon.svg',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/apple-touch-icon.png',
    './js/theme-init.js',
    './js/validate.js',
    './js/storage.js',
    './js/db.js',
    './js/cover-resolver.js',
    './js/track-resolver.js',
    './js/config.js',
    './js/sync.js',
    './js/sheet-adapter.js',
    './js/collection.js',
    './js/app-render.js',
    './js/app-sync.js',
    './js/app-media.js',
    './js/app-collection-modals.js',
    './js/app-catalog-loader.js',
    './js/app-lightbox.js',
    './js/app.js'
  ];

  function resolveScopeUrl(scopeUrl, workerScope) {
    if (scopeUrl) return String(scopeUrl);
    const scope = workerScope || root;
    if (scope && scope.registration && scope.registration.scope) {
      return String(scope.registration.scope);
    }
    if (scope && scope.location && scope.location.href) {
      return new URL('./', scope.location.href).href;
    }
    return 'http://127.0.0.1/';
  }

  async function installPrecache(cachesApi, scopeUrl) {
    if (!cachesApi || typeof cachesApi.open !== 'function') return [];
    const base = resolveScopeUrl(scopeUrl);
    const cache = await cachesApi.open(APP_SHELL_CACHE);
    const urls = CORE_PRECACHE_PATHS.map(function (relPath) {
      return new URL(relPath, base).href;
    });
    await cache.addAll(urls);
    return urls;
  }

  async function activateCleanup(cachesApi) {
    if (!cachesApi || typeof cachesApi.keys !== 'function' || typeof cachesApi.delete !== 'function') {
      return [];
    }
    const keys = await cachesApi.keys();
    const staleKeys = keys.filter(function (key) {
      return typeof key === 'string' && key.indexOf(APP_SHELL_PREFIX) === 0 && key !== APP_SHELL_CACHE;
    });
    await Promise.all(staleKeys.map(function (key) {
      return cachesApi.delete(key);
    }));
    return staleKeys;
  }

  function shouldHandleFetch(request, scopeOrigin) {
    if (!request || (request.method && request.method !== 'GET')) return false;
    let url;
    try {
      url = new URL(request.url);
    } catch (e) {
      return false;
    }
    if (scopeOrigin && url.origin !== scopeOrigin) return false;
    const pathname = url.pathname || '';
    if (pathname.indexOf('/scanner-assets/') !== -1) return false;
    if (/\/sw\.js$/i.test(pathname)) return false;
    if (/\/(?:api|auth)(?:\/|$)/.test(pathname)) return false;
    return true;
  }

  async function matchCachedEntry(cachesApi, request, isNavigate, base) {
    if (!cachesApi || typeof cachesApi.open !== 'function') return null;
    try {
      const cache = await cachesApi.open(APP_SHELL_CACHE);
      if (isNavigate) {
        return (
          (await cache.match(new URL('./index.html', base).href)) ||
          (await cache.match(new URL('./', base).href)) ||
          null
        );
      }
      return (await cache.match(request, { ignoreSearch: true })) || null;
    } catch (e) {
      return null;
    }
  }

  async function handleFetch(request, fetchFn, cachesApi, scopeUrl, opts) {
    const base = resolveScopeUrl(scopeUrl);
    const isNavigate = request.mode === 'navigate';
    const timeoutMs = opts && typeof opts.networkTimeoutMs === 'number'
      ? opts.networkTimeoutMs
      : NETWORK_TIMEOUT_MS;
    const cached = await matchCachedEntry(cachesApi, request, isNavigate, base);

    const livePromise = Promise.resolve()
      .then(function () { return fetchFn(request); })
      .then(async function (response) {
        if (response && response.ok && cachesApi && typeof cachesApi.open === 'function') {
          try {
            const cache = await cachesApi.open(APP_SHELL_CACHE);
            const cacheKey = isNavigate ? new URL('./index.html', base).href : request;
            await cache.put(cacheKey, response.clone());
          } catch (e) {}
        }
        return response;
      });

    if (cached && timeoutMs > 0) {
      let timer = null;
      let timedOut = false;
      const timeoutPromise = new Promise(function (resolve) {
        timer = setTimeout(function () {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
      });
      try {
        const winner = await Promise.race([livePromise, timeoutPromise]);
        if (timer !== null) clearTimeout(timer);
        if (timedOut || !winner) {
          livePromise.catch(function () {});
          return cached;
        }
        return winner;
      } catch (err) {
        if (timer !== null) clearTimeout(timer);
        return cached;
      }
    }

    try {
      return await livePromise;
    } catch (err) {
      if (cached) return cached;
      throw err;
    }
  }

  function registerServiceWorkerListeners(workerScope) {
    if (!workerScope || typeof workerScope.addEventListener !== 'function') return;

    workerScope.addEventListener('install', function (event) {
      const scopeUrl = resolveScopeUrl(null, workerScope);
      event.waitUntil(
        installPrecache(workerScope.caches, scopeUrl).then(function () {
          if (typeof workerScope.skipWaiting === 'function') {
            return workerScope.skipWaiting();
          }
          return undefined;
        })
      );
    });

    workerScope.addEventListener('activate', function (event) {
      event.waitUntil(
        activateCleanup(workerScope.caches).then(function () {
          if (workerScope.clients && typeof workerScope.clients.claim === 'function') {
            return workerScope.clients.claim();
          }
          return undefined;
        })
      );
    });

    workerScope.addEventListener('fetch', function (event) {
      const scopeUrl = resolveScopeUrl(null, workerScope);
      const scopeOrigin = new URL(scopeUrl).origin;
      if (!shouldHandleFetch(event.request, scopeOrigin)) return;
      event.respondWith(
        handleFetch(event.request, workerScope.fetch.bind(workerScope), workerScope.caches, scopeUrl)
      );
    });
  }

  const isServiceWorkerThread =
    typeof self !== 'undefined' &&
    self &&
    typeof self.skipWaiting === 'function' &&
    typeof self.addEventListener === 'function';

  if (isServiceWorkerThread) {
    registerServiceWorkerListeners(self);
  }

  const exported = {
    APP_SHELL_CACHE: APP_SHELL_CACHE,
    APP_SHELL_PREFIX: APP_SHELL_PREFIX,
    NETWORK_TIMEOUT_MS: NETWORK_TIMEOUT_MS,
    CORE_PRECACHE_PATHS: CORE_PRECACHE_PATHS,
    resolveScopeUrl: resolveScopeUrl,
    installPrecache: installPrecache,
    activateCleanup: activateCleanup,
    shouldHandleFetch: shouldHandleFetch,
    handleFetch: handleFetch,
    registerServiceWorkerListeners: registerServiceWorkerListeners
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : null);
