'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.join(__dirname, '..', '..');
const HTML_PATH = path.join(ROOT_DIR, 'index.html');
const LEGACY_HTML_PATH = path.join(ROOT_DIR, 'osaka_cd_cover_album.html');
const CSS_PATH = path.join(ROOT_DIR, 'css', 'styles.css');
const EXTERNAL_METADATA_PATH = path.join(ROOT_DIR, '..', 'cd-metadata', '2026-japan.json');
const EXTERNAL_INDEX_PATH = path.join(ROOT_DIR, '..', 'cd-metadata', 'index.json');
const SAMPLE_CATALOG_PATH = path.join(ROOT_DIR, 'docs', 'sample-catalog.json');

function getPresetTestFixtures() {
  if (fs.existsSync(EXTERNAL_INDEX_PATH) && fs.existsSync(EXTERNAL_METADATA_PATH)) {
    const catalogJson = JSON.parse(fs.readFileSync(EXTERNAL_METADATA_PATH, 'utf8'));
    return {
      indexJson: JSON.parse(fs.readFileSync(EXTERNAL_INDEX_PATH, 'utf8')),
      catalogJson,
      expectedTitle: 'Osaka CD Cover Album',
      expectedPhysical: 53,
      expectedDigital: 2
    };
  }
  const sampleJson = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));
  return {
    indexJson: {
      schemaVersion: 1,
      catalogs: [
        {
          id: '2026-japan',
          title: '2026 Japan (Osaka) CD Hunt',
          subtitle: '53 physical CDs + 2 digital-only releases',
          file: '2026-japan.json'
        }
      ]
    },
    catalogJson: sampleJson,
    expectedTitle: 'Sample Disk Crate Catalog',
    expectedPhysical: 1,
    expectedDigital: 1
  };
}
const VALIDATE_PATH = path.join(ROOT_DIR, 'js', 'validate.js');
const STORAGE_PATH = path.join(ROOT_DIR, 'js', 'storage.js');
const DB_PATH = path.join(ROOT_DIR, 'js', 'db.js');
const COVER_RESOLVER_PATH = path.join(ROOT_DIR, 'js', 'cover-resolver.js');
const TRACK_RESOLVER_PATH = path.join(ROOT_DIR, 'js', 'track-resolver.js');
const CONFIG_PATH = path.join(ROOT_DIR, 'js', 'config.js');
const SYNC_PATH = path.join(ROOT_DIR, 'js', 'sync.js');
const SHEET_ADAPTER_PATH = path.join(ROOT_DIR, 'js', 'sheet-adapter.js');
const COLLECTION_PATH = path.join(ROOT_DIR, 'js', 'collection.js');
const APP_RENDER_PATH = path.join(ROOT_DIR, 'js', 'app-render.js');
const APP_SYNC_PATH = path.join(ROOT_DIR, 'js', 'app-sync.js');
const APP_MEDIA_PATH = path.join(ROOT_DIR, 'js', 'app-media.js');
const APP_COLLECTION_MODALS_PATH = path.join(ROOT_DIR, 'js', 'app-collection-modals.js');
const APP_CATALOG_LOADER_PATH = path.join(ROOT_DIR, 'js', 'app-catalog-loader.js');
const APP_LIGHTBOX_PATH = path.join(ROOT_DIR, 'js', 'app-lightbox.js');
const APP_PATH = path.join(ROOT_DIR, 'js', 'app.js');

function runAppInContext(context, opts) {
  const ctx = vm.isContext(context) ? context : vm.createContext(context);
  const paths = opts && opts.skipCoreSubmodules
    ? [APP_PATH]
    : [APP_RENDER_PATH, APP_SYNC_PATH, APP_MEDIA_PATH, APP_COLLECTION_MODALS_PATH, APP_CATALOG_LOADER_PATH, APP_LIGHTBOX_PATH, APP_PATH];
  for (const filePath of paths) {
    vm.runInContext(fs.readFileSync(filePath, 'utf8'), ctx, { filename: filePath });
  }
  return ctx;
}

