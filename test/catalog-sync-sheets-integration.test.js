'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  ROOT_DIR, HTML_PATH, LEGACY_HTML_PATH, CSS_PATH,
  SAMPLE_CATALOG_PATH, APP_PATH, deriveStoragePrefix,
  getPresetTestFixtures, readAppHtml, readValidatorSource,
  createElementStub, buildDomElements, createStorage, bootApp,
  makeValidRemoteCatalog, makeRichTestCatalog, makeFakeSyncJwt, makeCacheStorageMock
} = require('./helpers/app-harness.js');

describe('GitHub Cloud Sync integration', () => {
  it('hides auth and sync controls when syncApiUrl is empty and redirects via location.assign when enabled', async () => {
    const appDisabled = await bootApp({
      catalogObject: JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8')),
      syncApiUrl: ''
    });
    assert.equal(appDisabled.elements.get('githubAuthBtn').classList.contains('hidden'), true);
    assert.equal(appDisabled.elements.get('githubSignOutBtn').classList.contains('hidden'), true);
    assert.equal(appDisabled.elements.get('syncStatusPill').classList.contains('hidden'), true);

    const appEnabled = await bootApp({
      catalogObject: JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8')),
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev'
    });
    assert.equal(appEnabled.elements.get('githubAuthBtn').classList.contains('hidden'), false);
    assert.equal(appEnabled.elements.get('githubSignOutBtn').classList.contains('hidden'), true);

    await appEnabled.clickElement('githubAuthBtn');
    assert.equal(appEnabled.locationNavigations.length, 1);
    assert.ok(
      appEnabled.locationNavigations[0].startsWith(
        'https://cd-hunt-sync.tndo.workers.dev/auth/login?redirect='
      )
    );
  });

  it('captures #auth_token hash, pulls cloud state to restore catalog/progress, and preserves local progress on sign-out', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const catalogUrl = 'https://cdn.example/sample-catalog.json';
    const prefix = deriveStoragePrefix({
      sourceUrl: catalogUrl,
      meta: sampleCatalog.meta,
      items: sampleCatalog.items
    });
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const putCalls = [];

    const app = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      hash: '#auth_token=' + encodeURIComponent(jwt),
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                user: { login: 'alice' },
                updatedAt: 1700000005000,
                state: {
                  schemaVersion: 1,
                  updatedAt: 1700000005000,
                  activeCatalogUrl: catalogUrl,
                  catalogs: {
                    [prefix]: {
                      updatedAt: 1700000005000,
                      checklist: { 'sample-01': true },
                      viewMode: 'grid',
                      noteDismissed: true,
                      customCovers: {
                        'sample-01': {
                          variants: [{ url: 'https://img.example/custom.jpg', label: 'Cloud Custom', catNo: '', source: 'custom', isRegular: true }],
                          selectedIndex: 0
                        }
                      },
                      selectedVariants: {
                        'sample-01': { url: 'https://img.example/custom.jpg', selectedIndex: 0 }
                      }
                    }
                  }
                }
              };
            }
          };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          putCalls.push(JSON.parse(init.body));
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (url === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    assert.equal(app.localStorage.getItem('cd_hunt_sync_token_v1'), jwt);
    assert.ok(app.historyUpdates.length >= 1);
    assert.equal(app.localStorage.getItem('cd_hunt_catalog_url_v1'), catalogUrl);
    assert.equal(app.elements.get('githubAuthBtn').classList.contains('hidden'), true);
    assert.equal(app.elements.get('githubSignOutBtn').classList.contains('hidden'), false);
    assert.ok(app.elements.get('syncStatusPill').textContent.includes('alice'));

    const checklistMap = JSON.parse(app.localStorage.getItem(prefix + '_checklist_v2'));
    assert.equal(checklistMap['sample-01'], true);
    const cache = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cache['sample-01'].variants[0].label, 'Cloud Custom');
    assert.equal(cache['sample-01'].variants[0].source, 'custom');

    // Sign out preserves local catalog & acquired progress while clearing session token
    await app.clickElement('githubSignOutBtn');
    assert.equal(app.localStorage.getItem('cd_hunt_sync_token_v1'), null);
    assert.equal(app.elements.get('githubAuthBtn').classList.contains('hidden'), false);
    assert.equal(app.elements.get('githubSignOutBtn').classList.contains('hidden'), true);
    assert.equal(JSON.parse(app.localStorage.getItem(prefix + '_checklist_v2'))['sample-01'], true);
  });

  it('pushes debounced compact custom-cover-only payloads without public MusicBrainz bloat', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const catalogUrl = 'https://cdn.example/sample-catalog.json';
    const prefix = deriveStoragePrefix({
      sourceUrl: catalogUrl,
      meta: sampleCatalog.meta,
      items: sampleCatalog.items
    });
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const putRequests = [];

    const app = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      savedCatalogUrl: catalogUrl,
      initialStorage: {
        cd_hunt_sync_token_v1: jwt,
        [prefix + '_cover_cache_v6']: {
          'dig-01': {
            variants: [{ url: 'https://coverartarchive.org/release/mb-1/front-500.jpg', label: 'Regular', catNo: 'SRCL-1', source: 'musicbrainz', isRegular: true }],
            selectedIndex: 0
          }
        }
      },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return { user: { login: 'alice' }, state: null, updatedAt: null };
            }
          };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          putRequests.push({
            auth: init.headers && (init.headers.Authorization || init.headers.authorization),
            body: JSON.parse(init.body)
          });
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (url === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    const initialPuts = putRequests.length;

    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '0' });
    await app.clickElement('lbToggleCustomBtn');
    app.elements.get('customCoverInput').value = 'https://img.example/only-custom.jpg';
    app.elements.get('customCoverLabel').value = 'Custom Edition';
    await app.clickElement('saveCustomCoverBtn');
    await app.flush();

    assert.ok(putRequests.length > initialPuts, 'Expected debounced PUT /api/state request');
    const latest = putRequests[putRequests.length - 1];
    assert.equal(latest.auth, 'Bearer ' + jwt);
    const catState = latest.body.catalogs[prefix];
    assert.equal(catState.checklist['sample-01'], true);
    assert.ok(catState.customCovers['sample-01']);
    assert.equal(catState.customCovers['sample-01'].variants[0].url, 'https://img.example/only-custom.jpg');
    assert.equal(catState.customCovers['dig-01'], undefined, 'Public MusicBrainz covers must not be synced');
  });

  it('auto-discovers <login>/cd-metadata/main/index.json when signed in without an active catalog and falls back cleanly on 404', async () => {
    const userCatalogUrl = 'https://raw.githubusercontent.com/alice/cd-metadata/main/main.json';
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const requestedUrls = [];

    const appFound = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        requestedUrls.push(String(url));
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (url === 'https://raw.githubusercontent.com/alice/cd-metadata/main/index.json') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                schemaVersion: 1,
                catalogs: [{ title: 'Alice Custom', url: userCatalogUrl }]
              };
            }
          };
        }
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    assert.ok(requestedUrls.includes('https://raw.githubusercontent.com/alice/cd-metadata/main/index.json'));
    assert.equal(appFound.elements.get('catalogLoaderScreen').classList.contains('hidden'), false);
    assert.equal(
      appFound.elements.get('catalogUrlInput').value,
      'https://raw.githubusercontent.com/alice/cd-metadata/main/index.json'
    );
    assert.ok(appFound.elements.get('activeCatalogInfo').textContent.includes('Loaded alice/cd-metadata'));
    assert.ok(appFound.elements.get('catalogPresetsList').innerHTML.includes('Alice Custom'));

    const app404 = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (url === 'https://raw.githubusercontent.com/alice/cd-metadata/main/index.json') {
          return { ok: false, status: 404, async json() { return {}; } };
        }
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    assert.equal(app404.localStorage.getItem('cd_hunt_catalog_url_v1'), null);
    assert.equal(app404.elements.get('catalogLoaderScreen').classList.contains('hidden'), false);
  });

  it('degrades gracefully on 503 paused, 429 rate-limited, 401 expired session, and offline pull errors', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const jwt = makeFakeSyncJwt({ login: 'alice' });

    const app503 = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url) => {
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state') {
          return { ok: false, status: 503, async json() { return { paused: true, resetsAt: '00:00 UTC' }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    assert.ok(app503.elements.get('syncStatusPill').textContent.includes('Paused until 00:00 UTC'));

    const app429 = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          return { ok: false, status: 429, headers: new Map([['Retry-After', '30']]), async json() { return { retryAfterSeconds: 30 }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    app429.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app429.flush();
    assert.ok(app429.elements.get('syncStatusPill').textContent.includes('Rate limited'));

    const app401 = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url) => {
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state') {
          return { ok: false, status: 401, async json() { return { error: 'Unauthorized' }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    assert.ok(app401.elements.get('syncStatusPill').textContent.includes('Session expired'));
    assert.equal(app401.localStorage.getItem('cd_hunt_sync_token_v1'), null);
    assert.equal(app401.elements.get('githubAuthBtn').classList.contains('hidden'), false);

    const appOffline = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url) => {
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state') {
          throw new Error('network down');
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    assert.ok(appOffline.elements.get('syncStatusPill').textContent.includes('Offline'));
  });

  it('flushes pending debounced pushes immediately with keepalive on visibilitychange/pagehide and skips when idle or signed out', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const catalogUrl = 'https://cdn.example/sample-catalog.json';
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const putCalls = [];

    const app = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 5000,
      savedCatalogUrl: catalogUrl,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                user: { login: 'alice' },
                updatedAt: 1000,
                state: { schemaVersion: 1, updatedAt: 1000, activeCatalogUrl: catalogUrl, catalogs: {} }
              };
            }
          };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          putCalls.push({ keepalive: init.keepalive, body: JSON.parse(init.body) });
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (url === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    // No pending timer -> visibilitychange / pagehide do not fire redundant PUTs
    await app.triggerVisibilityChange('hidden');
    await app.triggerPageHide();
    assert.equal(putCalls.length, 0);

    // Pending edit -> visibilitychange('hidden') immediately flushes once with keepalive: true
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app.triggerVisibilityChange('hidden');
    await app.triggerPageHide();
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].keepalive, true);

    // Sign out with pending edit -> cleared timer must not fire on pagehide
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app.clickElement('githubSignOutBtn');
    await app.triggerPageHide();
    assert.equal(putCalls.length, 1);
  });

  it('handles mid-session PUT 413, 401, 503 paused short-circuit, and offline PUT failures', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const jwt = makeFakeSyncJwt({ login: 'alice' });

    let nextPutStatus = 413;
    let putCount = 0;

    const app = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          putCount++;
          if (nextPutStatus === 'offline') {
            throw new Error('put network error');
          }
          if (nextPutStatus === 413) {
            return { ok: false, status: 413, async json() { return { error: 'Payload too large' }; } };
          }
          if (nextPutStatus === 503) {
            return { ok: false, status: 503, async json() { return { paused: true, resetsAt: '00:00 UTC' }; } };
          }
          if (nextPutStatus === 401) {
            return { ok: false, status: 401, async json() { return { error: 'Unauthorized' }; } };
          }
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    // 413 Payload Too Large
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app.flush();
    assert.ok(app.elements.get('syncStatusPill').textContent.includes('Too large for cloud'));

    // Network failure on PUT -> Offline status
    nextPutStatus = 'offline';
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app.flush();
    assert.ok(app.elements.get('syncStatusPill').textContent.includes('Offline — saved locally'));

    // 503 Paused on PUT -> enters paused state and short-circuits further PUT requests
    nextPutStatus = 503;
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app.flush();
    assert.ok(app.elements.get('syncStatusPill').textContent.includes('Paused until 00:00 UTC'));
    const countWhenPaused = putCount;
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    await app.flush();
    assert.equal(putCount, countWhenPaused, 'Paused client must not hammer /api/state');

    // Fresh boot for mid-session 401 Unauthorized on PUT
    const app401Put = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 10,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          return { ok: false, status: 401, async json() { return { error: 'Unauthorized' }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    app401Put.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    await app401Put.flush();
    assert.equal(app401Put.localStorage.getItem('cd_hunt_sync_token_v1'), null);
    assert.equal(app401Put.elements.get('githubAuthBtn').classList.contains('hidden'), false);
    assert.ok(app401Put.elements.get('syncStatusPill').textContent.includes('Session expired'));
  });

  it('conserves D1 write quota across rapid toggles and background cover lookups while pushing UI mutations and honoring ?syncApi= safely', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const catalogUrl = 'https://cdn.example/sample-catalog.json';
    const prefix = deriveStoragePrefix({
      sourceUrl: catalogUrl,
      meta: sampleCatalog.meta,
      items: sampleCatalog.items
    });
    const jwt = makeFakeSyncJwt({ login: 'alice' });

    class MockVerifiedImage {
      set src(val) {
        this._src = val;
        setTimeout(() => {
          this.naturalWidth = 500;
          this.naturalHeight = 500;
          if (typeof this.onload === 'function') this.onload();
        }, 1);
      }
    }

    // 1) Coalescing rapid toggles + zero PUTs during background cover resolution
    const coalescePuts = [];
    const appCoalesce = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      syncDebounceMs: 40,
      savedCatalogUrl: catalogUrl,
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      imageImpl: MockVerifiedImage,
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        if (s === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                user: { login: 'alice' },
                updatedAt: 1000,
                state: { schemaVersion: 1, updatedAt: 1000, activeCatalogUrl: catalogUrl, catalogs: {} }
              };
            }
          };
        }
        if (s === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'PUT') {
          coalescePuts.push(JSON.parse(init.body));
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (s === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        if (s.includes('musicbrainz.org/ws/2/release/')) {
          return { ok: true, status: 200, async json() { return { releases: [{ id: 'mb-rel-1', status: 'Official' }] }; } };
        }
        if (s.includes('coverartarchive.org/release/mb-rel-1')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { images: [{ front: true, thumbnails: { '500': 'https://img.example/mb-front-500.jpg' } }] };
            }
          };
        }
        if (s.includes('itunes.apple.com/search')) {
          return { ok: true, status: 200, async json() { return { results: [] }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    // Background MusicBrainz cover resolution caches locally but makes 0 cloud PUTs
    await appCoalesce.triggerIntersection('sample-01');
    await new Promise((r) => setTimeout(r, 60));
    const localCache = JSON.parse(appCoalesce.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.ok(localCache && localCache['sample-01'] && localCache['sample-01'].variants.length > 0);
    assert.equal(coalescePuts.length, 0, 'Background cover resolution must not trigger cloud PUTs');

    // 5 rapid synchronous clicks coalesce into 1 PUT
    for (let i = 0; i < 5; i++) {
      appCoalesce.triggerDocumentClick('toggle-acq', { 'data-id': 'sample-01' });
    }
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(coalescePuts.length, 1);

    // 2) All explicit user mutation entrypoints trigger a cloud push + ?syncApi= override validation
    const requestedUrlsLoopback = [];
    const appMutations = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      search: '?syncApi=http://127.0.0.1:8787',
      syncDebounceMs: 10,
      savedCatalogUrl: catalogUrl,
      initialStorage: {
        cd_hunt_sync_token_v1: jwt,
        [prefix + '_cover_cache_v6']: {
          'sample-01': {
            variants: [
              { url: 'https://custom.example/a.jpg', label: 'A', catNo: '', source: 'custom', isRegular: true },
              { url: 'https://custom.example/b.jpg', label: 'B', catNo: '', source: 'custom', isRegular: false }
            ],
            selectedIndex: 0
          }
        }
      },
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        requestedUrlsLoopback.push(`${String(init.method || 'GET').toUpperCase()} ${s}`);
        const method = String(init.method || 'GET').toUpperCase();
        if (s === 'http://127.0.0.1:8787/api/state' && method === 'GET') {
          return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
        }
        if (s === 'http://127.0.0.1:8787/api/state' && method === 'PUT') {
          return { ok: true, status: 200, async json() { return { ok: true, updatedAt: Date.now() }; } };
        }
        if (s === catalogUrl) {
          return { ok: true, status: 200, async json() { return sampleCatalog; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    const countPuts = () => requestedUrlsLoopback.filter((x) => x === 'PUT http://127.0.0.1:8787/api/state').length;
    await appMutations.flush();
    const basePuts = countPuts();

    await appMutations.clickElement('viewModeBtn');
    assert.equal(countPuts(), basePuts + 1, 'viewModeBtn should push');

    await appMutations.clickElement('dismissNoteBtn');
    assert.equal(countPuts(), basePuts + 2, 'dismissNoteBtn should push');

    await appMutations.clickElement('restoreNoteBtn');
    assert.equal(countPuts(), basePuts + 3, 'restoreNoteBtn should push');

    appMutations.triggerDocumentClick('select-var', { 'data-id': 'sample-01', 'data-idx': '1' });
    await appMutations.flush();
    assert.equal(countPuts(), basePuts + 4, 'select-var should push');

    appMutations.triggerDocumentClick('del-var', { 'data-id': 'sample-01', 'data-idx': '1' });
    await appMutations.flush();
    assert.equal(countPuts(), basePuts + 5, 'del-var should push');

    appMutations.elements.get('backupTextarea').value = JSON.stringify({
      checklist: { 'sample-01': true },
      covers: {},
      viewMode: 'grid'
    });
    await appMutations.clickElement('importBackupBtn');
    assert.equal(countPuts(), basePuts + 6, 'importBackupBtn should push');

    // Non-loopback ?syncApi=https://evil.example must be ignored in favor of config.syncApiUrl
    const evilUrls = [];
    await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      search: '?syncApi=https://evil.example',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url) => {
        evilUrls.push(String(url));
        return { ok: true, status: 200, async json() { return { user: { login: 'alice' }, state: null, updatedAt: null }; } };
      }
    });
    assert.equal(evilUrls.some((u) => u.includes('evil.example')), false);
    assert.ok(evilUrls.includes('https://cd-hunt-sync.tndo.workers.dev/api/state'));
  });
});

