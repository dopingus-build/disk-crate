'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const ROOT_DIR = path.join(__dirname, '..', '..');
const HTML_PATH = path.join(ROOT_DIR, 'index.html');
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
const SCHEMA_PATH = path.join(ROOT_DIR, 'worker', 'schema.sql');
const SAMPLE_CATALOG_PATH = path.join(ROOT_DIR, 'docs', 'sample-catalog.json');

const { deriveStoragePrefix } = require('../../js/storage.js');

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

async function startFullSystem(envOverrides = {}) {
  const { default: worker } = await import('../../worker/index.mjs');
  const db = createSqliteD1Database();
  const sampleCatalog = JSON.parse(fs.readFileSync(SAMPLE_CATALOG_PATH, 'utf8'));

  const githubUsers = {
    code_alice: { id: 1001, login: 'alice', avatar_url: 'https://avatars.example/alice.png', token: 'gho_sys_alice' },
    code_bob: { id: 2002, login: 'bob', avatar_url: 'https://avatars.example/bob.png', token: 'gho_sys_bob' }
  };

  const mockGithubServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && reqUrl.pathname === '/login/oauth/access_token') {
      const payload = JSON.parse(bodyText);
      const user = githubUsers[payload.code];
      if (!user) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: user.token, token_type: 'bearer', scope: '' }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/user') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const matched = Object.values(githubUsers).find((u) => u.token === token);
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

  let metadataBaseUrl = '';
  const metadataServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/alice/cd-metadata/main/index.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          catalogs: [
            { title: 'Alice Sample Catalog', url: `${metadataBaseUrl}/alice/cd-metadata/main/sample.json` }
          ]
        })
      );
      return;
    }
    if (reqUrl.pathname === '/alice/cd-metadata/main/sample.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sampleCatalog));
      return;
    }
    if (reqUrl.pathname === '/alice/cd-metadata/main/hybrid.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          meta: {
            title: 'Hybrid Live System List',
            subtitle: 'Base JSON + Google Sheet #gid=42 overlay',
            googleSheetUrl: 'https://docs.google.com/spreadsheets/d/hybridSys42/edit#gid=42'
          },
          categories: [
            { key: 'All', label: 'All Releases', dot: '#a1a1aa' },
            { key: 'J-Rock', label: 'J-Rock', dot: '#f43f5e' }
          ],
          items: [
            {
              id: 'sys-cur-akfg',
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
        })
      );
      return;
    }
    if (reqUrl.pathname === '/dopingus-build/cd-metadata/main/index.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ schemaVersion: 1, catalogs: [] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const [githubBaseUrl, metaUrl] = await Promise.all([
    listenServer(mockGithubServer),
    listenServer(metadataServer)
  ]);
  metadataBaseUrl = metaUrl;

  const workerEnv = Object.assign(
    {
      DB: db,
      ALLOWED_ORIGINS: 'https://dopingus-build.github.io',
      APP_REDIRECT_URL: 'https://dopingus-build.github.io/disk-crate/',
      GITHUB_CLIENT_ID: 'gh-sys-client',
      GITHUB_CLIENT_SECRET: 'gh-sys-secret',
      JWT_SECRET: 'system-test-jwt-secret-0123456789abcdef',
      GITHUB_OAUTH_TOKEN_URL: `${githubBaseUrl}/login/oauth/access_token`,
      GITHUB_USER_API_URL: `${githubBaseUrl}/user`,
      DAILY_REQ_LIMIT: '80000',
      DAILY_WRITE_LIMIT: '80000',
      USER_HOURLY_WRITE_LIMIT: '60',
      MAX_PAYLOAD_BYTES: '131072',
      PAUSE_SYNC: 'false'
    },
    envOverrides
  );

  let workerBaseUrl = '';
  const workerServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, workerBaseUrl);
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
  const sampleCatalogUrl = `${metadataBaseUrl}/alice/cd-metadata/main/sample.json`;
  const samplePrefix = deriveStoragePrefix({
    sourceUrl: sampleCatalogUrl,
    meta: sampleCatalog.meta,
    items: sampleCatalog.items
  });

  return {
    db,
    workerBaseUrl,
    workerEnv,
    metadataBaseUrl,
    sampleCatalogUrl,
    samplePrefix,
    sampleCatalog,
    async completeOAuthRedirect(loginUrl, oauthCode) {
      const loginRes = await fetch(loginUrl, { redirect: 'manual' });
      assert.equal(loginRes.status, 302);
      const ghAuthUrl = new URL(loginRes.headers.get('location'));
      assert.equal(ghAuthUrl.searchParams.get('scope'), null);
      const state = ghAuthUrl.searchParams.get('state');

      const callbackRes = await fetch(
        `${workerBaseUrl}/auth/callback?code=${encodeURIComponent(oauthCode)}&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' }
      );
      assert.equal(callbackRes.status, 302);
      const finalLoc = callbackRes.headers.get('location');
      assert.ok(finalLoc.includes('#auth_token='));
      const hashIdx = finalLoc.indexOf('#');
      return finalLoc.slice(hashIdx);
    },
    async close() {
      await Promise.all([
        closeServer(workerServer),
        closeServer(mockGithubServer),
        closeServer(metadataServer)
      ]);
      db.close();
    }
  };
}

function createDomHarness(html) {
  const elements = new Map();
  const docListeners = {};
  const winListeners = {};
  const fallbackImgsById = new Map();

  function createEl(id, initialClasses = []) {
    const classes = new Set(initialClasses);
    const attrs = {};
    const listeners = {};
    return {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      href: '',
      files: [],
      disabled: false,
      style: {},
      classList: {
        add(...t) { t.filter(Boolean).forEach((x) => classes.add(x)); },
        remove(...t) { t.filter(Boolean).forEach((x) => classes.delete(x)); },
        toggle(tok, force) {
          if (force === undefined) {
            if (classes.has(tok)) { classes.delete(tok); return false; }
            classes.add(tok);
            return true;
          }
          if (force) { classes.add(tok); return true; }
          classes.delete(tok);
          return false;
        },
        contains(tok) { return classes.has(tok); }
      },
      get className() { return Array.from(classes).join(' '); },
      set className(val) {
        classes.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach((t) => classes.add(t));
      },
      setAttribute(name, val) { attrs[name] = String(val); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
      querySelectorAll(sel) {
        if (sel === 'img[data-fallback-id]') return extractFallbackImgs(this.innerHTML);
        return [];
      },
      select() {},
      focus() {},
      click() { this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} }); },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of listeners[ev.type] || []) fn.call(this, ev);
      }
    };
  }

  function extractFallbackImgs(markup) {
    const imgs = [];
    for (const m of String(markup || '').matchAll(/data-fallback-id=["']([^"']+)["']/g)) {
      const imgStub = { getAttribute: (a) => (a === 'data-fallback-id' ? m[1] : null), onerror: null };
      fallbackImgsById.set(m[1], imgStub);
      imgs.push(imgStub);
    }
    return imgs;
  }

  function registerMarkupIds(markup) {
    if (!markup) return;
    for (const m of String(markup).matchAll(/<[^>]*\bid=["']([^"']+)["'][^>]*>/g)) {
      const id = m[1];
      if (!elements.has(id)) {
        const cm = m[0].match(/\bclass=["']([^"']+)["']/);
        elements.set(id, createEl(id, cm ? cm[1].split(/\s+/).filter(Boolean) : []));
      }
    }
  }

  registerMarkupIds(html);

  let scriptLoader = null;
  const documentStub = {
    title: '',
    readyState: 'complete',
    visibilityState: 'visible',
    head: {
      appendChild(el) {
        if (el && el.src && typeof scriptLoader === 'function') {
          scriptLoader(el.src);
        }
        if (el && typeof el.onload === 'function') el.onload();
      }
    },
    body: {
      appendChild(el) {
        if (el && el.id) elements.set(el.id, el);
        if (el && el.innerHTML) registerMarkupIds(el.innerHTML);
      },
      removeChild() {}
    },
    getElementById(id) {
      if (elements.has(id)) return elements.get(id);
      if (/^(?:art-slot|single-variants|refresh-icon)-/.test(id)) {
        const dyn = createEl(id, []);
        elements.set(id, dyn);
        return dyn;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-album-id]') {
        const cards = [];
        for (const gid of ['albumGrid', 'digitalGrid']) {
          const g = elements.get(gid);
          if (!g || !g.innerHTML) continue;
          for (const m of g.innerHTML.matchAll(/data-album-id=["']([^"']+)["']/g)) {
            cards.push({ getAttribute: (a) => (a === 'data-album-id' ? m[1] : null) });
          }
        }
        return cards;
      }
      if (sel === 'img[data-fallback-id]') {
        const src = ['albumGrid', 'digitalGrid', 'lbArtBox'].map((i) => (elements.get(i) && elements.get(i).innerHTML) || '').join('');
        return extractFallbackImgs(src);
      }
      return [];
    },
    createElement: () => createEl('dynamic', []),
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    }
  };

  return {
    elements,
    docListeners,
    winListeners,
    documentStub,
    setScriptLoader(fn) { scriptLoader = fn; }
  };
}

function createStorageInstance(seedObj = {}) {
  const store = new Map(Object.entries(seedObj).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    get length() { return store.size; },
    key(idx) { return idx >= 0 && idx < store.size ? Array.from(store.keys())[idx] : null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    snapshot() { return Object.fromEntries(store.entries()); }
  };
}

async function bootSystemClient(sys, {
  origin = 'https://dopingus-build.github.io',
  pathname = '/disk-crate/',
  search = '',
  hash = '',
  initialStorage = {},
  syncDebounceMs = 20,
  coverMocks = null,
  imageImpl = null,
  indexedDBImpl = null,
  offlineRef = null,
  cachesImpl = undefined,
  workerCtor = undefined,
  extraNavigator = null
} = {}) {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const { elements, docListeners, winListeners, documentStub, setScriptLoader } = createDomHarness(html);
  const localStorage = createStorageInstance(initialStorage);
  const locationNavigations = [];
  const copiedTexts = [];
  const requestLog = [];
  const locationObj = {
    origin,
    pathname,
    search,
    hash,
    href: origin + pathname + search + hash,
    assign(next) { locationNavigations.push(next); }
  };

  let observerCallback = null;
  const observedTargets = [];
  class TrackingIntersectionObserver {
    constructor(cb) { observerCallback = cb; }
    observe(target) { observedTargets.push(target); }
    unobserve() {}
    disconnect() { observedTargets.length = 0; }
  }
  class NoopImage { set src(_) {} }

  // Forward frontend fetch to real local HTTP servers, attaching browser-style Origin on cross-origin Worker requests.
  async function systemFetch(rawUrl, init = {}) {
    let urlStr = String(rawUrl);
    if (urlStr.startsWith('https://raw.githubusercontent.com/')) {
      const parsedRaw = new URL(urlStr);
      urlStr = `${sys.metadataBaseUrl}${parsedRaw.pathname}`;
    } else if (
      urlStr.includes('musicbrainz.org') ||
      urlStr.includes('coverartarchive.org') ||
      urlStr.includes('itunes.apple.com') ||
      urlStr.startsWith('https://docs.google.com/') ||
      urlStr.includes('scanner-assets/')
    ) {
      if (coverMocks) return coverMocks(urlStr);
      return new Response(JSON.stringify({ releases: [], images: [], results: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const method = String(init.method || 'GET').toUpperCase();
    if (offlineRef && offlineRef.offline && urlStr.startsWith(sys.workerBaseUrl)) {
      throw new Error('Simulated offline network');
    }
    const headers = Object.assign({}, init.headers || {});
    if (urlStr.startsWith(sys.workerBaseUrl) && !headers.Origin) {
      headers.Origin = origin;
    }

    const realInit = { method, headers };
    if (init.body !== undefined) realInit.body = init.body;
    if (init.keepalive !== undefined) realInit.keepalive = init.keepalive;

    const res = await fetch(urlStr, realInit);
    requestLog.push({ method, url: urlStr, keepalive: init.keepalive, status: res.status });
    return res;
  }

  const navObj = {
    onLine: !(offlineRef && offlineRef.offline),
    clipboard: {
      async writeText(txt) {
        copiedTexts.push(txt);
      }
    }
  };
  if (extraNavigator && typeof extraNavigator === 'object') {
    Object.assign(navObj, extraNavigator);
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
    caches: cachesImpl,
    Worker: workerCtor,
    Image: imageImpl || NoopImage,
    FileReader: class {},
    IntersectionObserver: TrackingIntersectionObserver,
    indexedDB: indexedDBImpl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    encodeURIComponent,
    decodeURIComponent,
    document: documentStub,
    localStorage,
    location: locationObj,
    navigator: navObj,
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    history: {
      replaceState(_s, _t, nextUrl) {
        const s = String(nextUrl);
        const hIdx = s.indexOf('#');
        locationObj.hash = hIdx !== -1 ? s.slice(hIdx) : '';
        const beforeH = hIdx !== -1 ? s.slice(0, hIdx) : s;
        const qIdx = beforeH.indexOf('?');
        locationObj.search = qIdx !== -1 ? beforeH.slice(qIdx) : '';
      }
    },
    fetch: systemFetch
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  setScriptLoader((src) => {
    const rel = String(src).replace(/^\.\//, '');
    const abs = path.resolve(ROOT_DIR, rel);
    if (fs.existsSync(abs)) {
      vm.runInContext(fs.readFileSync(abs, 'utf8'), context, { filename: abs });
    }
  });
  for (const filePath of [VALIDATE_PATH, STORAGE_PATH, DB_PATH, COVER_RESOLVER_PATH, TRACK_RESOLVER_PATH, CONFIG_PATH]) {
    vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, { filename: filePath });
  }
  const ns = context.DiskCrate || context.CDHunt;
  ns.config.syncApiUrl = sys.workerBaseUrl;
  ns.config.syncDebounceMs = syncDebounceMs;
  ns.config.searchDebounceMs = 0;
  ns.config.mbTrackMinIntervalMs = 0;
  for (const filePath of [
    SYNC_PATH,
    SHEET_ADAPTER_PATH,
    COLLECTION_PATH,
    APP_RENDER_PATH,
    APP_SYNC_PATH,
    APP_MEDIA_PATH,
    APP_COLLECTION_MODALS_PATH,
    APP_CATALOG_LOADER_PATH,
    APP_LIGHTBOX_PATH,
    APP_PATH
  ]) {
    vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, { filename: filePath });
  }

  async function settle(ms = 45) {
    await new Promise((r) => setTimeout(r, ms));
  }
  await settle();

  return {
    window: context,
    elements,
    localStorage,
    locationObj,
    locationNavigations,
    copiedTexts,
    requestLog,
    settle,
    async clickElement(id) {
      const el = elements.get(id);
      assert.ok(el, `#${id} must exist`);
      el.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
      await settle();
    },
    setInput(id, val) {
      const el = elements.get(id);
      assert.ok(el, `#${id} must exist`);
      el.value = String(val);
      el.dispatchEvent({ type: 'input', target: el });
    },
    async selectLocalFile(name, content) {
      const fileInput = elements.get('catalogFileInput');
      assert.ok(fileInput, '#catalogFileInput must exist');
      const raw = typeof content === 'string' ? content : JSON.stringify(content);
      fileInput.files = [{ name, async text() { return raw; } }];
      fileInput.dispatchEvent({ type: 'change', target: fileInput });
      await settle();
    },
    triggerDocumentClick(action, attrs = {}) {
      const targetStub = {
        closest: (sel) => (sel === '[data-action]' ? targetStub : null),
        getAttribute: (name) => (name === 'data-action' ? action : (attrs[name] ?? null))
      };
      for (const fn of docListeners.click || []) fn({ target: targetStub, stopPropagation() {} });
    },
    async triggerIntersection(albumId) {
      if (!observerCallback) return;
      const matches = observedTargets.filter((t) => t && t.getAttribute('data-album-id') === albumId);
      if (matches.length > 0) {
        observerCallback(matches.map((target) => ({ isIntersecting: true, target })));
        await settle();
      }
    },
    async triggerVisibilityChange(nextState) {
      documentStub.visibilityState = nextState;
      for (const fn of docListeners.visibilitychange || []) fn({});
      await settle();
    },
    async setOnlineState(isOnline) {
      const online = Boolean(isOnline);
      navObj.onLine = online;
      if (offlineRef) offlineRef.offline = !online;
      const evtName = online ? 'online' : 'offline';
      for (const fn of winListeners[evtName] || []) {
        await fn({});
      }
      await settle();
    }
  };
}

function makeDeviceIdb(backing) {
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
  ROOT_DIR, HTML_PATH, VALIDATE_PATH, STORAGE_PATH, DB_PATH,
  COVER_RESOLVER_PATH, TRACK_RESOLVER_PATH, CONFIG_PATH, SYNC_PATH,
  SHEET_ADAPTER_PATH, COLLECTION_PATH,
  APP_RENDER_PATH, APP_SYNC_PATH, APP_MEDIA_PATH, APP_COLLECTION_MODALS_PATH, APP_PATH,
  SCHEMA_PATH, SAMPLE_CATALOG_PATH,
  deriveStoragePrefix, createSqliteD1Database, listenServer, closeServer,
  startFullSystem, createDomHarness, createStorageInstance, bootSystemClient, makeDeviceIdb
};