const { deriveStoragePrefix } = require('../../js/storage.js');

function readAppHtml() {
  return fs.readFileSync(HTML_PATH, 'utf8');
}

function readValidatorSource() {
  assert.ok(fs.existsSync(VALIDATE_PATH), 'js/validate.js must exist');
  return fs.readFileSync(VALIDATE_PATH, 'utf8');
}

function createElementStub(id, initialClasses = [], onImgQuery, onFocus) {
  const classes = new Set(initialClasses);
  const attrs = {};
  const listeners = {};

  return {
    id,
    tagName: 'DIV',
    parentElement: null,
    innerHTML: '',
    textContent: '',
    value: '',
    href: '',
    files: [],
    style: {},
    classList: {
      add(...tokens) {
        tokens.filter(Boolean).forEach((t) => classes.add(t));
      },
      remove(...tokens) {
        tokens.filter(Boolean).forEach((t) => classes.delete(t));
      },
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) {
            classes.delete(token);
            return false;
          }
          classes.add(token);
          return true;
        }
        if (force) {
          classes.add(token);
          return true;
        }
        classes.delete(token);
        return false;
      },
      contains(token) {
        return classes.has(token);
      }
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      String(val || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((t) => classes.add(t));
    },
    setAttribute(name, val) {
      attrs[name] = String(val);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    querySelectorAll(selector) {
      if (selector === 'img[data-fallback-id]' && typeof onImgQuery === 'function') {
        return onImgQuery(this.innerHTML);
      }
      return [];
    },
    select() {},
    focus() {
      if (typeof onFocus === 'function') onFocus(this);
    },
    click() {
      this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners[event.type] || []) {
        fn.call(this, event);
      }
    }
  };
}

function buildDomElements(html, onImgQuery, onFocus) {
  const elements = new Map();
  const tagRegex = /<[^>]*\bid=["']([^"']+)["'][^>]*>/g;
  let match;
  while ((match = tagRegex.exec(html)) !== null) {
    const fullTag = match[0];
    const id = match[1];
    const tagMatch = fullTag.match(/^<([a-zA-Z0-9]+)/);
    const classMatch = fullTag.match(/\bclass=["']([^"']+)["']/);
    const initialClasses = classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [];
    const stub = createElementStub(id, initialClasses, onImgQuery, onFocus);
    if (tagMatch) stub.tagName = tagMatch[1].toUpperCase();
    elements.set(id, stub);
  }
  const containerChildrenIds = {
    headerToolsMenu: [
      'openCatalogLoaderBtn', 'backupBtn', 'collectionBackupBtn', 'refreshAllBtn', 'copyAgentLinkBtn',
      'themeBtnObiDark', 'themeBtnWashiLight', 'themeBtnCrateSepia', 'themeBtnShibuyaNight', 'themeBtnSystem'
    ],
    lightboxModal: [
      'closeLightboxBtn', 'lbPrevBtn', 'lbNextBtn', 'lbCatalogBtn', 'lbAcquireBtn',
      'lbGraduateBtn', 'lbEditReleaseBtn', 'lbDeleteReleaseBtn', 'lbRefreshCoverBtn',
      'lbToggleCustomBtn', 'lbGoogleSearchLink', 'customCoverLabel', 'customCoverInput', 'saveCustomCoverBtn'
    ],
    backupModal: ['closeBackupBtn', 'backupTextarea', 'copyBackupBtn', 'importBackupBtn'],
    releaseFormModal: [
      'closeReleaseFormBtn', 'releaseLookupInput', 'releaseLookupBtn',
      'rfArtist', 'rfTitle', 'rfCatNo', 'cancelReleaseFormBtn', 'saveReleaseFormBtn'
    ],
    collectionBackupModal: [
      'closeCollectionBackupBtn', 'collectionBackupTextarea',
      'copyCollectionBackupBtn', 'importCollectionMergeBtn', 'importCollectionReplaceBtn'
    ]
  };
  for (const [containerId, childIds] of Object.entries(containerChildrenIds)) {
    const containerEl = elements.get(containerId);
    if (!containerEl) continue;
    const childList = childIds.map((cid) => elements.get(cid)).filter(Boolean);
    if (containerId === 'headerToolsMenu') {
      childList.forEach((c) => { c.parentElement = containerEl; });
      containerEl.contains = (node) => Boolean(node && childList.includes(node));
    }
    const baseQueryAll = containerEl.querySelectorAll.bind(containerEl);
    containerEl.querySelectorAll = (selector) => {
      if (typeof selector === 'string' && (selector.includes('menuitem') || selector.includes('a[href]'))) {
        return childList;
      }
      return baseQueryAll(selector);
    };
  }
  return elements;
}

function createStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(index) {
      if (index < 0 || index >= store.size) return null;
      return Array.from(store.keys())[index];
    },
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, val) {
      store.set(key, String(val));
    },
    removeItem(key) {
      store.delete(key);
    },
    _store: store
  };
}

async function bootApp({
  catalogObject,
  savedCatalogUrl,
  initialStorage,
  search = '',
  hash = '',
  origin = 'https://dopingus-build.github.io',
  pathname = '/disk-crate/',
  syncApiUrl = '',
  syncDebounceMs = 10,
  searchDebounceMs = 0,
  fetchImpl,
  imageImpl,
  indexedDBImpl = null,
  mbTrackMinIntervalMs = 0,
  disableIntersectionObserver = false,
  clipboardMode = 'async',
  execCommandThrow = false,
  cachesImpl = null,
  workerCtor = null,
  extraNavigator = null,
  barcodeDetectorCtor = null,
  matchMediaImpl = null
} = {}) {
  const html = readAppHtml();
  const validatorSource = readValidatorSource();
  const storageSource = fs.readFileSync(STORAGE_PATH, 'utf8');
  const dbSource = fs.readFileSync(DB_PATH, 'utf8');
  const coverResolverSource = fs.readFileSync(COVER_RESOLVER_PATH, 'utf8');
  const trackResolverSource = fs.readFileSync(TRACK_RESOLVER_PATH, 'utf8');
  const configSource = fs.readFileSync(CONFIG_PATH, 'utf8');
  const syncSource = fs.readFileSync(SYNC_PATH, 'utf8');
  const sheetAdapterSource = fs.readFileSync(SHEET_ADAPTER_PATH, 'utf8');
  const collectionSource = fs.readFileSync(COLLECTION_PATH, 'utf8');
  const appScript = fs.readFileSync(APP_PATH, 'utf8');

  const fallbackImgsById = new Map();
  function extractFallbackImgs(markup) {
    const imgs = [];
    const matches = String(markup || '').matchAll(/data-fallback-id=["']([^"']+)["']/g);
    for (const m of matches) {
      const albumId = m[1];
      const imgStub = {
        getAttribute(attr) {
          return attr === 'data-fallback-id' ? albumId : null;
        },
        onerror: null
      };
      fallbackImgsById.set(albumId, imgStub);
      imgs.push(imgStub);
    }
    return imgs;
  }

  const winListeners = {};
  const elements = buildDomElements(html, extractFallbackImgs, (el) => {
    documentStub.activeElement = el;
  });
  const docListeners = {};
  const localStorage = createStorage();
  if (initialStorage && typeof initialStorage === 'object') {
    for (const [k, v] of Object.entries(initialStorage)) {
      localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  if (savedCatalogUrl) {
    localStorage.setItem('cd_hunt_catalog_url_v1', savedCatalogUrl);
  }

  const copiedTexts = [];
  const historyUpdates = [];
  const locationNavigations = [];
  const locationObj = {
    search,
    hash,
    origin,
    pathname,
    href: origin + pathname + search + hash,
    assign(nextUrl) {
      locationNavigations.push(nextUrl);
    }
  };
  let lastCreatedElement = null;
  const loadedDynamicAssets = [];

  function registerMarkupIds(markup) {
    if (!markup) return;
    const tagRegex = /<[^>]*\bid=["']([^"']+)["'][^>]*>/g;
    let match;
    while ((match = tagRegex.exec(markup)) !== null) {
      const fullTag = match[0];
      const id = match[1];
      if (!elements.has(id)) {
        const classMatch = fullTag.match(/\bclass=["']([^"']+)["']/);
        const initialClasses = classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [];
        elements.set(id, createElementStub(id, initialClasses, extractFallbackImgs, (el) => {
          documentStub.activeElement = el;
        }));
      }
    }
  }

  const documentStub = {
    title: '',
    readyState: 'complete',
    visibilityState: 'visible',
    activeElement: null,
    documentElement: createElementStub('html', [], extractFallbackImgs),
    head: {
      appendChild(el) {
        if (el && el.href) {
          loadedDynamicAssets.push(el.href);
        }
        if (el && el.src) {
          loadedDynamicAssets.push(el.src);
          const rel = String(el.src).replace(/^\.\//, '');
          const abs = path.resolve(ROOT_DIR, rel);
          if (fs.existsSync(abs)) {
            vm.runInContext(fs.readFileSync(abs, 'utf8'), context, { filename: abs });
          }
          if (typeof el.onload === 'function') el.onload();
        }
      }
    },
    body: {
      appendChild(el) {
        if (el && el.id) {
          elements.set(el.id, el);
        }
        if (el && el.innerHTML) {
          registerMarkupIds(el.innerHTML);
        }
      },
      removeChild() {}
    },
    getElementById(id) {
      if (elements.has(id)) return elements.get(id);
      if (/^(?:art-slot|single-variants|refresh-icon)-|^scannerHudOnlineStatus$|^scannerHudPrimaryCard$|^scannerDetailsDrawer$|^scannerDetailsSummary$/.test(id)) {
        const dynamicEl = createElementStub(id, [], extractFallbackImgs);
        elements.set(id, dynamicEl);
        return dynamicEl;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-album-id]') {
        const cards = [];
        for (const gridId of ['albumGrid', 'digitalGrid']) {
          const grid = elements.get(gridId);
          if (!grid || !grid.innerHTML) continue;
          const matches = grid.innerHTML.matchAll(/data-album-id=["']([^"']+)["']/g);
          for (const m of matches) {
            cards.push({
              getAttribute(attr) {
                return attr === 'data-album-id' ? m[1] : null;
              }
            });
          }
        }
        return cards;
      }
      if (selector === 'img[data-fallback-id]') {
        const sources = ['albumGrid', 'digitalGrid', 'lbArtBox']
          .map((id) => (elements.get(id) && elements.get(id).innerHTML) || '')
          .join('');
        return extractFallbackImgs(sources);
      }
      return [];
    },
    createElement() {
      lastCreatedElement = createElementStub('dynamic', [], extractFallbackImgs);
      return lastCreatedElement;
    },
    execCommand(cmd) {
      if (cmd !== 'copy') return false;
      if (execCommandThrow) {
        throw new Error('execCommand blocked');
      }
      if (lastCreatedElement && typeof lastCreatedElement.value === 'string') {
        copiedTexts.push(lastCreatedElement.value);
      }
      return true;
    },
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    }
  };

  let observerCallback = null;
  const observedTargets = [];
  class TrackingIntersectionObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe(target) {
      observedTargets.push(target);
    }
    unobserve(target) {
      const idx = observedTargets.indexOf(target);
      if (idx !== -1) observedTargets.splice(idx, 1);
    }
    disconnect() {
      observedTargets.length = 0;
    }
  }

  class MockFileReader {
    readAsText(file) {
      if (file && file._failRead) {
        if (typeof this.onerror === 'function') this.onerror(new Error('read error'));
        return;
      }
      this.result = file && typeof file._content === 'string' ? file._content : '';
      if (typeof this.onload === 'function') this.onload();
    }
  }

  class MockImage {
    set src(_) {}
  }

  let navigatorObj = {};
  if (clipboardMode === 'async') {
    navigatorObj = {
      clipboard: {
        async writeText(txt) {
          copiedTexts.push(txt);
        }
      }
    };
  } else if (clipboardMode === 'reject') {
    navigatorObj = {
      clipboard: {
        async writeText() {
          throw new Error('Clipboard denied');
        }
      }
    };
  }

  if (extraNavigator && typeof extraNavigator === 'object') {
    Object.assign(navigatorObj, extraNavigator);
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    Response,
    crypto: globalThis.crypto,
    atob,
    btoa,
    TextDecoder,
    TextEncoder,
    caches: cachesImpl || undefined,
    Worker: workerCtor || undefined,
    BarcodeDetector: barcodeDetectorCtor || undefined,
    indexedDB: indexedDBImpl || undefined,
    Image: imageImpl || MockImage,
    FileReader: MockFileReader,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    encodeURIComponent,
    decodeURIComponent,
    document: documentStub,
    localStorage,
    location: locationObj,
    navigator: navigatorObj,
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    history: {
      replaceState(_state, _title, nextUrl) {
        historyUpdates.push(nextUrl);
        const s = String(nextUrl);
        const hashIdx = s.indexOf('#');
        locationObj.hash = hashIdx !== -1 ? s.slice(hashIdx) : '';
        const beforeHash = hashIdx !== -1 ? s.slice(0, hashIdx) : s;
        const qIdx = beforeHash.indexOf('?');
        locationObj.search = qIdx !== -1 ? beforeHash.slice(qIdx) : '';
      }
    },
    fetch:
      fetchImpl ||
      (async (url) => {
        if (String(url).endsWith('/index.json') && fs.existsSync(EXTERNAL_INDEX_PATH)) {
          return {
            ok: true,
            status: 200,
            async json() {
              return JSON.parse(fs.readFileSync(EXTERNAL_INDEX_PATH, 'utf8'));
            }
          };
        }
        throw new Error('Unexpected network fetch in offline test: ' + url);
      })
  };
  if (!disableIntersectionObserver) {
    sandbox.IntersectionObserver = TrackingIntersectionObserver;
  }
  if (matchMediaImpl) {
    sandbox.matchMedia = matchMediaImpl;
  }
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);

  if (catalogObject !== undefined) {
    context.CD_HUNT_CATALOG = catalogObject;
  }

  vm.runInContext(validatorSource, context, { filename: VALIDATE_PATH });
  vm.runInContext(storageSource, context, { filename: STORAGE_PATH });
  vm.runInContext(dbSource, context, { filename: DB_PATH });
  vm.runInContext(coverResolverSource, context, { filename: COVER_RESOLVER_PATH });
  vm.runInContext(trackResolverSource, context, { filename: TRACK_RESOLVER_PATH });
  vm.runInContext(configSource, context, { filename: CONFIG_PATH });
  (context.DiskCrate || context.CDHunt).config.syncApiUrl = syncApiUrl;
  (context.DiskCrate || context.CDHunt).config.syncDebounceMs = syncDebounceMs;
  (context.DiskCrate || context.CDHunt).config.searchDebounceMs = searchDebounceMs;
  (context.DiskCrate || context.CDHunt).config.mbTrackMinIntervalMs = mbTrackMinIntervalMs;
  vm.runInContext(syncSource, context, { filename: SYNC_PATH });
  vm.runInContext(sheetAdapterSource, context, { filename: SHEET_ADAPTER_PATH });
  vm.runInContext(collectionSource, context, { filename: COLLECTION_PATH });
  runAppInContext(context);

  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  await flush();

  return {
    elements,
    localStorage,
    historyUpdates,
    locationNavigations,
    copiedTexts,
    observedTargets,
    loadedDynamicAssets,
    document: documentStub,
    window: context,
    flush,
    async clickElement(id) {
      const el = elements.get(id);
      assert.ok(el, `Element #${id} must exist`);
      el.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
      await flush();
    },
    async inputText(id, value) {
      const el = elements.get(id);
      assert.ok(el, `Element #${id} must exist`);
      el.value = value;
      el.dispatchEvent({ type: 'input', target: el });
      await flush();
    },
    async pressKey(id, key) {
      const el = elements.get(id);
      assert.ok(el, `Element #${id} must exist`);
      const ev = {
        type: 'keydown',
        key,
        target: el,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        }
      };
      el.dispatchEvent(ev);
      await flush();
      return ev;
    },
    async clickLookupCandidate(idx) {
      const resBox = elements.get('releaseLookupResults');
      assert.ok(resBox, 'Element #releaseLookupResults must exist');
      const candStub = { getAttribute: (name) => (name === 'data-lookup-idx' ? String(idx) : null) };
      resBox.dispatchEvent({
        type: 'click',
        target: { closest: (sel) => (sel === '[data-lookup-idx]' ? candStub : null) },
        preventDefault() {},
        stopPropagation() {}
      });
      await flush();
    },
    async selectLocalFile(name, jsonContent, { useFileReader = false, failRead = false } = {}) {
      const fileInput = elements.get('catalogFileInput');
      assert.ok(fileInput, 'Element #catalogFileInput must exist');
      const raw = typeof jsonContent === 'string' ? jsonContent : JSON.stringify(jsonContent);
      const fileObj = useFileReader
        ? { name, _content: raw, _failRead: failRead }
        : {
            name,
            async text() {
              return raw;
            }
          };
      fileInput.files = [fileObj];
      fileInput.dispatchEvent({ type: 'change', target: fileInput });
      await flush();
    },
    async triggerIntersection(albumId) {
      if (!observerCallback) return;
      const matching = observedTargets.filter((t) => t && t.getAttribute('data-album-id') === albumId);
      if (matching.length > 0) {
        observerCallback(matching.map((target) => ({ isIntersecting: true, target })));
        await flush();
      }
    },
    triggerImageError(albumId) {
      const stub = fallbackImgsById.get(albumId);
      assert.ok(stub && typeof stub.onerror === 'function', `Expected img[data-fallback-id="${albumId}"] with onerror`);
      stub.onerror();
    },
    async triggerKeydown(key, targetOrOpts = '') {
      const opts = typeof targetOrOpts === 'string' ? { targetTagName: targetOrOpts } : (targetOrOpts || {});
      const target = opts.target !== undefined
        ? opts.target
        : (opts.targetTagName ? { tagName: opts.targetTagName } : null);
      const ev = {
        key,
        target,
        shiftKey: Boolean(opts.shiftKey),
        ctrlKey: Boolean(opts.ctrlKey),
        metaKey: Boolean(opts.metaKey),
        altKey: Boolean(opts.altKey),
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        }
      };
      for (const fn of docListeners.keydown || []) {
        fn(ev);
      }
      await flush();
      return ev;
    },
    async swipeLightbox(dx, { targetId = 'lbCoverFrame', dy = 0 } = {}) {
      const el = elements.get(targetId);
      assert.ok(el, `Element #${targetId} must exist`);
      el.dispatchEvent({ type: 'touchstart', changedTouches: [{ screenX: 200, screenY: 200 }] });
      el.dispatchEvent({ type: 'touchend', changedTouches: [{ screenX: 200 + dx, screenY: 200 + dy }] });
      await flush();
    },
    triggerDocumentClick(action, attrs = {}) {
      const targetStub = {
        closest(selector) {
          return selector === '[data-action]' ? targetStub : null;
        },
        getAttribute(name) {
          if (name === 'data-action') return action;
          return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
        }
      };
      const event = { target: targetStub, stopPropagation() {} };
      for (const fn of docListeners.click || []) {
        fn(event);
      }
    },
    async triggerVisibilityChange(nextState) {
      documentStub.visibilityState = nextState;
      for (const fn of docListeners.visibilitychange || []) {
        fn({});
      }
      await flush();
    },
    async triggerPageHide() {
      for (const fn of winListeners.pagehide || []) {
        fn({});
      }
      await flush();
    }
  };
}

