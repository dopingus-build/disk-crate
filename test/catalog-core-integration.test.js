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
  makeValidRemoteCatalog, makeRichTestCatalog, makeFakeSyncJwt, makeCacheStorageMock, makeLocalIdb
} = require('./helpers/app-harness.js');

describe('HTML entrypoint generalization & script wiring', () => {
  it('uses index.html as the main app without legacy osaka_cd_cover_album.html', () => {
    assert.equal(fs.existsSync(LEGACY_HTML_PATH), false, 'osaka_cd_cover_album.html should be removed');
    const html = readAppHtml();
    assert.ok(fs.existsSync(CSS_PATH), 'css/styles.css must exist');
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'css', 'tokens.css')), 'css/tokens.css must exist');
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'css', 'cards.css')), 'css/cards.css must exist');
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'css', 'modals.css')), 'css/modals.css must exist');
    assert.ok(html.includes('<title>Disk Crate'), 'index.html should use generic Disk Crate default title');
    assert.ok(
      html.includes('<link rel="stylesheet" href="./css/tokens.css" />'),
      'Expected <link rel="stylesheet" href="./css/tokens.css" /> in index.html'
    );
    assert.ok(
      html.includes('<link rel="stylesheet" href="./css/styles.css" />'),
      'Expected <link rel="stylesheet" href="./css/styles.css" /> in index.html'
    );
    assert.ok(
      html.includes('<link rel="stylesheet" href="./css/cards.css" />'),
      'Expected <link rel="stylesheet" href="./css/cards.css" /> in index.html'
    );
    assert.ok(
      html.includes('<link rel="stylesheet" href="./css/modals.css" />'),
      'Expected <link rel="stylesheet" href="./css/modals.css" /> in index.html'
    );
    assert.equal(html.includes('./data/catalog.js'), false, 'data/catalog.js must not be bundled');
    assert.ok(html.includes('id="catalogFileInput"'), 'Local JSON file input should exist');
    assert.ok(html.includes('id="loadCatalogFileBtn"'), 'Local JSON file button should exist');
    assert.ok(html.includes('id="copyShareLinkBtn"'), 'Copy Share Link button should exist');
    assert.ok(html.includes('id="catalogPresetsList"'), 'Dynamic presets container should exist');
    assert.ok(html.includes('id="githubAuthBtn"'), 'GitHub sign-in button should exist');
    assert.ok(html.includes('id="copyAgentLinkBtn"'), 'Agent Link button should exist');
    assert.ok(html.includes('id="githubSignOutBtn"'), 'GitHub sign-out button should exist');
    assert.ok(html.includes('id="syncStatusPill"'), 'Cloud sync status pill should exist');

    const expectedScripts = [
      '<script src="./js/theme-init.js"></script>',
      '<script src="./js/validate.js" defer></script>',
      '<script src="./js/storage.js" defer></script>',
      '<script src="./js/db.js" defer></script>',
      '<script src="./js/cover-resolver.js" defer></script>',
      '<script src="./js/track-resolver.js" defer></script>',
      '<script src="./js/config.js" defer></script>',
      '<script src="./js/sync.js" defer></script>',
      '<script src="./js/sheet-adapter.js" defer></script>',
      '<script src="./js/collection.js" defer></script>',
      '<script src="./js/app-render.js" defer></script>',
      '<script src="./js/app-sync.js" defer></script>',
      '<script src="./js/app-media.js" defer></script>',
      '<script src="./js/app-collection-modals.js" defer></script>',
      '<script src="./js/app-catalog-loader.js" defer></script>',
      '<script src="./js/app-lightbox.js" defer></script>',
      '<script src="./js/app.js" defer></script>'
    ];

    let lastIdx = -1;
    for (const tag of expectedScripts) {
      const idx = html.indexOf(tag);
      assert.notEqual(idx, -1, `Expected ${tag} in index.html`);
      assert.ok(idx > lastIdx, `Expected ${tag} to appear in dependency order`);
      lastIdx = idx;
    }
  });
});

describe('Browser and Node dual export for js/validate.js', () => {
  it('attaches window.validateCatalog and window.normalizeCatalogUrl in a browser global context', () => {
    const validatorSource = readValidatorSource();
    const sandbox = {};
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(validatorSource, sandbox);

    assert.equal(typeof sandbox.window.validateCatalog, 'function');
    assert.equal(typeof sandbox.window.normalizeCatalogUrl, 'function');
    assert.equal(sandbox.window.DiskCrate, sandbox.window.CDHunt);
    assert.equal(typeof sandbox.window.DiskCrate.validateCatalog, 'function');
    assert.equal(typeof sandbox.window.DiskCrate.normalizeCatalogUrl, 'function');
    assert.equal(typeof sandbox.window.CDHunt.validateCatalog, 'function');
    assert.equal(typeof sandbox.window.CDHunt.normalizeCatalogUrl, 'function');
    const result = sandbox.window.validateCatalog(makeValidRemoteCatalog());
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { valid: true, errors: [] });
  });

  it('attaches all runtime modules to window.DiskCrate with strict window.CDHunt alias parity', async () => {
    const app = await bootApp();
    assert.equal(app.window.DiskCrate, app.window.CDHunt);
    for (const key of [
      'validateCatalog',
      'normalizeCatalogUrl',
      'extractGoogleSheetId',
      'storage',
      'db',
      'coverResolver',
      'trackResolver',
      'config',
      'sync',
      'sheetAdapter',
      'collection',
      'appRender',
      'appSync',
      'appMedia',
      'appCollectionModals'
    ]) {
      assert.ok(app.window.DiskCrate[key], `Expected window.DiskCrate.${key} to be defined`);
      assert.equal(app.window.CDHunt[key], app.window.DiskCrate[key]);
    }
  });
});