describe('Google Sheet direct loading, JSON hybrid overlay, and Agent Link button', () => {
  it('loads a public Google Sheet URL directly via CSV export, applies Got it? checkmarks, and renders items', async () => {
    const csvText = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'sample-catalog-sheet.csv'), 'utf8')
      .replace('FALSE,Video Game Soundtracks,Capcom', 'TRUE,Video Game Soundtracks,Capcom');
    const fetchedUrls = [];

    const app = await bootApp({
      search: '?catalog=' + encodeURIComponent('https://docs.google.com/spreadsheets/d/sheet123abc/edit?usp=drivesdk'),
      fetchImpl: async (url) => {
        fetchedUrls.push(String(url));
        if (String(url) === 'https://docs.google.com/spreadsheets/d/sheet123abc/export?format=csv') {
          return {
            ok: true,
            status: 200,
            async text() {
              return csvText;
            }
          };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    assert.ok(fetchedUrls.includes('https://docs.google.com/spreadsheets/d/sheet123abc/export?format=csv'));
    assert.notEqual(app.elements.get('errorBanner').style.display, 'block');
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 3');
    const gridHtml = app.elements.get('albumGrid').innerHTML;
    assert.ok(gridHtml.includes('Capcom'));
    assert.ok(gridHtml.includes('CPCA-1004'));
    assert.ok(app.elements.get('digitalGrid').innerHTML.includes('Hanatan'));
  });

  it('merges live Google Sheet overlay onto JSON catalog with meta.googleSheetUrl and falls back offline', async () => {
    const baseJson = {
      schemaVersion: 1,
      meta: {
        title: 'Hybrid Hunt',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/hybrid999/edit'
      },
      categories: [
        { key: 'All', label: 'All Releases', dot: '#a1a1aa' },
        { key: 'J-Rock', label: 'J-Rock', dot: '#f43f5e' }
      ],
      items: [
        {
          id: 'cur-akfg',
          category: 'J-Rock',
          artist: 'Asian Kung-Fu Generation',
          title: 'Sol-fa',
          regCatNo: 'KSCL-737',
          catalog: 'KSCL-737 (通常盤)',
          kana: 'ア',
          filing: 'Look under ア',
          price: '¥400–¥800'
        }
      ]
    };

    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'TRUE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,High,"Book Off, Disk Union"',
      'FALSE,Game OST,Keiichi Okabe,NieR:Automata OST,SQEX-10589~91,Look under ナ,¥2,500,Medium,Mandarake'
    ].join('\n');

    const appMerged = await bootApp({
      search: '?catalog=' + encodeURIComponent('https://cdn.example/hybrid.json'),
      fetchImpl: async (url) => {
        if (String(url) === 'https://cdn.example/hybrid.json') {
          return { ok: true, status: 200, async json() { return baseJson; } };
        }
        if (String(url) === 'https://docs.google.com/spreadsheets/d/hybrid999/export?format=csv') {
          return { ok: true, status: 200, async text() { return sheetCsv; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });

    assert.equal(appMerged.elements.get('progressBadge').textContent, '1 / 2');
    assert.ok(appMerged.elements.get('albumGrid').innerHTML.includes('NieR:Automata OST'));

    // Offline fallback when Google Sheet CSV fails to load
    const appFallback = await bootApp({
      search: '?catalog=' + encodeURIComponent('https://cdn.example/hybrid.json'),
      fetchImpl: async (url) => {
        if (String(url) === 'https://cdn.example/hybrid.json') {
          return { ok: true, status: 200, async json() { return baseJson; } };
        }
        if (String(url) === 'https://docs.google.com/spreadsheets/d/hybrid999/export?format=csv') {
          throw new Error('Sheet unreachable offline');
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });
    assert.equal(appFallback.elements.get('progressBadge').textContent, '0 / 1');
    assert.notEqual(appFallback.elements.get('errorBanner').style.display, 'block');
  });

  it('reveals #copyAgentLinkBtn when pullCloudState returns shareUrl and copies Markdown share link', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const jwt = makeFakeSyncJwt({ login: 'alice' });
    const shareUrl = 'https://cd-hunt-sync.tndo.workers.dev/api/share/signed-share-token-abc';

    const app = await bootApp({
      catalogObject: sampleCatalog,
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      initialStorage: { cd_hunt_sync_token_v1: jwt },
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        if (url === 'https://cd-hunt-sync.tndo.workers.dev/api/state' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                ok: true,
                user: { login: 'alice' },
                state: null,
                updatedAt: null,
                shareToken: 'signed-share-token-abc',
                shareUrl
              };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    const agentBtn = app.elements.get('copyAgentLinkBtn');
    assert.equal(agentBtn.classList.contains('hidden'), false);
    await app.clickElement('copyAgentLinkBtn');
    assert.ok(app.copiedTexts.includes(shareUrl + '?format=markdown'));
    assert.equal(app.elements.get('toast').textContent, 'Copied semi-private Agent status link');

    await app.clickElement('githubSignOutBtn');
    assert.equal(agentBtn.classList.contains('hidden'), true);
  });

  it('loads local .csv files via #catalogFileInput without needing JSON', async () => {
    const csvText = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'sample-catalog-sheet.csv'), 'utf8')
      .replace('FALSE,Video Game Soundtracks,Capcom', 'TRUE,Video Game Soundtracks,Capcom');

    const app = await bootApp();
    await app.selectLocalFile('trip-sheet.csv', csvText);

    assert.equal(app.elements.get('progressBadge').textContent, '1 / 3');
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('CPCA-1004'));
    assert.equal(app.elements.get('toast').textContent, 'Loaded local CSV: trip-sheet.csv');
    assert.equal(app.elements.get('copyShareLinkBtn').classList.contains('hidden'), true);

    // Also handles CSV content even if filename lacks .csv extension (both Disk Crate and legacy CD Hunt headers)
    await app.selectLocalFile('exported-sheet.txt', csvText);
    assert.equal(app.elements.get('toast').textContent, 'Loaded local CSV: exported-sheet.txt');

    const legacyPrefixCsvText = csvText.replace(
      'Disk Crate Physical & Digital Release Checklist',
      'CD Hunt Physical & Digital Release Checklist'
    );
    await app.selectLocalFile('legacy-exported-sheet.txt', legacyPrefixCsvText);
    assert.equal(app.elements.get('toast').textContent, 'Loaded local CSV: legacy-exported-sheet.txt');
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 3');
  });

  it('caches Google Sheet CSV offline and preserves explicit local unchecks across Sheet reloads', async () => {
    const csvText = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'TRUE,Game OST,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,¥3000,High,Mandarake',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
    ].join('\n');
    const sheetUrl = 'https://docs.google.com/spreadsheets/d/offlineSheet1/edit';
    const exportUrl = 'https://docs.google.com/spreadsheets/d/offlineSheet1/export?format=csv';

    // 1. Initial online load: seeds CPCA-1004 (TRUE in Sheet) and caches CSV locally
    const app1 = await bootApp({
      search: '?catalog=' + encodeURIComponent(sheetUrl),
      fetchImpl: async (url) => {
        if (String(url) === exportUrl) {
          return { ok: true, status: 200, async text() { return csvText; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });
    assert.equal(app1.elements.get('progressBadge').textContent, '1 / 2');

    // User explicitly unchecks CPCA-1004 inside cd-hunt
    app1.triggerDocumentClick('toggle-acq', { 'data-id': 'sheet-cpca-1004' });
    assert.equal(app1.elements.get('progressBadge').textContent, '0 / 2');

    // 2. Subsequent offline reload with saved localStorage: restores CSV from offline cache
    //    AND preserves explicit uncheck instead of re-checking CPCA-1004 from stale TRUE in Sheet
    const savedSnapshot = Object.fromEntries(app1.localStorage._store.entries());
    const appOffline = await bootApp({
      initialStorage: savedSnapshot,
      fetchImpl: async (url) => {
        if (String(url) === exportUrl) {
          throw new Error('Device offline');
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });
    assert.equal(appOffline.elements.get('toast').textContent, 'Loaded cached Google Sheet (offline)');
    assert.equal(appOffline.elements.get('progressBadge').textContent, '0 / 2');
    assert.ok(appOffline.elements.get('albumGrid').innerHTML.includes('Sol-fa'));
  });

  it('reveals #sheetSyncBotBanner with Service Account email when /api/status reports configured, and hides when unconfigured', async () => {
    const botEmail = 'cd-hunt-sync@cd-hunt-sheets.iam.gserviceaccount.com';
    const appConfigured = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      fetchImpl: async (url) => {
        if (String(url) === 'https://cd-hunt-sync.tndo.workers.dev/api/status') {
          return {
            ok: true,
            status: 200,
            async json() {
              return { ok: true, sheetSync: { configured: true, serviceAccountEmail: botEmail } };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    const banner = appConfigured.elements.get('sheetSyncBotBanner');
    assert.equal(banner.classList.contains('hidden'), false);
    assert.ok(appConfigured.elements.get('sheetSyncBotText').textContent.includes(botEmail));
    await appConfigured.clickElement('copySheetBotEmailBtn');
    assert.ok(appConfigured.copiedTexts.includes(botEmail));

    const appUnconfigured = await bootApp({
      syncApiUrl: 'https://cd-hunt-sync.tndo.workers.dev',
      fetchImpl: async (url) => {
        if (String(url) === 'https://cd-hunt-sync.tndo.workers.dev/api/status') {
          return {
            ok: true,
            status: 200,
            async json() {
              return { ok: true, sheetSync: { configured: false, serviceAccountEmail: null } };
            }
          };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    assert.equal(appUnconfigured.elements.get('sheetSyncBotBanner').classList.contains('hidden'), true);
  });

  it('auto-deduplicates duplicate rows across Google Sheet URL, local CSV, hybrid overlay, and warns on duplicate JSON', async () => {
    const dupSheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Game OST,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,¥3000,,',
      'TRUE,Game OST,Capcom,Breath of Fire III OST (Dup),CPCA-1004,Look under ブ,¥3500,High,Mandarake',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
    ].join('\n');

    // 1) Direct Google Sheet load via submit UI -> deduplicates 3 rows to 2 cards & shows warning toast
    const appSheet = await bootApp({
      fetchImpl: async (url) => {
        if (String(url).includes('export?format=csv')) {
          return { ok: true, status: 200, async text() { return dupSheetCsv; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    await appSheet.inputText('catalogUrlInput', 'https://docs.google.com/spreadsheets/d/dupSheet99/edit');
    await appSheet.clickElement('loadCatalogUrlBtn');
    assert.equal(appSheet.elements.get('progressBadge').textContent, '1 / 2');
    assert.ok(appSheet.elements.get('toast').textContent.includes('Merged 1 duplicate row (CPCA-1004)'));

    // 2) Local .csv upload -> deduplicates & includes merge notice in toast
    await appSheet.selectLocalFile('dups.csv', dupSheetCsv);
    assert.equal(appSheet.elements.get('progressBadge').textContent, '1 / 2');
    assert.ok(appSheet.elements.get('toast').textContent.includes('Loaded local CSV: dups.csv'));
    assert.ok(appSheet.elements.get('toast').textContent.includes('Merged 1 duplicate row'));

    // 3) Standalone JSON catalog containing duplicate regCatNo -> shows non-blocking warning toast
    const dupJsonCatalog = {
      schemaVersion: 1,
      meta: { title: 'Dup JSON Check' },
      items: [
        {
          id: 'j1',
          category: 'Rock',
          artist: 'AKFG',
          title: 'Sol-fa',
          regCatNo: 'KSCL-737',
          catalog: 'KSCL-737',
          kana: 'ア',
          filing: 'Look under ア',
          price: '¥500'
        },
        {
          id: 'j2',
          category: 'Rock',
          artist: 'AKFG',
          title: 'Sol-fa Duplicate',
          regCatNo: 'KSCL-737',
          catalog: 'KSCL-737',
          kana: 'ア',
          filing: 'Look under ア',
          price: '¥500'
        }
      ]
    };
    const appJson = await bootApp({
      search: '?catalog=' + encodeURIComponent('https://cdn.example/dup.json'),
      fetchImpl: async (url) => {
        if (String(url) === 'https://cdn.example/dup.json') {
          return { ok: true, status: 200, async json() { return dupJsonCatalog; } };
        }
        throw new Error('Unexpected fetch: ' + url);
      }
    });
    assert.ok(appJson.elements.get('toast').textContent.includes('Warning: 1 duplicate catalog entry (KSCL-737)'));
  });

  it('handles hybrid JSON + Google Sheet deduplication, offline cached duplicate Sheet reload, local duplicate JSON, and content-sniffed CSV upload', async () => {
    const hybridJson = {
      schemaVersion: 1,
      meta: {
        title: 'Hybrid Dup',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/hybridDup1/edit'
      },
      items: [
        {
          id: 'cur-akfg',
          category: 'J-Rock',
          artist: 'Asian Kung-Fu Generation',
          title: 'Sol-fa',
          regCatNo: 'KSCL-737',
          catalog: 'KSCL-737',
          kana: 'ア',
          filing: 'Look under ア',
          price: '¥500'
        }
      ]
    };
    const hybridSheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off',
      'FALSE,Game OST,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,"¥3,000",,',
      'TRUE,Game OST,Capcom,Breath of Fire III OST (Dup),CPCA-1004,Look under ブ,"¥3,500",High,Mandarake'
    ].join('\n');

    // 1) Hybrid JSON + meta.googleSheetUrl with duplicate Sheet rows
    const appHybrid = await bootApp({
      fetchImpl: async (url) => {
        if (String(url) === 'https://cdn.example/hybrid-dup.json') {
          return { ok: true, status: 200, async json() { return hybridJson; } };
        }
        if (String(url) === 'https://docs.google.com/spreadsheets/d/hybridDup1/export?format=csv') {
          return { ok: true, status: 200, async text() { return hybridSheetCsv; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    await appHybrid.inputText('catalogUrlInput', 'https://cdn.example/hybrid-dup.json');
    await appHybrid.clickElement('loadCatalogUrlBtn');
    assert.equal(appHybrid.elements.get('progressBadge').textContent, '1 / 2');
    assert.ok(appHybrid.elements.get('toast').textContent.includes('Merged 1 duplicate row (CPCA-1004)'));
    await appHybrid.clickElement('viewModeBtn');
    const gridHtml = appHybrid.elements.get('albumGrid').innerHTML;
    assert.ok(gridHtml.includes('Priority: High'));
    assert.ok(gridHtml.includes('Mandarake'));

    // 2) Offline cached Google Sheet reload with duplicates (app.js line 473)
    const dupSheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Game OST,Capcom,Breath of Fire III OST,CPCA-1004,Look under ブ,"¥3,000",,',
      'TRUE,Game OST,Capcom,Breath of Fire III OST (Dup),CPCA-1004,Look under ブ,"¥3,500",High,Mandarake',
      'FALSE,J-Rock,Asian Kung-Fu Generation,Sol-fa,KSCL-737,Look under ア,¥500,Medium,Book Off'
    ].join('\n');

    const appOnline = await bootApp({
      fetchImpl: async (url) => {
        if (String(url) === 'https://docs.google.com/spreadsheets/d/dupCache99/export?format=csv') {
          return { ok: true, status: 200, async text() { return dupSheetCsv; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    await appOnline.inputText('catalogUrlInput', 'https://docs.google.com/spreadsheets/d/dupCache99/edit');
    await appOnline.clickElement('loadCatalogUrlBtn');
    assert.equal(appOnline.elements.get('progressBadge').textContent, '1 / 2');

    const cachedSnapshot = Object.fromEntries(appOnline.localStorage._store.entries());
    const appOffline = await bootApp({
      initialStorage: cachedSnapshot,
      fetchImpl: async (url) => {
        if (String(url).includes('export?format=csv')) {
          throw new Error('offline');
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });
    const offlineToast = appOffline.elements.get('toast').textContent;
    assert.ok(offlineToast.includes('Loaded cached Google Sheet (offline)'));
    assert.ok(offlineToast.includes('Merged 1 duplicate row (CPCA-1004)'));
    assert.equal(appOffline.elements.get('progressBadge').textContent, '1 / 2');

    // 3) Local .json upload with duplicate regCatNo
    const dupJsonCatalog = {
      schemaVersion: 1,
      meta: { title: 'Local Dup JSON' },
      items: [
        { id: 'j1', category: 'Rock', artist: 'AKFG', title: 'Sol-fa', regCatNo: 'KSCL-737', catalog: 'KSCL-737', kana: 'ア', filing: 'Look under ア', price: '¥500' },
        { id: 'j2', category: 'Rock', artist: 'AKFG', title: 'Sol-fa Dup', regCatNo: 'KSCL-737', catalog: 'KSCL-737', kana: 'ア', filing: 'Look under ア', price: '¥500' }
      ]
    };
    await appOffline.selectLocalFile('dup-local.json', JSON.stringify(dupJsonCatalog));
    const localJsonToast = appOffline.elements.get('toast').textContent;
    assert.ok(localJsonToast.includes('Loaded local file: dup-local.json'));
    assert.ok(localJsonToast.includes('Warning: 1 duplicate catalog entry (KSCL-737)'));

    // 4) Content-sniffed CSV upload with non-.csv extension
    await appOffline.selectLocalFile('sheet-export.txt', dupSheetCsv);
    assert.equal(appOffline.elements.get('progressBadge').textContent, '1 / 2');
    const sniffToast = appOffline.elements.get('toast').textContent;
    assert.ok(sniffToast.includes('Loaded local CSV: sheet-export.txt'));
    assert.ok(sniffToast.includes('Merged 1 duplicate row (CPCA-1004)'));
  });

  it('produces clean Crate Flip jacket search links and resolves iTunes covers from real-world Sheet rows', async () => {
    const sheetCsv = [
      'Got it?,Aisle / Category,Artist / Franchise,Title / Release Details,Catalog Number,Filing Location & Shelf Search Advice,Target Used Price,Priority,Recommended Shops',
      'FALSE,Anime,(K)NoW_NAME,"""KNOCK on the CORE / Ash-like Snow"" (Fairy gone S1 OP & ED)",THCS-60240,Look under ノ,¥700,Medium,Suruga-ya',
      'FALSE,Seiyuu,Rico Sasaki (佐々木李子),スタート! (Start!) (Artist Editions ONLY for Track 4 "フレンドパスワード" — Skip AKCY-58073),AKCY-58075 (Artist CD+Photobook) / AKCY-58074/B (Artist CD+DVD),Look under サ,¥1200,High,Animate',
      'FALSE,Digital-Only,Rokudenashi (ロクデナシ),"""ホウキボシ"" (Houkiboshi)",N/A (Digital Only),Digital only,,Low,iTunes JP'
    ].join('\n');

    class VerifiedMockImg {
      set src(_) {
        this.naturalWidth = 600;
        this.naturalHeight = 600;
        if (this.onload) this.onload();
      }
    }

    const seenItunesUrls = [];
    const app = await bootApp({
      imageImpl: VerifiedMockImg,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('export?format=csv')) {
          return { ok: true, status: 200, async text() { return sheetCsv; } };
        }
        if (u.includes('musicbrainz.org')) {
          return { ok: true, status: 200, async json() { return { releases: [] }; } };
        }
        if (u.includes('itunes.apple.com')) {
          seenItunesUrls.push(u);
          if (u.includes(encodeURIComponent('(K)NoW_NAME KNOCK on the CORE')) && u.includes('country=jp')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  results: [
                    {
                      trackName: 'KNOCK on the CORE',
                      collectionName: 'TVアニメ『Fairy gone』OP&ED「KNOCK on the CORE/Ash-like Snow」 - EP',
                      artistName: '(K)NoW_NAME',
                      artworkUrl100: 'https://img.example/know/100x100bb.jpg'
                    }
                  ]
                };
              }
            };
          }
          if (u.includes(encodeURIComponent('佐々木李子 スタート!'))) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  results: [
                    {
                      trackName: 'スタート!',
                      collectionName: 'スタート! - Single',
                      artistName: '佐々木 李子',
                      artworkUrl100: 'https://img.example/rico/100x100bb.jpg'
                    }
                  ]
                };
              }
            };
          }
          return { ok: true, status: 200, async json() { return { results: [] }; } };
        }
        return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
      }
    });

    await app.inputText('catalogUrlInput', 'https://docs.google.com/spreadsheets/d/realPatternSheet/edit');
    await app.clickElement('loadCatalogUrlBtn');
    await app.triggerIntersection('sheet-thcs-60240');
    await app.triggerIntersection('sheet-akcy-58075');

    assert.ok(app.elements.get('art-slot-sheet-thcs-60240').innerHTML.includes('https://img.example/know/600x600bb.jpg'));
    assert.ok(app.elements.get('art-slot-sheet-akcy-58075').innerHTML.includes('https://img.example/rico/600x600bb.jpg'));
    assert.ok(seenItunesUrls.some((u) => u.includes(encodeURIComponent('佐々木李子 スタート!'))));

    // Check clean Jacket Google Search links in Crate Flip lightbox for both physical and digital items
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '1' });
    const ricoHref = decodeURIComponent(app.elements.get('lbGoogleSearchLink').href);
    assert.ok(ricoHref.includes('AKCY-58075 Rico Sasaki スタート! 通常盤 CD'));
    assert.equal(ricoHref.includes('AKCY-58073'), false);

    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '2' });
    const digHref = decodeURIComponent(app.elements.get('lbGoogleSearchLink').href);
    assert.ok(digHref.includes('Rokudenashi ホウキボシ ジャケット'));
    assert.equal(digHref.includes('通常盤 CD'), false);
  });
});