function makeValidRemoteCatalog() {
  return {
    $schema: 'https://dopingus-build.github.io/disk-crate/schemas/catalog.v1.schema.json',
    schemaVersion: 1,
    meta: {
      title: 'Tokyo Vinyl & CD Hunt',
      subtitle: 'Disk Union Crate Browser',
      documentTitle: 'Tokyo Hunt',
      searchPlaceholder: 'Search Tokyo list...'
    },
    items: [
      {
        id: 'tok-01',
        category: 'J-Rock',
        artist: 'Asian Kung-Fu Generation',
        artistJa: 'ASIAN KUNG-FU GENERATION',
        title: 'Sol-fa',
        titleJa: 'ソルファ',
        regCatNo: 'KSCL-737',
        catalog: 'KSCL-737 (通常盤)',
        mbEditions: [{ catno: 'KSCL-737', label: '通常盤 Regular' }],
        kana: 'ア / A',
        filing: 'ア (AKFG) — J-Rock aisle',
        price: '¥400–¥800',
        itunesQuery: 'Sol-fa ASIAN KUNG-FU GENERATION',
        requiredGroups: [['sol-fa'], ['asian kung-fu']],
        accent: '#e11d48'
      }
    ]
  };
}

function makeRichTestCatalog({ includeDigital = true } = {}) {
  const items = [
    {
      id: 'cd-01',
      category: 'Anime Themes & Chara',
      artist: 'yama',
      artistJa: 'yama (ヤマ)',
      title: '"slash" (Gundam OP)',
      titleJa: 'slash (水星の魔女)',
      regCatNo: 'SRCL-12539',
      catalog: 'SRCL-12539 (通常盤)',
      mbEditions: [
        { catno: 'SRCL-12539', label: '通常盤 Regular' },
        { catno: 'SRCL-12540', label: '期間生産限定 Anime' }
      ],
      kana: 'ヤ / Y',
      filing: 'ヤ (yama) / ガンダム',
      price: '¥500–¥900 (Reg)',
      itunesQuery: 'slash yama',
      requiredGroups: [['slash'], ['yama']],
      accent: '#3b82f6'
    },
    {
      id: 'cd-02',
      category: 'Games & OSTs',
      artist: 'Yoshino Aoki',
      artistJa: '青木佳乃',
      title: 'Breath of Fire III OST',
      titleJa: 'ブレス オブ ファイアIII',
      regCatNo: 'CPCA-1004',
      catalog: 'CPCA-1004',
      mbEditions: [{ catno: 'CPCA-1004', label: '通常盤 Regular' }],
      kana: 'フ / B',
      filing: 'Games OST Shelf / Book Off',
      price: '¥1,500–¥2,500',
      itunesQuery: 'Breath of Fire III',
      requiredGroups: [['breath of fire']],
      accent: '#f59e0b'
    }
  ];
  if (includeDigital) {
    items.push({
      id: 'dig-01',
      digitalOnly: true,
      category: 'Anime Themes & Chara',
      artist: 'Hanatan',
      artistJa: '花たん',
      title: '"gradation" (Digital)',
      titleJa: 'gradation (配信限定)',
      regCatNo: 'DIGITAL',
      catalog: 'Digital Only',
      mbEditions: [],
      kana: 'ハ / H',
      filing: 'No physical CD exists — stream only.',
      price: '¥0 (Digital)',
      itunesQuery: 'gradation Hanatan',
      requiredGroups: [['gradation'], ['hanatan']],
      accent: '#0ea5e9'
    });
  }
  return {
    $schema: 'https://dopingus-build.github.io/disk-crate/schemas/catalog.v1.schema.json',
    schemaVersion: 1,
    meta: {
      title: 'Rich Test Hunt',
      subtitle: 'Custom Test Subtitle',
      documentTitle: 'Rich Test Doc',
      searchPlaceholder: 'Filter rich catalog...',
      digitalSectionTitle: 'Custom Digital Section',
      digitalSectionSubtitle: 'Custom digital subtitle.'
    },
    categories: [
      { key: 'All', label: 'All Releases', dot: '#a1a1aa' },
      { key: 'Anime Themes & Chara', label: 'Anime Themes & Chara', dot: '#f43f5e' },
      { key: 'Games & OSTs', label: 'Games & OSTs', dot: '#f59e0b' }
    ],
    items
  };
}