describe('Catalog Loader screen, dynamic presets, local file picker, and share link', () => {
  it('shows Catalog Loader on first load and populates dynamic presets from cd-metadata/index.json', async () => {
    const { indexJson } = getPresetTestFixtures();
    const fetchedUrls = [];

    const app = await bootApp({
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return indexJson;
          }
        };
      }
    });

    assert.notEqual(app.elements.get('errorBanner').style.display, 'block');
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), false);
    assert.equal(app.elements.get('copyShareLinkBtn').classList.contains('hidden'), true);
    assert.equal(app.elements.get('albumGrid').classList.contains('hidden'), true);
    assert.ok(fetchedUrls.includes('https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/index.json'));

    const presetsHtml = app.elements.get('catalogPresetsList').innerHTML;
    assert.ok(presetsHtml.includes('data-action="load-preset"'));
    assert.ok(presetsHtml.includes('2026 Japan (Osaka) CD Hunt'));
    assert.ok(presetsHtml.includes('https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json'));
  });

  it('loads preset JSON when clicking a dynamic preset button and persists the URL', async () => {
    const { indexJson, catalogJson, expectedTitle, expectedPhysical, expectedDigital } = getPresetTestFixtures();
    const fetchedUrls = [];

    const app = await bootApp({
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return indexJson; } };
        }
        return { ok: true, status: 200, async json() { return catalogJson; } };
      }
    });

    app.triggerDocumentClick('load-preset', {
      'data-preset-url': 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json'
    });
    await app.flush();

    assert.ok(fetchedUrls.includes('https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json'));
    assert.equal(
      app.localStorage.getItem('cd_hunt_catalog_url_v1'),
      'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json'
    );
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);
    assert.equal(app.elements.get('brandTitle').textContent, expectedTitle);
    assert.equal(app.elements.get('progressBadge').textContent, '0 / ' + expectedPhysical);

    const physicalCards = app.elements.get('albumGrid').innerHTML.match(/<article class="cd-card/g) || [];
    const digitalCards = app.elements.get('digitalGrid').innerHTML.match(/<article class="cd-card/g) || [];
    assert.equal(physicalCards.length, Math.min(30, expectedPhysical));
    assert.equal(digitalCards.length, expectedDigital);
    if (expectedPhysical > 30) {
      assert.equal(app.elements.get('pagerTopRange').textContent, '1–30 of ' + expectedPhysical);
      assert.equal(app.elements.get('pagerBottomBar').classList.contains('hidden'), false);
    }
  });

  it('converts pasted GitHub blob URL, syncs ?catalog=, and copies share link via #copyShareLinkBtn', async () => {
    const remoteCatalog = makeValidRemoteCatalog();
    const fetchedUrls = [];

    const app = await bootApp({
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        if (String(url).endsWith('/index.json')) {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        return { ok: true, status: 200, async json() { return remoteCatalog; } };
      }
    });

    app.elements.get('catalogUrlInput').value = 'https://github.com/example/my-cds/blob/main/tokyo.json';
    await app.clickElement('loadCatalogUrlBtn');

    const expectedRaw = 'https://raw.githubusercontent.com/example/my-cds/main/tokyo.json';
    assert.ok(fetchedUrls.includes(expectedRaw));
    assert.equal(app.localStorage.getItem('cd_hunt_catalog_url_v1'), expectedRaw);
    assert.ok(app.historyUpdates.some((u) => u.includes(encodeURIComponent(expectedRaw))));
    assert.equal(app.elements.get('brandTitle').textContent, 'Tokyo Vinyl & CD Hunt');

    await app.clickElement('openCatalogLoaderBtn');
    assert.equal(app.elements.get('copyShareLinkBtn').classList.contains('hidden'), false);
    await app.clickElement('copyShareLinkBtn');
    assert.equal(
      app.copiedTexts[0],
      'https://dopingus-build.github.io/disk-crate/?catalog=' + encodeURIComponent(expectedRaw)
    );
  });

  it('loads a local JSON file via #catalogFileInput, hides Copy Share Link, and derives unique storage keys', async () => {
    const localCatalog = makeValidRemoteCatalog();
    const app = await bootApp();

    await app.selectLocalFile('my-local.json', localCatalog);

    assert.notEqual(app.elements.get('errorBanner').style.display, 'block');
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);
    assert.equal(app.localStorage.getItem('cd_hunt_catalog_url_v1'), null);
    assert.equal(app.elements.get('brandTitle').textContent, 'Tokyo Vinyl & CD Hunt');
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 1');

    app.triggerDocumentClick('toggle-acq', { 'data-id': 'tok-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 1');

    const expectedPrefix = deriveStoragePrefix({
      fileName: 'my-local.json',
      meta: localCatalog.meta,
      items: localCatalog.items
    });
    assert.deepEqual(
      JSON.parse(app.localStorage.getItem(expectedPrefix + '_checklist_v2')),
      { 'tok-01': true }
    );

    await app.clickElement('openCatalogLoaderBtn');
    assert.equal(app.elements.get('copyShareLinkBtn').classList.contains('hidden'), true);
    assert.ok(app.elements.get('activeCatalogInfo').textContent.includes('my-local.json'));
  });

  it('automatically reloads catalog from saved localStorage URL on subsequent visit', async () => {
    const remoteCatalog = makeValidRemoteCatalog();
    const savedRaw = 'https://raw.githubusercontent.com/example/my-cds/main/tokyo.json';
    let fetchedUrl = null;

    const app = await bootApp({
      savedCatalogUrl: savedRaw,
      fetchImpl: async (url) => {
        fetchedUrl = url;
        return {
          ok: true,
          status: 200,
          async json() {
            return remoteCatalog;
          }
        };
      }
    });

    assert.equal(fetchedUrl, savedRaw);
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);
    assert.equal(app.elements.get('brandTitle').textContent, 'Tokyo Vinyl & CD Hunt');
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 1');
  });

  it('loads index.json from a bare GitHub repository URL and resolves its presets cleanly', async () => {
    const aliceCatalog = makeValidRemoteCatalog();
    aliceCatalog.meta.title = 'Alice Osaka Hunt';
    const aliceIndex = {
      schemaVersion: 1,
      catalogs: [
        {
          id: 'alice-list',
          title: 'Alice Wishlist',
          subtitle: '1 physical CD',
          file: 'alice-list.json'
        }
      ]
    };
    const fetchedUrls = [];

    const app = await bootApp({
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        if (url === 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/index.json') {
          return { ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } };
        }
        if (url === 'https://raw.githubusercontent.com/alice/my-cd-metadata/main/index.json') {
          return { ok: true, status: 200, async json() { return aliceIndex; } };
        }
        if (url === 'https://raw.githubusercontent.com/alice/my-cd-metadata/main/alice-list.json') {
          return { ok: true, status: 200, async json() { return aliceCatalog; } };
        }
        throw new Error('Unexpected fetch URL: ' + url);
      }
    });

    app.elements.get('catalogUrlInput').value = 'https://github.com/alice/my-cd-metadata';
    await app.clickElement('loadCatalogUrlBtn');

    const expectedIndexUrl = 'https://raw.githubusercontent.com/alice/my-cd-metadata/main/index.json';
    const expectedCatalogUrl = 'https://raw.githubusercontent.com/alice/my-cd-metadata/main/alice-list.json';
    assert.ok(fetchedUrls.includes(expectedIndexUrl));
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), false);
    assert.equal(app.elements.get('activeCatalogInfo').textContent, 'Loaded repository index: ' + expectedIndexUrl);

    const presetsHtml = app.elements.get('catalogPresetsList').innerHTML;
    assert.ok(presetsHtml.includes('Alice Wishlist'));
    assert.ok(presetsHtml.includes(expectedCatalogUrl));

    app.triggerDocumentClick('load-preset', {
      'data-preset-url': expectedCatalogUrl
    });
    await app.flush();

    assert.ok(fetchedUrls.includes(expectedCatalogUrl));
    assert.equal(app.localStorage.getItem('cd_hunt_catalog_url_v1'), expectedCatalogUrl);
    assert.ok(app.historyUpdates.some((u) => u.includes(encodeURIComponent(expectedCatalogUrl))));
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);
    assert.equal(app.elements.get('brandTitle').textContent, 'Alice Osaka Hunt');
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 1');
  });
});

describe('Invalid catalog rejection on startup', () => {
  it('displays errorBanner for missing or unsupported schemaVersion', async () => {
    const missingVer = makeValidRemoteCatalog();
    delete missingVer.schemaVersion;
    const appMissing = await bootApp({ catalogObject: missingVer });
    assert.equal(appMissing.elements.get('errorBanner').style.display, 'block');
    assert.ok(appMissing.elements.get('errorBanner').textContent.includes('schemaVersion'));

    const badVer = makeValidRemoteCatalog();
    badVer.schemaVersion = 2;
    const appBadVer = await bootApp({ catalogObject: badVer });
    assert.equal(appBadVer.elements.get('errorBanner').style.display, 'block');
    assert.ok(appBadVer.elements.get('errorBanner').textContent.includes('schemaVersion'));
  });

  it('displays errorBanner when deprecated meta.storagePrefix is present', async () => {
    const bad = makeValidRemoteCatalog();
    bad.meta.storagePrefix = 'legacy_prefix';

    const app = await bootApp({ catalogObject: bad });
    assert.equal(app.elements.get('errorBanner').style.display, 'block');
    assert.ok(app.elements.get('errorBanner').textContent.includes('storagePrefix'));
    assert.equal(app.elements.get('albumGrid').innerHTML, '');
  });

  it('displays errorBanner and leaves albumGrid empty for duplicate item IDs', async () => {
    const base = makeValidRemoteCatalog();
    base.items.push(Object.assign({}, base.items[0], { title: 'Duplicate ID Item' }));

    const app = await bootApp({ catalogObject: base });
    assert.equal(app.elements.get('errorBanner').style.display, 'block');
    assert.ok(app.elements.get('errorBanner').textContent.toLowerCase().includes('duplicate'));
    assert.equal(app.elements.get('albumGrid').innerHTML, '');
  });

  it('displays errorBanner when required fields or requiredGroups are missing', async () => {
    const noArtist = makeValidRemoteCatalog();
    delete noArtist.items[0].artist;
    const app1 = await bootApp({ catalogObject: noArtist });
    assert.equal(app1.elements.get('errorBanner').style.display, 'block');
    assert.ok(app1.elements.get('errorBanner').textContent.includes('artist'));

    const noGroups = makeValidRemoteCatalog();
    delete noGroups.items[0].requiredGroups;
    const app2 = await bootApp({ catalogObject: noGroups });
    assert.equal(app2.elements.get('errorBanner').style.display, 'block');
    assert.ok(app2.elements.get('errorBanner').textContent.includes('requiredGroups'));
  });
});

describe('Remote ?catalog=<url> JSON loading and derived storage persistence', () => {
  it('loads valid remote JSON, updates branding, auto-derives categories, and persists checklist under derived key', async () => {
    const remoteCatalog = makeValidRemoteCatalog();
    const remoteUrl = 'https://example.com/custom.json';
    let requestedUrl = null;

    const app = await bootApp({
      search: '?catalog=' + encodeURIComponent(remoteUrl),
      fetchImpl: async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          status: 200,
          async json() {
            return remoteCatalog;
          }
        };
      }
    });

    assert.equal(requestedUrl, remoteUrl);
    assert.notEqual(app.elements.get('errorBanner').style.display, 'block');
    assert.equal(app.elements.get('brandTitle').textContent, 'Tokyo Vinyl & CD Hunt');
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 1');
    assert.ok(app.elements.get('digitalNoteBanner').classList.contains('hidden'));
    assert.ok(app.elements.get('digitalOnlySection').classList.contains('hidden'));

    const pillsHtml = app.elements.get('categoryPills').innerHTML;
    assert.ok(pillsHtml.includes('All Releases'));
    assert.ok(pillsHtml.includes('J-Rock'));

    app.triggerDocumentClick('toggle-acq', { 'data-id': 'tok-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 1');

    const expectedPrefix = deriveStoragePrefix({
      sourceUrl: remoteUrl,
      meta: remoteCatalog.meta,
      items: remoteCatalog.items
    });
    assert.deepEqual(
      JSON.parse(app.localStorage.getItem(expectedPrefix + '_checklist_v2')),
      { 'tok-01': true }
    );
  });

  it('rejects invalid remote JSON with a prohibited hotlinked domain and displays errorBanner', async () => {
    const invalidRemote = makeValidRemoteCatalog();
    invalidRemote.items[0].filing = 'https://vgmdb.net/album/123';

    const app = await bootApp({
      search: '?catalog=https://example.com/bad.json',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return invalidRemote;
        }
      })
    });

    const errorBanner = app.elements.get('errorBanner');
    assert.equal(errorBanner.style.display, 'block');
    assert.ok(errorBanner.textContent.includes('vgmdb.net'));
    assert.equal(app.elements.get('albumGrid').innerHTML, '');
  });
});

describe('Responsive CSS grid containment regression', () => {
  it('constrains .modal-stage tracks with minmax(0, 1fr) and .lb-details with min-width: 0', () => {
    const css = fs.readFileSync(path.join(ROOT_DIR, 'css', 'modals.css'), 'utf8');
    const stageMatch = css.match(/\.modal-stage\s*\{[^}]*\}/);
    const detailsMatch = css.match(/\.lb-details\s*\{[^}]*\}/);

    assert.ok(stageMatch, '.modal-stage rule must exist in css/modals.css');
    assert.ok(detailsMatch, '.lb-details rule must exist in css/modals.css');
    assert.ok(
      stageMatch[0].includes('minmax(0, 1fr)'),
      '.modal-stage must use minmax(0, 1fr) so variant strips do not widen the grid track'
    );
    assert.ok(
      detailsMatch[0].includes('min-width: 0'),
      '.lb-details must set min-width: 0 to allow horizontal flex strips to scroll within viewport'
    );
  });

  it('defines GPU-accelerated carousel transition animations with reduced-motion support in css/modals.css', () => {
    const css = fs.readFileSync(path.join(ROOT_DIR, 'css', 'modals.css'), 'utf8');
    assert.ok(css.includes('@keyframes carouselSlideNext'));
    assert.ok(css.includes('@keyframes carouselSlidePrev'));
    assert.ok(css.includes('@keyframes carouselEditionFlip'));
    assert.ok(css.includes('.carousel-anim-next'));
    assert.ok(css.includes('.carousel-anim-prev'));
    assert.ok(css.includes('.carousel-anim-flip'));
    assert.ok(css.includes('prefers-reduced-motion: reduce'));
  });
});

describe('Search, category filtering, hunting-only toggle, and empty state recovery', () => {
  it('filters across English, Japanese, catalog #, and filing, then recovers via clear and reset buttons', async () => {
    const app = await bootApp({ catalogObject: makeRichTestCatalog() });

    assert.equal(app.document.title, 'Rich Test Doc');
    assert.equal(app.elements.get('searchInput').getAttribute('placeholder'), 'Filter rich catalog...');
    assert.equal(app.elements.get('digitalSectionTitle').textContent, 'Custom Digital Section');
    assert.equal(app.elements.get('digitalSectionSub').textContent, 'Custom digital subtitle.');

    // Filter by category pill with no digital items
    app.triggerDocumentClick('set-cat', { 'data-cat': 'Games & OSTs' });
    assert.equal(app.elements.get('visibleCountText').textContent, 'Showing 1 of 2 physical covers');
    assert.equal(app.elements.get('digitalOnlySection').classList.contains('hidden'), true);
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('CPCA-1004'));

    // Back to All, search Japanese artist name
    app.triggerDocumentClick('set-cat', { 'data-cat': 'All' });
    await app.inputText('searchInput', '青木佳乃');
    assert.equal(app.elements.get('clearSearchBtn').classList.contains('visible'), true);
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('cd-02'), true);
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('cd-01'), false);

    // Search non-existent text -> emptyState -> resetFiltersBtn
    await app.inputText('searchInput', 'nonexistent-release-xyz');
    assert.equal(app.elements.get('albumGrid').classList.contains('hidden'), true);
    assert.equal(app.elements.get('emptyState').classList.contains('hidden'), false);
    await app.clickElement('resetFiltersBtn');
    assert.equal(app.elements.get('emptyState').classList.contains('hidden'), true);
    assert.equal(app.elements.get('clearSearchBtn').classList.contains('visible'), false);
    assert.equal(app.elements.get('visibleCountText').textContent, 'Showing 2 physical + 1 digital-only');

    // Clear search button resets query directly
    await app.inputText('searchInput', 'SRCL-12539');
    assert.equal(app.elements.get('visibleCountText').textContent, 'Showing 1 of 2 physical covers');
    await app.clickElement('clearSearchBtn');
    assert.equal(app.elements.get('searchInput').value, '');
    assert.equal(app.elements.get('clearSearchBtn').classList.contains('visible'), false);
    assert.equal(app.elements.get('visibleCountText').textContent, 'Showing 2 physical + 1 digital-only');

    // Acquire cd-01 & filter with Hunting Only
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'cd-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 2');
    await app.clickElement('huntingOnlyBtn');
    assert.equal(app.elements.get('huntingOnlyBtn').classList.contains('btn-active-filter'), true);
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('cd-01'), false);
    assert.equal(app.elements.get('albumGrid').innerHTML.includes('cd-02'), true);

    // Toggle Hunting Only off & un-acquire cd-01
    await app.clickElement('huntingOnlyBtn');
    assert.equal(app.elements.get('huntingOnlyBtn').classList.contains('btn-active-filter'), false);
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'cd-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 2');
  });
});

describe('View mode toggle, 1-Col details, digital banner lifecycle, and catalog copy', () => {
  it('toggles Grid vs 1-Col view, restores saved single mode, manages digital banner, and copies catalog #', async () => {
    const catalog = makeRichTestCatalog();
    const prefix = deriveStoragePrefix({ meta: catalog.meta, items: catalog.items });

    const app = await bootApp({
      catalogObject: catalog,
      initialStorage: {
        [prefix + '_view_mode_v1']: 'single',
        [prefix + '_note_dismissed_v1']: '1'
      }
    });

    // Restores single view mode & dismissed note banner
    assert.equal(app.elements.get('viewModeLabel').textContent, 'Grid View');
    assert.equal(app.elements.get('albumGrid').className, 'cd-single-col');
    assert.equal(app.elements.get('digitalNoteBanner').classList.contains('hidden'), true);
    assert.equal(app.elements.get('compactCountBar').classList.contains('hidden'), false);
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('どこで探す:'));
    assert.ok(app.elements.get('digitalGrid').innerHTML.includes('Note:'));

    // Toggle digital item does NOT change physical counter, updates digital button text
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'dig-01' });
    assert.equal(app.elements.get('progressBadge').textContent, '0 / 2');
    assert.ok(app.elements.get('digitalGrid').innerHTML.includes('Saved / Streamed'));

    // Restore note banner, then dismiss it again
    await app.clickElement('restoreNoteBtn');
    assert.equal(app.elements.get('digitalNoteBanner').classList.contains('hidden'), false);
    assert.equal(app.elements.get('compactCountBar').classList.contains('hidden'), true);
    assert.equal(app.localStorage.getItem(prefix + '_note_dismissed_v1'), null);

    await app.clickElement('dismissNoteBtn');
    assert.equal(app.elements.get('digitalNoteBanner').classList.contains('hidden'), true);
    assert.equal(app.localStorage.getItem(prefix + '_note_dismissed_v1'), '1');

    // Toggle view mode back to Grid
    await app.clickElement('viewModeBtn');
    assert.equal(app.elements.get('viewModeLabel').textContent, '1-Col View');
    assert.equal(app.elements.get('albumGrid').className, 'cd-grid');
    assert.equal(app.localStorage.getItem(prefix + '_view_mode_v1'), 'grid');

    // Copy catalog number via data-action="copy-cat"
    app.triggerDocumentClick('copy-cat', { 'data-catno': 'CPCA-1004' });
    await app.flush();
    assert.ok(app.copiedTexts.includes('CPCA-1004'));
  });
});