function makeFakeSyncJwt(payload = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'session',
      sub: '4242',
      login: 'alice',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...payload
    })
  ).toString('base64url');
  return `${header}.${body}.dummy-sig`;
}

function makeCacheStorageMock() {
  const buckets = new Map();
  return {
    async has(name) { return buckets.has(name); },
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const map = buckets.get(name);
      return {
        async put(k, res) {
          const urlKey = typeof k === 'string' ? k : k.url;
          const buf = Buffer.from(await res.arrayBuffer());
          map.set(urlKey, buf);
        },
        async match(k) {
          const urlKey = typeof k === 'string' ? k : k.url;
          const buf = map.get(urlKey);
          if (!buf) return undefined;
          return {
            ok: true,
            status: 200,
            async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
            async json() { return JSON.parse(buf.toString('utf8')); }
          };
        },
        async delete(k) {
          return map.delete(typeof k === 'string' ? k : k.url);
        }
      };
    },
    async delete(name) { return buckets.delete(name); },
    _buckets: buckets
  };
}

function makeLocalIdb(backing) {
  const state = backing || { stores: new Map() };
  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try { executor(req); } catch (err) { req.error = err; if (req.onerror) req.onerror({ target: req }); }
    });
    return req;
  }
  return {
    open() {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        const dbObj = {
          objectStoreNames: { contains: (s) => state.stores.has(s) },
          createObjectStore: (s, opts) => {
            if (!state.stores.has(s)) state.stores.set(s, { keyPath: opts.keyPath, rows: new Map() });
            return { indexNames: { contains: () => true }, createIndex: () => {} };
          },
          transaction: (storeName) => {
            const storeMeta = state.stores.get(storeName);
            const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
            const storeApi = {
              get: (k) => makeReq((r) => { r.result = storeMeta.rows.has(k) ? JSON.parse(JSON.stringify(storeMeta.rows.get(k))) : undefined; if (r.onsuccess) r.onsuccess({ target: r }); }),
              put: (v) => makeReq((r) => { storeMeta.rows.set(v[storeMeta.keyPath], JSON.parse(JSON.stringify(v))); r.result = v[storeMeta.keyPath]; if (r.onsuccess) r.onsuccess({ target: r }); }),
              delete: (k) => makeReq((r) => { storeMeta.rows.delete(k); if (r.onsuccess) r.onsuccess({ target: r }); }),
              getAll: () => makeReq((r) => { r.result = Array.from(storeMeta.rows.values()).map((v) => JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({ target: r }); }),
              clear: () => makeReq((r) => { storeMeta.rows.clear(); if (r.onsuccess) r.onsuccess({ target: r }); })
            };
            tx.objectStore = () => storeApi;
            setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
            return tx;
          }
        };
        req.result = dbObj;
        req.transaction = { objectStore: () => ({ indexNames: { contains: () => true }, createIndex: () => {} }) };
        if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj } });
        if (req.onsuccess) req.onsuccess({ target: req });
      });
      return req;
    }
  };
}

module.exports = {
  ROOT_DIR, HTML_PATH, LEGACY_HTML_PATH, CSS_PATH,
  EXTERNAL_METADATA_PATH, EXTERNAL_INDEX_PATH, SAMPLE_CATALOG_PATH,
  VALIDATE_PATH, STORAGE_PATH, DB_PATH, COVER_RESOLVER_PATH, TRACK_RESOLVER_PATH,
  CONFIG_PATH, SYNC_PATH, SHEET_ADAPTER_PATH, COLLECTION_PATH,
  APP_RENDER_PATH, APP_SYNC_PATH, APP_MEDIA_PATH, APP_COLLECTION_MODALS_PATH, APP_PATH,
  deriveStoragePrefix, getPresetTestFixtures, readAppHtml, readValidatorSource,
  createElementStub, buildDomElements, createStorage, bootApp, runAppInContext,
  makeValidRemoteCatalog, makeRichTestCatalog, makeFakeSyncJwt, makeCacheStorageMock, makeLocalIdb
};