describe('Two-stage cover resolution, variant selection/cycling, fallback, and broken image recovery', () => {
  it('resolves covers via IntersectionObserver, prioritizes Regular Edition, switches/refetches variants, and drops broken images', async () => {
    const catalog = makeRichTestCatalog({ includeDigital: false });
    const prefix = deriveStoragePrefix({ meta: catalog.meta, items: catalog.items });

    class PassingImage {
      set src(_) {
        this.naturalWidth = 500;
        this.naturalHeight = 500;
        if (this.onload) this.onload();
      }
    }

    const app = await bootApp({
      catalogObject: catalog,
      imageImpl: PassingImage,
      fetchImpl: async (url) => {
        if (url.includes('catno:SRCL-12539')) {
          return { ok: true, async json() { return { releases: [{ id: 'mb-reg' }] }; } };
        }
        if (url.includes('catno:SRCL-12540')) {
          return { ok: true, async json() { return { releases: [{ id: 'mb-ani' }] }; } };
        }
        if (url.includes('itunes.apple.com') && url.includes('slash') && url.includes('country=jp')) {
          return {
            ok: true,
            async json() {
              return {
                results: [
                  { trackName: 'slash', collectionName: 'slash (通常盤)', artistName: 'yama', artworkUrl100: 'https://img.ex/reg/100x100bb.jpg' }
                ]
              };
            }
          };
        }
        return { ok: true, async json() { return { results: [], releases: [] }; } };
      }
    });

    // Trigger IntersectionObserver for cd-01
    await app.triggerIntersection('cd-01');
    const cacheAfterLookup = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cacheAfterLookup['cd-01'].variants.length, 3);
    assert.equal(cacheAfterLookup['cd-01'].variants[0].isRegular, true);
    assert.equal(cacheAfterLookup['cd-01'].variants[0].url, 'https://coverartarchive.org/release/mb-reg/front-500');
    assert.ok(app.elements.get('art-slot-cd-01').innerHTML.includes('1/3'));

    // Cycle variant with cycle-one and step-var and check carousel animation classes
    app.triggerDocumentClick('cycle-one', { 'data-id': 'cd-01' });
    await app.flush();
    assert.ok(app.elements.get('art-slot-cd-01').innerHTML.includes('2/3'));
    assert.equal(app.elements.get('art-slot-cd-01').classList.contains('carousel-anim-next'), true);

    app.triggerDocumentClick('step-var', { 'data-id': 'cd-01', 'data-delta': '-1' });
    assert.ok(app.elements.get('art-slot-cd-01').innerHTML.includes('1/3'));
    assert.equal(app.elements.get('art-slot-cd-01').classList.contains('carousel-anim-prev'), true);

    // Select specific variant index (2 > 0 -> carousel-anim-next)
    app.triggerDocumentClick('select-var', { 'data-id': 'cd-01', 'data-idx': '2' });
    assert.ok(app.elements.get('art-slot-cd-01').innerHTML.includes('3/3'));
    assert.equal(app.elements.get('art-slot-cd-01').classList.contains('carousel-anim-next'), true);

    // Simulate broken cover image onerror -> splices active variant out and saves updated cache
    app.triggerImageError('cd-01');
    const cacheAfterBroken = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cacheAfterBroken['cd-01'].variants.length, 2);

    // Fetch cd-02 (returns empty results from mock API) -> falls back to SVG toast
    app.triggerDocumentClick('cycle-one', { 'data-id': 'cd-02' });
    await app.flush();
    assert.equal(app.elements.get('toast').textContent, 'Using bespoke Jewel Case SVG');

    // Force refetch cd-01 via refetch-one -> restores all 3 variants and shows toast
    app.triggerDocumentClick('refetch-one', { 'data-id': 'cd-01' });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Loaded 3 cover(s)'));
    assert.ok(app.elements.get('art-slot-cd-01').innerHTML.includes('1/3'));

    // Refresh All while lightbox closed clears cover cache cleanly
    await app.clickElement('refreshAllBtn');
    assert.equal(app.localStorage.getItem(prefix + '_cover_cache_v6'), null);
    assert.equal(app.elements.get('toast').textContent, 'Cache cleared — resolving 通常盤 Regular covers first');

    // Refresh All while lightbox is open clears cache and immediately re-fetches active item
    await app.clickElement('openCrateFlipBtn');
    await app.clickElement('refreshAllBtn');
    assert.equal(app.elements.get('toast').textContent, 'Cache cleared — resolving 通常盤 Regular covers first');
    const refreshedCache = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.ok(refreshedCache && refreshedCache['cd-01']);
    assert.equal(refreshedCache['cd-02'], undefined);
  });

  it('enqueues cover lookups immediately when IntersectionObserver is unavailable', async () => {
    const catalog = makeRichTestCatalog({ includeDigital: false });
    class PassingImage {
      set src(_) {
        this.naturalWidth = 500;
        this.naturalHeight = 500;
        if (this.onload) this.onload();
      }
    }
    const app = await bootApp({
      catalogObject: catalog,
      disableIntersectionObserver: true,
      imageImpl: PassingImage,
      fetchImpl: async () => ({ ok: true, async json() { return { releases: [], results: [] }; } })
    });
    assert.equal(app.observedTargets.length, 0);
    assert.ok(app.elements.get('albumGrid').innerHTML.includes('cd-01'));
  });
});

describe('Crate Flip Lightbox modal, navigation, and custom cover variant management', () => {
  it('opens, steps via buttons/keyboard/touch, manages custom variants, toggles acquired, and closes on Escape or empty filter', async () => {
    const catalog = makeRichTestCatalog();
    const prefix = deriveStoragePrefix({ meta: catalog.meta, items: catalog.items });

    const app = await bootApp({
      catalogObject: catalog,
      fetchImpl: async () => ({ ok: true, async json() { return { releases: [], results: [] }; } })
    });

    // Open via #openCrateFlipBtn (applies flip entrance)
    await app.clickElement('openCrateFlipBtn');
    const modal = app.elements.get('lightboxModal');
    const lbArtBox = app.elements.get('lbArtBox');
    assert.equal(modal.classList.contains('open'), true);
    assert.equal(lbArtBox.classList.contains('carousel-anim-flip'), true);
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    assert.equal(app.elements.get('lbArtist').textContent, 'yama');

    // Step via buttons (directional carousel classes)
    await app.clickElement('lbNextBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '2 / 3');
    assert.equal(app.elements.get('lbArtist').textContent, 'Yoshino Aoki');
    assert.equal(lbArtBox.classList.contains('carousel-anim-next'), true);
    await app.clickElement('lbPrevBtn');
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    assert.equal(lbArtBox.classList.contains('carousel-anim-prev'), true);

    // Step via keyboard (ignores when INPUT focused)
    await app.triggerKeydown('ArrowRight', 'INPUT');
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    await app.triggerKeydown('ArrowRight');
    assert.equal(app.elements.get('lbCounter').textContent, '2 / 3');
    assert.equal(lbArtBox.classList.contains('carousel-anim-next'), true);
    await app.triggerKeydown('ArrowLeft');
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    assert.equal(lbArtBox.classList.contains('carousel-anim-prev'), true);

    // Swipe navigation restricted to #lbCoverFrame (dx < -45 -> next, dx > 45 -> prev; ignores #lbStage & vertical gestures)
    await app.swipeLightbox(-80, { targetId: 'lbStage' });
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    await app.swipeLightbox(-50, { dy: 120 });
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    await app.swipeLightbox(-80);
    assert.equal(app.elements.get('lbCounter').textContent, '2 / 3');
    assert.equal(lbArtBox.classList.contains('carousel-anim-next'), true);
    await app.swipeLightbox(80);
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    assert.equal(lbArtBox.classList.contains('carousel-anim-prev'), true);

    // Rapid consecutive synchronous clicks never block or drop steps
    const nextBtn = app.elements.get('lbNextBtn');
    nextBtn.click();
    assert.equal(app.elements.get('lbCounter').textContent, '2 / 3');
    nextBtn.click();
    assert.equal(app.elements.get('lbCounter').textContent, '3 / 3');
    assert.equal(app.elements.get('lbArtist').textContent, 'Hanatan');
    app.elements.get('lbPrevBtn').click();
    assert.equal(app.elements.get('lbCounter').textContent, '2 / 3');
    app.elements.get('lbPrevBtn').click();
    assert.equal(app.elements.get('lbCounter').textContent, '1 / 3');
    await app.flush();

    // Copy catalog in lightbox & toggle acquired
    await app.clickElement('lbCatalogBtn');
    assert.ok(app.copiedTexts.includes('SRCL-12539'));
    await app.clickElement('lbAcquireBtn');
    assert.equal(app.elements.get('lbAcquireBtn').textContent, '✓ In Crate (Acquired)');

    // Custom cover variant drawer: toggle, save Custom 通常盤 variant, preserve across refetch, then delete
    await app.clickElement('lbToggleCustomBtn');
    assert.equal(app.elements.get('customCoverDrawer').classList.contains('open'), true);
    app.elements.get('customCoverInput').value = 'https://custom.example/cover.jpg';
    app.elements.get('customCoverLabel').value = '通常盤 Custom';
    await app.clickElement('saveCustomCoverBtn');

    let cache = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cache['cd-01'].variants.length, 1);
    assert.equal(cache['cd-01'].variants[0].isRegular, true);
    assert.equal(app.elements.get('lbVariantsPanel').classList.contains('hidden'), false);
    assert.ok(app.elements.get('lbVariantsList').innerHTML.includes('通常盤 Custom'));

    // Refresh inside lightbox preserves custom variant even if APIs return empty
    await app.clickElement('lbRefreshCoverBtn');
    cache = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cache['cd-01'].variants.length, 1);

    // Delete variant via del-var
    app.triggerDocumentClick('del-var', { 'data-id': 'cd-01', 'data-idx': '0' });
    cache = JSON.parse(app.localStorage.getItem(prefix + '_cover_cache_v6'));
    assert.equal(cache['cd-01'].variants.length, 0);
    assert.equal(app.elements.get('lbVariantsPanel').classList.contains('hidden'), true);

    // Navigate via filmstrip (open-lb while modal already open) and verify directional animation & digital button label
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '2' });
    assert.equal(lbArtBox.classList.contains('carousel-anim-next'), true);
    assert.equal(app.elements.get('lbAcquireBtn').textContent, '+ Mark Saved (Digital)');

    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '0' });
    assert.equal(lbArtBox.classList.contains('carousel-anim-prev'), true);

    // Escape closes lightbox
    await app.triggerKeydown('Escape');
    assert.equal(modal.classList.contains('open'), false);

    // Filter to 1 remaining unacquired item with Hunting Only, open lightbox, acquire it -> lightbox auto-closes
    app.triggerDocumentClick('set-cat', { 'data-cat': 'Games & OSTs' });
    await app.clickElement('huntingOnlyBtn');
    await app.clickElement('openCrateFlipBtn');
    assert.equal(modal.classList.contains('open'), true);
    await app.clickElement('lbAcquireBtn');
    assert.equal(modal.classList.contains('open'), false);
  });
});

describe('Backup & Restore modal, clipboard fallback, and legacy storage formats', () => {
  it('exports/imports backup JSON, handles invalid JSON, purges v1-v5 cover caches, and syncs legacy array checklists', async () => {
    const catalog = makeRichTestCatalog({ includeDigital: false });
    const prefix = deriveStoragePrefix({ meta: catalog.meta, items: catalog.items });

    const app = await bootApp({
      catalogObject: catalog,
      clipboardMode: 'reject',
      initialStorage: {
        [prefix + '_checklist_v2']: JSON.stringify([
          { id: 'cd-01', checked: false },
          { id: 'cd-02', checked: true }
        ]),
        [prefix + '_cover_cache_v1']: '{}',
        [prefix + '_cover_cache_v5']: '{}'
      }
    });

    // Legacy v1-v5 keys purged on load; legacy array checklist read
    assert.equal(app.localStorage.getItem(prefix + '_cover_cache_v1'), null);
    assert.equal(app.localStorage.getItem(prefix + '_cover_cache_v5'), null);
    assert.equal(app.elements.get('progressBadge').textContent, '1 / 2');

    // Open backup modal -> copy falls back to execCommand on clipboard rejection
    await app.clickElement('backupBtn');
    assert.equal(app.elements.get('backupModal').classList.contains('open'), true);
    await app.clickElement('copyBackupBtn');
    assert.equal(app.copiedTexts.length, 1);
    assert.ok(app.elements.get('toast').textContent.startsWith('Copied:'));

    // Import valid JSON updating checklist, covers, and viewMode
    app.elements.get('backupTextarea').value = JSON.stringify({
      checklist: { 'cd-01': true, 'cd-02': true },
      covers: { 'cd-01': { variants: [{ url: 'https://ex.com/a.jpg', label: 'Reg', source: 'custom', isRegular: true }], selectedIndex: 0 } },
      viewMode: 'single'
    });
    await app.clickElement('importBackupBtn');
    assert.equal(app.elements.get('backupModal').classList.contains('open'), false);
    assert.equal(app.elements.get('progressBadge').textContent, '2 / 2');
    assert.equal(app.elements.get('viewModeLabel').textContent, 'Grid View');

    // Syncing an existing array checklist preserves array format on toggle
    const arrayKey = prefix + '_checklist_v2';
    app.localStorage.setItem(arrayKey, JSON.stringify([{ id: 'cd-01', checked: true }, { id: 'cd-02', checked: true }]));
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'cd-02' });
    const savedArray = JSON.parse(app.localStorage.getItem(arrayKey));
    assert.equal(Array.isArray(savedArray), true);
    assert.deepEqual(savedArray, [{ id: 'cd-01', checked: true }, { id: 'cd-02', checked: false }]);

    // Invalid JSON in backup textarea -> toast error, modal stays open
    await app.clickElement('backupBtn');
    app.elements.get('backupTextarea').value = '{invalid json';
    await app.clickElement('importBackupBtn');
    assert.equal(app.elements.get('toast').textContent, 'Invalid JSON format');
    await app.clickElement('closeBackupBtn');
    assert.equal(app.elements.get('backupModal').classList.contains('open'), false);
  });

  it('handles unavailable clipboard and throwing execCommand safely', async () => {
    const app = await bootApp({
      catalogObject: makeRichTestCatalog({ includeDigital: false }),
      clipboardMode: 'unavailable',
      execCommandThrow: true
    });
    app.triggerDocumentClick('copy-cat', { 'data-catno': 'SRCL-12539' });
    await app.flush();
    assert.equal(app.elements.get('toast').textContent, 'Copy failed');
  });
});

describe('Catalog Loader UI interactions and error edge cases', () => {
  it('supports Enter submit, Cancel button, explicit preset URLs, FileReader fallback, and loader errors', async () => {
    const remoteCatalog = makeValidRemoteCatalog();
    const indexWithExplicitUrl = {
      schemaVersion: 1,
      catalogs: [
        {
          id: 'explicit',
          title: 'Explicit Blob Preset',
          url: 'https://github.com/ex/repo/blob/main/explicit.json'
        }
      ]
    };

    const app = await bootApp({
      fetchImpl: async (url) => {
        if (url === 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/index.json') {
          return { ok: true, status: 200, async json() { return indexWithExplicitUrl; } };
        }
        if (url === 'https://raw.githubusercontent.com/ex/repo/main/explicit.json') {
          return { ok: true, status: 200, async json() { return remoteCatalog; } };
        }
        return { ok: false, status: 404 };
      }
    });

    // Clicking Close before loading anything is a no-op
    await app.clickElement('closeCatalogLoaderBtn');
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), false);

    // Preset normalized from entry.url appears in #catalogPresetsList
    assert.ok(app.elements.get('catalogPresetsList').innerHTML.includes('https://raw.githubusercontent.com/ex/repo/main/explicit.json'));

    // Empty URL submit shows errorBanner
    app.elements.get('catalogUrlInput').value = '   ';
    await app.pressKey('catalogUrlInput', 'Enter');
    assert.equal(app.elements.get('errorBanner').style.display, 'block');
    assert.ok(app.elements.get('errorBanner').textContent.includes('valid metadata JSON'));

    // Non-existent remote URL HTTP 404 shows errorBanner
    app.elements.get('catalogUrlInput').value = 'https://example.com/missing.json';
    await app.pressKey('catalogUrlInput', 'Enter');
    assert.equal(app.elements.get('errorBanner').style.display, 'block');
    assert.ok(app.elements.get('errorBanner').textContent.includes('HTTP 404'));

    // Valid URL via Enter key loads catalog
    app.elements.get('catalogUrlInput').value = 'https://github.com/ex/repo/blob/main/explicit.json';
    await app.pressKey('catalogUrlInput', 'Enter');
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);
    assert.equal(app.elements.get('brandTitle').textContent, 'Tokyo Vinyl & CD Hunt');

    // Open loader again and click Cancel -> closes cleanly & re-renders
    await app.clickElement('openCatalogLoaderBtn');
    assert.equal(app.elements.get('closeCatalogLoaderBtn').classList.contains('hidden'), false);
    await app.clickElement('closeCatalogLoaderBtn');
    assert.equal(app.elements.get('catalogLoaderScreen').classList.contains('hidden'), true);

    // FileReader fallback path (valid JSON, then malformed JSON, then read error)
    await app.selectLocalFile('reader-ok.json', makeRichTestCatalog({ includeDigital: false }), { useFileReader: true });
    assert.equal(app.elements.get('brandTitle').textContent, 'Rich Test Hunt');

    await app.selectLocalFile('reader-bad.json', '{not valid json', { useFileReader: true });
    assert.equal(app.elements.get('errorBanner').style.display, 'block');

    await app.selectLocalFile('reader-err.json', '{}', { useFileReader: true, failRead: true });
    assert.equal(app.elements.get('errorBanner').style.display, 'block');
    assert.ok(app.elements.get('errorBanner').textContent.includes('Failed to read file'));
  });

  it('displays offline preset fallback and empty index message appropriately', async () => {
    const appEmpty = await bootApp({
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { schemaVersion: 1, catalogs: [] }; } })
    });
    assert.ok(appEmpty.elements.get('catalogPresetsList').innerHTML.includes('No presets found in index.json'));

    const appOffline = await bootApp({
      fetchImpl: async () => {
        throw new Error('offline');
      }
    });
    assert.ok(appOffline.elements.get('catalogPresetsList').innerHTML.includes('Presets unavailable offline'));
  });
});

describe('Priority and Recommended Shops rendering', () => {
  it('renders priority badge and recommended shops in 1-Col view and Crate Flip lightbox when provided, and hides them when omitted', async () => {
    const customCatalog = {
      schemaVersion: 1,
      meta: {
        title: 'Shops & Priority Test',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/example123/edit'
      },
      categories: [
        { key: 'All', label: 'All', dot: '#a1a1aa' },
        { key: 'Game', label: 'Game', dot: '#f59e0b' }
      ],
      items: [
        {
          id: 'prio-01',
          category: 'Game',
          artist: 'Capcom',
          title: 'Breath of Fire III OST',
          regCatNo: 'CPCA-1004',
          catalog: 'CPCA-1004 (通常盤)',
          kana: 'フ / B',
          filing: 'ブ (Breath of Fire)',
          price: '¥3,000–¥6,000',
          priority: 'High',
          recommendedShops: 'Mandarake Grandchaos, Suruga-ya'
        },
        {
          id: 'prio-02',
          category: 'Game',
          artist: 'Generic Artist',
          title: 'Plain Album',
          regCatNo: 'ABCD-0001',
          catalog: 'ABCD-0001',
          kana: 'シ / G',
          filing: 'シ (Generic)',
          price: '¥500–¥900'
        },
        {
          id: 'prio-03',
          category: 'Game',
          artist: 'Low Artist',
          title: 'Low Prio Album',
          regCatNo: 'LOW-0001',
          catalog: 'LOW-0001',
          kana: 'ロ / L',
          filing: 'ロ (Low)',
          price: '¥200–¥400',
          priority: 'Low',
          recommendedShops: 'Book Off'
        }
      ]
    };

    const app = await bootApp({ catalogObject: customCatalog });

    // Switch to 1-Col view and verify inline priority badge + recommended shops render cleanly
    await app.clickElement('viewModeBtn');
    const gridHtml = app.elements.get('albumGrid').innerHTML;
    assert.ok(gridHtml.includes('Priority: High'));
    assert.ok(gridHtml.includes('priority-high'));
    assert.ok(gridHtml.includes('Priority: Low'));
    assert.ok(gridHtml.includes('priority-low'));
    assert.ok(gridHtml.includes('Mandarake Grandchaos, Suruga-ya'));

    // Lightbox item 0 (has priority + recommendedShops)
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '0' });
    assert.equal(app.elements.get('lbPriorityBadge').classList.contains('hidden'), false);
    assert.equal(app.elements.get('lbPriorityBadge').textContent, 'Priority: High');
    assert.equal(app.elements.get('lbShopsRow').classList.contains('hidden'), false);
    assert.equal(app.elements.get('lbShops').textContent, 'Mandarake Grandchaos, Suruga-ya');

    // Lightbox item 1 (omits both priority + recommendedShops -> cleanly hidden)
    app.triggerDocumentClick('open-lb', { 'data-lb-idx': '1' });
    assert.equal(app.elements.get('lbPriorityBadge').classList.contains('hidden'), true);
    assert.equal(app.elements.get('lbPriorityBadge').textContent, '');
    assert.equal(app.elements.get('lbShopsRow').classList.contains('hidden'), true);
    assert.equal(app.elements.get('lbShops').textContent, '');
  });

  it('manages Tools popover menu state (#headerToolsBtn/#headerToolsMenu) and contextual #batchActionBar visibility', async () => {
    const app = await bootApp({ catalogObject: makeRichTestCatalog({ includeDigital: false }) });
    const toolsBtn = app.elements.get('headerToolsBtn');
    const toolsMenu = app.elements.get('headerToolsMenu');
    const toolsWrap = app.elements.get('headerToolsWrap');
    const batchBar = app.elements.get('batchActionBar');
    const batchBtn = app.elements.get('batchGraduateBtn');

    // Initial collapsed Tools menu and hidden contextual batch action bar
    assert.equal(toolsMenu.classList.contains('hidden'), true);
    assert.equal(toolsBtn.getAttribute('aria-expanded'), null);
    assert.equal(batchBar.classList.contains('hidden'), true);
    assert.equal(batchBtn.classList.contains('hidden'), true);

    // Checking an unowned physical Hunt item reveals both #batchActionBar and #batchGraduateBtn
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'cd-01' });
    assert.equal(batchBar.classList.contains('hidden'), false);
    assert.equal(batchBtn.classList.contains('hidden'), false);
    assert.equal(batchBtn.textContent, 'Move Found to Collection (1)');

    // Unchecking hides both again
    app.triggerDocumentClick('toggle-acq', { 'data-id': 'cd-01' });
    assert.equal(batchBar.classList.contains('hidden'), true);
    assert.equal(batchBtn.classList.contains('hidden'), true);

    // Clicking #headerToolsBtn opens menu and sets aria-expanded="true"
    await app.clickElement('headerToolsBtn');
    assert.equal(toolsMenu.classList.contains('hidden'), false);
    assert.equal(toolsBtn.getAttribute('aria-expanded'), 'true');

    // Clicking inside #headerToolsWrap keeps menu open; outside click closes it
    let insideTools = true;
    toolsWrap.contains = () => insideTools;
    app.triggerDocumentClick('noop');
    assert.equal(toolsMenu.classList.contains('hidden'), false);
    insideTools = false;
    app.triggerDocumentClick('noop');
    assert.equal(toolsMenu.classList.contains('hidden'), true);
    assert.equal(toolsBtn.getAttribute('aria-expanded'), 'false');

    // Selecting an item inside #headerToolsMenu auto-closes the menu
    await app.clickElement('headerToolsBtn');
    assert.equal(toolsMenu.classList.contains('hidden'), false);
    await app.clickElement('headerToolsMenu');
    assert.equal(toolsMenu.classList.contains('hidden'), true);
    assert.equal(toolsBtn.getAttribute('aria-expanded'), 'false');

    // Pressing Escape while menu is open closes the menu cleanly without closing closed lightbox
    await app.clickElement('headerToolsBtn');
    assert.equal(toolsMenu.classList.contains('hidden'), false);
    await app.triggerKeydown('Escape');
    assert.equal(toolsMenu.classList.contains('hidden'), true);
    assert.equal(toolsBtn.getAttribute('aria-expanded'), 'false');
  });

  it('switches themes cleanly, persists disk_crate_theme_v1, and responds to OS Auto (System) color-scheme changes', async () => {
    const htmlCat = makeRichTestCatalog({ includeDigital: false });
    const app = await bootApp({ catalogObject: htmlCat });
    const rootEl = app.document.documentElement;
    const themeBtns = [
      ['obi-dark', 'themeBtnObiDark'],
      ['washi-light', 'themeBtnWashiLight'],
      ['crate-sepia', 'themeBtnCrateSepia'],
      ['shibuya-night', 'themeBtnShibuyaNight'],
      ['system', 'themeBtnSystem']
    ];

    // Clean boot defaults to obi-dark
    assert.equal(rootEl.getAttribute('data-theme'), 'obi-dark');
    assert.equal(rootEl.getAttribute('data-theme-pref'), 'obi-dark');
    assert.equal(app.elements.get('themeBtnObiDark').classList.contains('active'), true);
    assert.equal(app.elements.get('themeBtnObiDark').getAttribute('aria-checked'), 'true');

    // Cycle manual themes and confirm attributes, menu active state, and localStorage persistence
    for (const [pref, btnId] of [
      ['washi-light', 'themeBtnWashiLight'],
      ['crate-sepia', 'themeBtnCrateSepia'],
      ['shibuya-night', 'themeBtnShibuyaNight'],
      ['obi-dark', 'themeBtnObiDark']
    ]) {
      await app.clickElement(btnId);
      assert.equal(rootEl.getAttribute('data-theme'), pref);
      assert.equal(rootEl.getAttribute('data-theme-pref'), pref);
      assert.equal(app.localStorage.getItem('disk_crate_theme_v1'), pref);
      for (const [otherPref, otherBtnId] of themeBtns) {
        const el = app.elements.get(otherBtnId);
        assert.equal(el.classList.contains('active'), otherPref === pref);
        assert.equal(el.getAttribute('aria-checked'), otherPref === pref ? 'true' : 'false');
      }
    }

    // Without matchMedia, clicking Auto (System) falls back safely to obi-dark
    await app.clickElement('themeBtnSystem');
    assert.equal(rootEl.getAttribute('data-theme-pref'), 'system');
    assert.equal(rootEl.getAttribute('data-theme'), 'obi-dark');

    // Restores valid stored theme on reboot; invalid stored theme falls back to obi-dark
    const restoredApp = await bootApp({
      catalogObject: htmlCat,
      initialStorage: { disk_crate_theme_v1: 'crate-sepia' }
    });
    assert.equal(restoredApp.document.documentElement.getAttribute('data-theme'), 'crate-sepia');
    assert.equal(restoredApp.document.documentElement.getAttribute('data-theme-pref'), 'crate-sepia');
    assert.equal(restoredApp.elements.get('themeBtnCrateSepia').classList.contains('active'), true);

    const invalidApp = await bootApp({
      catalogObject: htmlCat,
      initialStorage: { disk_crate_theme_v1: 'neon-xyz' }
    });
    assert.equal(invalidApp.document.documentElement.getAttribute('data-theme'), 'obi-dark');
    assert.equal(invalidApp.document.documentElement.getAttribute('data-theme-pref'), 'obi-dark');

    // Auto (System) follows prefers-color-scheme: light live via matchMedia listener
    let osLight = true;
    const mqListeners = [];
    const sysApp = await bootApp({
      catalogObject: htmlCat,
      matchMediaImpl: () => ({
        get matches() {
          return osLight;
        },
        addEventListener(type, fn) {
          if (type === 'change') mqListeners.push(fn);
        }
      })
    });
    await sysApp.clickElement('themeBtnSystem');
    assert.equal(sysApp.document.documentElement.getAttribute('data-theme-pref'), 'system');
    assert.equal(sysApp.document.documentElement.getAttribute('data-theme'), 'washi-light');

    osLight = false;
    mqListeners.forEach((fn) => fn({ matches: false }));
    assert.equal(sysApp.document.documentElement.getAttribute('data-theme'), 'obi-dark');

    // Switching back to an explicit manual theme ignores subsequent OS color-scheme changes
    await sysApp.clickElement('themeBtnShibuyaNight');
    osLight = true;
    mqListeners.forEach((fn) => fn({ matches: true }));
    assert.equal(sysApp.document.documentElement.getAttribute('data-theme'), 'shibuya-night');
    assert.equal(sysApp.document.documentElement.getAttribute('data-theme-pref'), 'shibuya-night');
  });

  it('manages modal focus & Tab/Escape restoration, / search shortcut, and headerToolsMenu keyboard navigation', async () => {
    const htmlCat = makeRichTestCatalog({ includeDigital: false });
    const app = await bootApp({ catalogObject: htmlCat, indexedDBImpl: makeLocalIdb({ stores: new Map() }) });

    // 1) `/` focuses #searchInput when no modal/editable field is active; ignored inside INPUT or when modal open
    const slashIgnored = await app.triggerKeydown('/', { targetTagName: 'INPUT' });
    assert.equal(slashIgnored.defaultPrevented, false);

    app.elements.get('modeHuntBtn').focus();
    const slashEv = await app.triggerKeydown('/');
    assert.equal(slashEv.defaultPrevented, true);
    assert.equal(app.document.activeElement, app.elements.get('searchInput'));

    // 2) #headerToolsBtn ArrowDown / ArrowUp / Home / End / Escape / Tab menu keyboard navigation
    const toolsBtn = app.elements.get('headerToolsBtn');
    const toolsMenu = app.elements.get('headerToolsMenu');
    toolsBtn.focus();
    const openMenuEv = await app.pressKey('headerToolsBtn', 'ArrowDown');
    assert.equal(openMenuEv.defaultPrevented, true);
    assert.equal(toolsMenu.classList.contains('hidden'), false);
    assert.equal(app.document.activeElement, app.elements.get('openCatalogLoaderBtn'));

    await app.triggerKeydown('ArrowDown');
    assert.equal(app.document.activeElement, app.elements.get('backupBtn'));
    await app.triggerKeydown('End');
    assert.equal(app.document.activeElement, app.elements.get('themeBtnSystem'));
    await app.triggerKeydown('Home');
    assert.equal(app.document.activeElement, app.elements.get('openCatalogLoaderBtn'));
    await app.triggerKeydown('ArrowUp');
    assert.equal(app.document.activeElement, app.elements.get('themeBtnSystem'));

    const escMenuEv = await app.triggerKeydown('Escape');
    assert.equal(escMenuEv.defaultPrevented, true);
    assert.equal(toolsMenu.classList.contains('hidden'), true);
    assert.equal(app.document.activeElement, toolsBtn);

    await app.pressKey('headerToolsBtn', 'ArrowUp');
    assert.equal(app.document.activeElement, app.elements.get('themeBtnSystem'));
    await app.triggerKeydown('Tab');
    assert.equal(toolsMenu.classList.contains('hidden'), true);

    // 3) #lightboxModal moves focus inside on open, traps Tab/Shift+Tab, ignores `/` while open, and restores trigger focus on Escape
    const openFlipBtn = app.elements.get('openCrateFlipBtn');
    openFlipBtn.focus();
    await app.clickElement('openCrateFlipBtn');
    assert.equal(app.elements.get('lightboxModal').classList.contains('open'), true);
    assert.equal(app.document.activeElement, app.elements.get('closeLightboxBtn'));

    const slashBlocked = await app.triggerKeydown('/');
    assert.equal(slashBlocked.defaultPrevented, false);

    const shiftTabWrap = await app.triggerKeydown('Tab', { shiftKey: true });
    assert.equal(shiftTabWrap.defaultPrevented, true);
    assert.equal(app.document.activeElement, app.elements.get('saveCustomCoverBtn'));
    const forwardTabWrap = await app.triggerKeydown('Tab');
    assert.equal(forwardTabWrap.defaultPrevented, true);
    assert.equal(app.document.activeElement, app.elements.get('closeLightboxBtn'));

    await app.triggerKeydown('Escape');
    assert.equal(app.elements.get('lightboxModal').classList.contains('open'), false);
    assert.equal(app.document.activeElement, openFlipBtn);

    // 4) #backupModal restores focus to visible #headerToolsBtn instead of hidden menu item
    await app.clickElement('headerToolsBtn');
    app.elements.get('backupBtn').focus();
    await app.clickElement('backupBtn');
    await app.clickElement('headerToolsMenu');
    assert.equal(app.elements.get('backupModal').classList.contains('open'), true);
    assert.equal(app.document.activeElement, app.elements.get('backupTextarea'));
    await app.triggerKeydown('Escape');
    assert.equal(app.elements.get('backupModal').classList.contains('open'), false);
    assert.equal(app.document.activeElement, toolsBtn);

    // 5) Nested Collection modal: #releaseFormModal on top of #lightboxModal restores #lbEditReleaseBtn on Escape
    await app.clickElement('modeCollectionBtn');
    await app.clickElement('addReleaseBtn');
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
    assert.equal(app.document.activeElement, app.elements.get('releaseLookupInput'));
    await app.inputText('rfArtist', 'Focus Artist');
    await app.inputText('rfTitle', 'Focus Title');
    await app.inputText('rfCatNo', 'FOCUS-01');
    await app.clickElement('saveReleaseFormBtn');
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), false);

    openFlipBtn.focus();
    await app.clickElement('openCrateFlipBtn');
    app.elements.get('lbEditReleaseBtn').focus();
    await app.clickElement('lbEditReleaseBtn');
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), true);
    await app.triggerKeydown('Escape');
    assert.equal(app.elements.get('releaseFormModal').classList.contains('open'), false);
    assert.equal(app.elements.get('lightboxModal').classList.contains('open'), true);
    assert.equal(app.document.activeElement, app.elements.get('lbEditReleaseBtn'));

    // #collectionBackupModal focuses textarea and restores #headerToolsBtn on Escape
    await app.triggerKeydown('Escape');
    await app.clickElement('headerToolsBtn');
    app.elements.get('collectionBackupBtn').focus();
    await app.clickElement('collectionBackupBtn');
    await app.clickElement('headerToolsMenu');
    assert.equal(app.elements.get('collectionBackupModal').classList.contains('open'), true);
    assert.equal(app.document.activeElement, app.elements.get('collectionBackupTextarea'));
    await app.triggerKeydown('Escape');
    assert.equal(app.elements.get('collectionBackupModal').classList.contains('open'), false);
    assert.equal(app.document.activeElement, toolsBtn);
  });

  it('caches remote JSON & hybrid catalogs offline, supports modal backdrop dismissal, Enter/Space card activation, and aria-pressed sync', async () => {
    const sharedStorage = {};
    const remoteCatalog = {
      schemaVersion: 1,
      meta: {
        title: 'Offline JSON Cache Test',
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/jsonHybrid123/edit#gid=0'
      },
      items: [
        {
          id: 'jc-1',
          category: 'Anime',
          artist: 'Artist One',
          title: 'Cached Title',
          regCatNo: 'JC-001',
          catalog: 'JC-001',
          kana: 'ア',
          filing: 'A-1',
          price: '¥1,200',
          itunesQuery: 'Artist One',
          requiredGroups: [['artist'], ['cached']]
        }
      ]
    };
    const hybridCsv = [
      'Got it?,Category,Artist,Title,Catalog,Price,Filing',
      'TRUE,Anime,Artist One,Cached Title,JC-001,¥1,200,A-1'
    ].join('\n');

    const url = 'https://custom.e2e.example/hybrid-cache.json';
    const onlineApp = await bootApp({
      search: '?catalog=' + encodeURIComponent(url),
      fetchImpl: async (reqUrl) => {
        const u = String(reqUrl);
        if (u === url) {
          return { ok: true, status: 200, async json() { return remoteCatalog; } };
        }
        if (u.includes('gviz/tq?tqx=out:csv') || u.includes('export?format=csv')) {
          return { ok: true, status: 200, async text() { return hybridCsv; } };
        }
        return { ok: false, status: 404, async json() { return {}; } };
      }
    });

    assert.equal(onlineApp.elements.get('progressBadge').textContent, '1 / 1');
    Object.assign(sharedStorage, Object.fromEntries(onlineApp.localStorage._store.entries()));
    assert.ok(Object.keys(sharedStorage).some((k) => k.endsWith('_catalog_json_v1')));

    // Offline reload with failing fetch falls back cleanly to cached JSON + Sheet overlay
    const offlineApp = await bootApp({
      search: '?catalog=' + encodeURIComponent(url),
      initialStorage: sharedStorage,
      fetchImpl: async () => {
        throw new Error('Network offline');
      }
    });
    assert.equal(offlineApp.elements.get('progressBadge').textContent, '1 / 1');
    assert.ok(offlineApp.elements.get('toast').textContent.includes('Loaded cached catalog (offline)'));

    // Plain remote JSON catalog (no Sheet overlay) offline cache fallback + aria-pressed + card keyboard + backdrop dismissal
    const plainUrl = 'https://custom.e2e.example/plain-cache.json';
    const plainCatalog = {
      schemaVersion: 1,
      meta: { title: 'Plain Cached JSON' },
      items: [
        Object.assign({}, remoteCatalog.items[0], { id: 'pj-1', regCatNo: 'PJ-001', catalog: 'PJ-001' })
      ]
    };
    const plainOnline = await bootApp({
      search: '?catalog=' + encodeURIComponent(plainUrl),
      fetchImpl: async (reqUrl) => {
        if (String(reqUrl) === plainUrl) {
          return { ok: true, status: 200, async json() { return plainCatalog; } };
        }
        return { ok: false, status: 404, async json() { return {}; } };
      }
    });
    const plainStorage = Object.fromEntries(plainOnline.localStorage._store.entries());
    const plainOffline = await bootApp({
      search: '?catalog=' + encodeURIComponent(plainUrl),
      initialStorage: plainStorage,
      fetchImpl: async () => {
        throw new Error('Offline plain');
      }
    });
    assert.ok(plainOffline.elements.get('toast').textContent.includes('Loaded cached catalog (offline)'));

    // aria-pressed on #huntingOnlyBtn, category pills, and check-btn + tabindex="0" on card
    const huntBtn = plainOffline.elements.get('huntingOnlyBtn');
    assert.equal(huntBtn.getAttribute('aria-pressed'), 'false');
    await plainOffline.clickElement('huntingOnlyBtn');
    assert.equal(huntBtn.getAttribute('aria-pressed'), 'true');
    await plainOffline.clickElement('huntingOnlyBtn');
    assert.equal(huntBtn.getAttribute('aria-pressed'), 'false');

    const catHtml = plainOffline.elements.get('categoryPills').innerHTML;
    assert.ok(catHtml.includes('aria-pressed="true"') && catHtml.includes('pill-dot--all'));
    const gridHtml = plainOffline.elements.get('albumGrid').innerHTML;
    assert.ok(gridHtml.includes('tabindex="0"'));
    assert.ok(gridHtml.includes('aria-pressed="false"'));

    // Keyboard Enter/Space on focused card opens #lightboxModal; backdrop click closes it
    const cardTarget = {
      closest(sel) {
        return sel === '[data-action="open-lb"]' ? cardTarget : null;
      },
      getAttribute(name) {
        if (name === 'data-action') return 'open-lb';
        if (name === 'data-lb-idx') return '0';
        return null;
      }
    };
    await plainOffline.triggerKeydown('Enter', { target: cardTarget });
    assert.equal(plainOffline.elements.get('lightboxModal').classList.contains('open'), true);

    // Click inside modal stage must NOT close it; clicking #lightboxModal backdrop itself MUST close it
    const lbModal = plainOffline.elements.get('lightboxModal');
    lbModal.dispatchEvent({ type: 'click', target: plainOffline.elements.get('closeLightboxBtn') });
    assert.equal(lbModal.classList.contains('open'), true);
    lbModal.dispatchEvent({ type: 'click', target: lbModal });
    assert.equal(lbModal.classList.contains('open'), false);

    // Spacebar also activates card
    await plainOffline.triggerKeydown(' ', { target: cardTarget });
    assert.equal(lbModal.classList.contains('open'), true);
    lbModal.dispatchEvent({ type: 'click', target: lbModal });

    // #backupModal backdrop dismissal
    await plainOffline.clickElement('backupBtn');
    const backupModal = plainOffline.elements.get('backupModal');
    assert.equal(backupModal.classList.contains('open'), true);
    backupModal.dispatchEvent({ type: 'click', target: plainOffline.elements.get('backupTextarea') });
    assert.equal(backupModal.classList.contains('open'), true);
    backupModal.dispatchEvent({ type: 'click', target: backupModal });
    assert.equal(backupModal.classList.contains('open'), false);
  });

  it('supports Hunt Backup JSON download, file upload, Undo restore, and search input debounce', async () => {
    const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
    const downloads = [];
    class MockBlob {
      constructor(parts, opts) {
        this.text = parts.join('');
        this.type = opts && opts.type ? opts.type : '';
      }
    }
    const app = await bootApp({
      catalogObject: sampleCatalog,
      searchDebounceMs: 35,
      indexedDBImpl: makeLocalIdb({ stores: new Map() })
    });

    // Download JSON without Blob/URL falls back to clipboard copyText
    await app.clickElement('backupBtn');
    await app.clickElement('downloadBackupBtn');
    assert.equal(app.elements.get('toast').textContent, 'Copied Hunt backup JSON');

    // Download JSON with Blob + URL triggers hunt-backup.json download
    app.window.Blob = MockBlob;
    app.window.URL = {
      createObjectURL(blob) {
        downloads.push(blob);
        return 'blob:hunt-backup-1';
      },
      revokeObjectURL() {}
    };
    await app.clickElement('downloadBackupBtn');
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].type, 'application/json');
    assert.equal(app.elements.get('toast').textContent, 'Downloaded hunt-backup.json');

    // Load file into #backupTextarea via #uploadBackupBtn + #huntBackupFileInput (success & unreadable error)
    await app.clickElement('uploadBackupBtn');
    const fileInput = app.elements.get('huntBackupFileInput');
    fileInput.files = [{
      name: 'my-hunt.json',
      async text() {
        return JSON.stringify({ checklist: { 'cd-01': true }, covers: {}, viewMode: 'single' });
      }
    }];
    fileInput.dispatchEvent({ type: 'change', target: fileInput });
    await app.flush();
    assert.ok(app.elements.get('toast').textContent.includes('Loaded my-hunt.json'));
    assert.ok(app.elements.get('backupTextarea').value.includes('cd-01'));

    fileInput.files = [{
      name: 'broken.json',
      async text() { throw new Error('unreadable'); }
    }];
    fileInput.dispatchEvent({ type: 'change', target: fileInput });
    await app.flush();
    assert.equal(app.elements.get('toast').textContent, 'Failed to read JSON file');

    // Non-object JSON array rejected cleanly
    app.elements.get('backupTextarea').value = '[1, 2, 3]';
    await app.clickElement('importBackupBtn');
    assert.equal(app.elements.get('toast').textContent, 'Invalid JSON format');

    // Valid import sets 1 / N with single view, then Undo toast reverts cleanly to 0 / N and grid view
    const initialProgress = app.elements.get('progressBadge').textContent;
    app.elements.get('backupTextarea').value = JSON.stringify({
      checklist: { 'cd-01': true },
      covers: {},
      viewMode: 'single'
    });
    await app.clickElement('importBackupBtn');
    assert.equal(app.elements.get('viewModeLabel').textContent, 'Grid View');
    assert.equal(app.elements.get('toastActionBtn').textContent, 'Undo');
    assert.equal(app.elements.get('toastActionBtn').classList.contains('hidden'), false);
    await app.clickElement('toastActionBtn');
    assert.equal(app.elements.get('progressBadge').textContent, initialProgress);
    assert.equal(app.elements.get('viewModeLabel').textContent, '1-Col View');
    assert.equal(app.elements.get('toast').textContent, 'Restored previous backup');

    // Search debounce: rapid inputs coalesce while Enter flushes immediately and Clear resets immediately
    const searchEl = app.elements.get('searchInput');
    const albumGridEl = app.elements.get('albumGrid');
    const emptyStateEl = app.elements.get('emptyState');
    const beforeGrid = albumGridEl.innerHTML;
    searchEl.value = 'xyznomatch_1';
    searchEl.dispatchEvent({ type: 'input', target: searchEl });
    // Before 35ms debounce fires, grid still holds previous visible render
    assert.equal(albumGridEl.classList.contains('hidden'), false);
    assert.equal(emptyStateEl.classList.contains('hidden'), true);
    assert.equal(albumGridEl.innerHTML, beforeGrid);

    searchEl.value = 'no_match_final';
    searchEl.dispatchEvent({ type: 'input', target: searchEl });
    searchEl.dispatchEvent({ type: 'keydown', key: 'Enter', target: searchEl });
    assert.equal(albumGridEl.classList.contains('hidden'), true);
    assert.equal(emptyStateEl.classList.contains('hidden'), false);

    await app.clickElement('clearSearchBtn');
    assert.equal(albumGridEl.classList.contains('hidden'), false);
    assert.equal(emptyStateEl.classList.contains('hidden'), true);

    // Normal debounced search fires after timeout
    searchEl.value = 'xyznomatch_timer';
    searchEl.dispatchEvent({ type: 'input', target: searchEl });
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(albumGridEl.classList.contains('hidden'), true);
    assert.equal(emptyStateEl.classList.contains('hidden'), false);
  });
});
