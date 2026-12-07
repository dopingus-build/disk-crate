'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appMediaMod = require('../js/app-media.js');
const appRenderMod = require('../js/app-render.js');
const appSyncMod = require('../js/app-sync.js');
const appCollectionModalsMod = require('../js/app-collection-modals.js');
const appCatalogLoaderMod = require('../js/app-catalog-loader.js');
const appLightboxMod = require('../js/app-lightbox.js');
const scannerBridgeMod = require('../js/scanner-bridge.js');
const scannerCoverFlowMod = require('../js/scanner-cover-flow.js');
const scannerCameraMod = require('../js/scanner-camera.js');
const scannerWorkerClientMod = require('../js/scanner-worker-client.js');

function createEventTargetStub(extra = {}) {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  return Object.assign(
    {
      value: '',
      textContent: '',
      innerHTML: '',
      src: '',
      checked: false,
      disabled: false,
      files: [],
      offsetWidth: 0,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        contains: (name) => classes.has(name)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async dispatch(type, ev = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) {
          await fn(Object.assign({ type, preventDefault() {}, stopPropagation() {}, target: this }, ev));
        }
      },
      click: () => {},
      querySelectorAll: () => []
    },
    extra
  );
}

function withPatchedGlobals(patches, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(patches)) {
    const had = Object.prototype.hasOwnProperty.call(globalThis, k);
    saved.set(k, { had, value: globalThis[k] });
    if (v === undefined) {
      delete globalThis[k];
    } else {
      globalThis[k] = v;
    }
  }
  const restore = () => {
    for (const [k, prev] of saved.entries()) {
      if (prev.had) globalThis[k] = prev.value;
      else delete globalThis[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('Extracted frontend module unit tests', () => {
  it('covers js/app-media.js fallbacks, queues, error paths, and track editor edge cases', async () => {
    const els = new Map();
    const getEl = (id) => {
      if (!els.has(id)) els.set(id, createEventTargetStub());
      return els.get(id);
    };
    const mockDoc = {
      getElementById: (id) => getEl(id),
      querySelectorAll: (sel) => {
        if (sel === 'img[data-fallback-id]') {
          return mockDoc._fallbackImgs || [];
        }
        return [];
      },
      _fallbackImgs: []
    };

    const toasts = [];
    const state = {
      lightboxIndex: 0,
      search: '',
      coverCache: { c1: { variants: [{ url: 'https://img/bad.jpg', label: 'Bad' }] } }
    };
    let collectionMode = false;
    let ownedReleases = [];
    let rebuildCount = 0;
    let renderCount = 0;
    let activeItem = { id: 'c1', artist: 'Art', title: 'Title', catNo: 'CAT-1' };
    const albums = new Map([
      ['c1', activeItem],
      ['c2', { id: 'c2', artist: 'A2', title: 'T2', catNo: 'CAT-2' }],
      ['c3', { id: 'c3', artist: 'A3', title: 'T3', catNo: 'CAT-3' }],
      ['c4', { id: 'c4', artist: 'A4', title: 'T4', catNo: 'CAT-4' }]
    ]);

    let mods = {
      db: {
        getAllTrackCache: async () => null,
        getAllManualTracks: async () => null,
        putTrackCache: async () => {},
        putManualTracks: async () => {}
      },
      coverResolver: {
        normalizeForMatch: (s) =>
          String(s || '')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase(),
        tryMusicBrainzCovers: async () => [],
        tryItunesCovers: async () => []
      },
      trackResolver: null
    };

    const ctrl = appMediaMod.createAppMediaController({
      getModules: () => mods,
      getState: () => state,
      isCollectionMode: () => collectionMode,
      getActiveCoverCache: () => state.coverCache,
      getCollectionCoverCache: () => ({}),
      findActiveItemById: (id) => albums.get(id) || null,
      getOwnedReleases: () => ownedReleases,
      hasLoadedCatalog: () => true,
      rebuildOwnedStateAndCovers: () => { rebuildCount++; },
      saveCoverCache: () => {},
      persistOwnedCoverChange: () => {},
      syncOwnedReleaseTracksChange: async () => {},
      scheduleCloudPush: () => {},
      getFilteredAlbums: () => [activeItem],
      getActiveLightboxItem: () => activeItem,
      renderAll: () => { renderCount++; },
      renderLightbox: () => {},
      renderLightboxTracksPanel: () => {},
      buildCoverInnerHTML: () => '<div>cover</div>',
      buildSingleVariantPillsHTML: () => '<span>pills</span>',
      showToast: (m) => toasts.push(m)
    });

    await withPatchedGlobals({ document: mockDoc, window: {} }, async () => {
      // Fallback getTrackReleaseKey & getEffectiveTracksInfo without trackResolver
      assert.equal(ctrl.getTrackReleaseKey(null), '');
      assert.equal(ctrl.getTrackReleaseKey({ mbid: 'm-1' }), 'm-1');
      assert.equal(ctrl.getTrackReleaseKey({ regCatNo: 'R-1' }), 'R-1');
      assert.equal(ctrl.getTrackReleaseKey({ id: 'i-1' }), 'i-1');
      assert.equal(ctrl.getTrackReleaseKey({}), '');

      assert.equal(ctrl.getEffectiveTracksInfo(null).tracks.length, 0);
      const noTracks = ctrl.getEffectiveTracksInfo({ id: 'x' });
      assert.equal(noTracks.trackSource, null);
      assert.equal(noTracks.sourceDetail, 'Catalog');
      const withTracks = ctrl.getEffectiveTracksInfo({
        tracks: [{ title: 'T1' }],
        trackSource: 'manual',
        regCatNo: 'RC-1',
        mbid: 'm-2'
      });
      assert.equal(withTracks.trackSource, 'manual');
      assert.equal(withTracks.sourceDetail, 'RC-1');
      assert.equal(withTracks.mbid, 'm-2');
      const withDefaultSource = ctrl.getEffectiveTracksInfo({ tracks: [{ title: 'T1' }] });
      assert.equal(withDefaultSource.trackSource, 'catalog');

      // hydrateTracksFromDb: non-array rows + ownedReleases rebuild + catch path
      ownedReleases = [{ id: 'o-1' }];
      await ctrl.hydrateTracksFromDb();
      assert.equal(rebuildCount, 1);
      assert.ok(renderCount >= 1);

      mods.db.getAllTrackCache = async () => { throw new Error('db read fail'); };
      await ctrl.hydrateTracksFromDb();

      // findMatchedTrackTitle edge cases (empty query, empty tracks, normalized fallback without trackResolver)
      assert.equal(ctrl.findMatchedTrackTitle({ id: 'x' }, ''), '');
      assert.equal(ctrl.findMatchedTrackTitle({ id: 'x', tracks: [] }, 'abc'), '');
      assert.equal(
        ctrl.findMatchedTrackTitle(
          { id: 'x', tracks: [{ title: 'Opening' }, { titleJa: 'Café Song' }] },
          'cafe'
        ),
        'Café Song'
      );
      const prevNorm = mods.coverResolver.normalizeForMatch;
      mods.coverResolver.normalizeForMatch = null;
      assert.equal(
        ctrl.findMatchedTrackTitle({ id: 'x', tracks: [{ artist: 'Someone' }] }, 'missing'),
        ''
      );
      mods.coverResolver.normalizeForMatch = prevNorm;

      // fetchTracksForAlbum: omitted sourceMode, iTunes fallback without res.trackSource, and fetch rejection
      mods.trackResolver = {
        deriveTrackReleaseKey: (it) => (it && (it.regCatNo || it.catNo)) || '',
        resolveEffectiveTracks: (it) => ({
          tracks: it.tracks || [],
          trackSource: null,
          sourceDetail: '',
          isOverride: false,
          hasCatalogTracks: false,
          mbid: ''
        }),
        parseTracklistText: (val) => (val ? [{ title: val }] : []),
        formatTracklistForEdit: () => '01. Track',
        fetchTracksForItem: async (it) => {
          if (it.id === 'c2') {
            return { tracks: [{ title: 'One' }] };
          }
          throw new Error('network error');
        }
      };

      await ctrl.fetchTracksForAlbum(albums.get('c2'));
      await ctrl.fetchTracksForAlbum({ id: 'c2', catNo: 'CAT-2' }, 'itunes', true);
      assert.ok(toasts.some((t) => t.includes('Loaded 1 tracks (iTunes)')));

      await ctrl.fetchTracksForAlbum(albums.get('c1'), 'auto', true);
      assert.ok(toasts.includes('Failed to load tracks'));

      // triggerCarouselAnimation(null)
      ctrl.triggerCarouselAnimation(null, 'next');

      // Queue skipping + pendingQueue splice on handlePerEntryRefresh + promise catch in pumpLookupQueue
      const resolvers = [];
      mods.coverResolver.tryMusicBrainzCovers = (it) => {
        if (it.id === 'c2') {
          return Promise.reject(new Error('mb err'));
        }
        return new Promise((resolve) => resolvers.push(resolve));
      };
      // c1 is already cached in state.coverCache -> clear c1 cache temporarily or test queue for c2/c3/c4/cached
      delete state.coverCache.c1;
      ctrl.enqueueCoverLookup('c1', false);
      ctrl.enqueueCoverLookup('c2', false);
      ctrl.enqueueCoverLookup('c3', false);
      ctrl.enqueueCoverLookup('c4', false);
      ctrl.enqueueCoverLookup('missing', false);

      // c4 is queued behind 3 active workers -> refreshing c4 splices it out of pendingQueue
      const refreshP = ctrl.handlePerEntryRefresh('c4', true);
      await ctrl.handlePerEntryRefresh('missing', true);
      while (resolvers.length > 0) {
        resolvers.shift()([]);
        await new Promise((r) => setTimeout(r, 5));
      }
      await refreshP;

      // attachImageErrorHandlers(null) fallback to document & entry without selectedIndex
      state.coverCache.c1 = { variants: [{ url: 'https://bad', label: 'Bad' }] };
      const imgStub = { getAttribute: () => 'c1', onerror: null };
      mockDoc._fallbackImgs = [imgStub];
      ctrl.attachImageErrorHandlers();
      imgStub.onerror();
      assert.equal(state.coverCache.c1.variants.length, 0);

      // bindTrackEditorEvents: input without track.disc and saveManualTracksBtn when key is empty
      ctrl.bindTrackEditorEvents();
      getEl('lbTrackEditorInput').value = 'Track A';
      await getEl('lbTrackEditorInput').dispatch('input');
      assert.equal(getEl('lbTrackEditorPreview').textContent, '1 track');

      activeItem = { id: 'no-key-item' };
      await getEl('saveManualTracksBtn').dispatch('click');
    });
  });

  it('covers js/app-sync.js config fallbacks, paused guards, and helper branches', async () => {
    const els = new Map();
    const getEl = (id) => {
      if (id === 'ownedSheetAutoSyncHint' && mockDoc._hideHint) return null;
      if (!els.has(id)) els.set(id, createEventTargetStub());
      return els.get(id);
    };
    const mockDoc = {
      _hideHint: false,
      visibilityState: 'visible',
      getElementById: (id) => getEl(id),
      addEventListener: () => {}
    };

    const storageMap = new Map();
    const storageStub = {
      get: (k) => storageMap.get(k) || null,
      set: (k, v) => storageMap.set(k, v)
    };
    const syncMetaStore = new Map();
    const toasts = [];
    let pushBehavior = { ok: false, paused: true, resetsAt: '2026-12-07T00:00:00Z' };
    let ownedSheetBehavior = { ok: false, paused: true, resetsAt: '2026-12-07T00:00:00Z' };
    let pushCalls = 0;

    const mods = {
      storage: storageStub,
      db: {
        getSyncMeta: async (k) => syncMetaStore.get(k) || null,
        putSyncMeta: async (k, v) => syncMetaStore.set(k, v)
      },
      sync: {
        resolveSyncApiUrl: () => 'https://sync.example',
        captureAuthTokenFromHash: () => null,
        getAuthSession: () => ({ token: 'jwt', user: { login: 'tester' } }),
        clearAuthSession: () => {},
        markPrefixUpdated: () => {},
        buildLocalSyncPayload: () => ({ updatedAt: 100, catalogs: {} }),
        pushCloudState: async () => {
          pushCalls++;
          return pushBehavior;
        },
        pushOwnedSheetSync: async () => ownedSheetBehavior,
        syncOwnedCollection: async () => ({ ok: true, pulledCount: 0, pushedCount: 0, conflictCount: 0 }),
        writeOwnedSheetPrefs: () => {}
      },
      sheetAdapter: {
        isGoogleSheetCsvUrl: (u) => String(u).includes('docs.google.com')
      }
    };

    const ctrl = appSyncMod.createAppSyncController({
      getModules: () => mods,
      getCatalogSyncContext: () => ({
        activeCatalogUrl: 'https://docs.google.com/spreadsheets/d/s1/edit',
        activeStoragePrefix: 'cd_hunt_test_00001111',
        hasLoadedCatalog: false,
        state: { acquiredMap: {} },
        catalogMeta: null,
        albums: []
      }),
      isCollectionMode: () => false,
      getActiveWritableGoogleSheetUrl: () => 'https://docs.google.com/spreadsheets/d/s1/edit#gid=0',
      hydrateOwnedFromDb: async () => {},
      isCatalogIndex: () => false,
      applyCatalogIndex: () => {},
      getSheetSyncSecondTabSupported: () => true,
      setSheetSyncSecondTabSupported: () => {},
      loadSheetSyncBotInfo: async () => {},
      copyText: () => {},
      showToast: (m) => toasts.push(m)
    });

    const mockWindow = {
      location: { href: 'https://app.example/', search: '', hash: '' },
      history: { replaceState: () => {} },
      addEventListener: () => {}
    };

    await withPatchedGlobals(
      {
        document: mockDoc,
        window: mockWindow,
        DiskCrate: undefined,
        CDHunt: undefined,
        fetch: async () => { throw new Error('offline'); }
      },
      async () => {
        // Unauthenticated early return
        await ctrl.flushCloudPush();
        assert.equal(pushCalls, 0);

        // initAuthSession when global DiskCrate/CDHunt are absent
        ctrl.initAuthSession();
        ctrl.updateSyncUI('');
        assert.equal(els.get('syncStatusPill').textContent, '@tester');

        // getSyncDebounceMs branches: undefined global ns, CDHunt fallback, invalid negative ms
        ctrl.scheduleCloudPush();
        globalThis.CDHunt = { config: { syncDebounceMs: 5 } };
        ctrl.scheduleCloudPush();
        globalThis.DiskCrate = { config: { syncDebounceMs: -10 } };
        ctrl.scheduleCloudPush();
        ctrl.flushPendingCloudPush();
        await new Promise((r) => setTimeout(r, 10));
        assert.ok(pushCalls >= 1);

        // Now syncPausedUntil is set -> flushCloudPush hits paused guard, and syncCollectionNow hits paused guards
        await ctrl.flushCloudPush();
        assert.equal(els.get('syncStatusPill').textContent, '@tester · Paused until 00:00 UTC');

        const pausedQuiet = await ctrl.syncCollectionNow({ quietOnIdle: true });
        assert.equal(pausedQuiet.paused, true);
        const pausedLoud = await ctrl.syncCollectionNow({ quietOnIdle: false });
        assert.equal(pausedLoud.paused, true);

        // Clear pause via internal signout to test offline guard in syncCollectionNow & paused branch in autoSyncOwnedSheetNow
        ctrl.bindAuthAndLifecycleEvents();
        await els.get('githubSignOutBtn').dispatch('click');
        const offlineRes = await ctrl.syncCollectionNow();
        assert.equal(offlineRes.offline, true);

        // Re-init auth for autoSyncOwnedSheetNow paused branch
        ctrl.initAuthSession();
        const autoRes = await ctrl.autoSyncOwnedSheetNow();
        assert.equal(autoRes.paused, true);

        // Helpers: renderOwnedSheetAutoSyncHint without DOM el, persistOwnedSheetPrefs(null), isSameGoogleSheetTab, setters, tryLoadUserMetadataRepo
        mockDoc._hideHint = true;
        ctrl.renderOwnedSheetAutoSyncHint();
        mockDoc._hideHint = false;

        await ctrl.persistOwnedSheetPrefs(null, true, false);
        assert.equal(ctrl.getOwnedSheetUrl(), '');
        ctrl.setOwnedSheetUrl(null);
        ctrl.setOwnedSheetLastStatus(null);

        assert.equal(ctrl.isSameGoogleSheetTab('', 'https://docs.google.com/spreadsheets/d/s1/edit'), false);
        assert.equal(
          ctrl.isSameGoogleSheetTab(
            'https://docs.google.com/spreadsheets/d/s1/edit',
            'https://docs.google.com/spreadsheets/d/s1/edit#gid=0'
          ),
          true
        );
        assert.equal(
          ctrl.isSameGoogleSheetTab(
            'https://docs.google.com/spreadsheets/d/s1/edit#gid=1',
            'https://docs.google.com/spreadsheets/d/s1/edit#gid=2'
          ),
          false
        );

        assert.equal(await ctrl.tryLoadUserMetadataRepo(''), false);
        assert.equal(await ctrl.tryLoadUserMetadataRepo('alice'), false);

        // Offline badge & reconnect auto-flush (#4):
        // Reset previous pause state cleanly, then simulate navigator.onLine = false
        await els.get('githubSignOutBtn').dispatch('click');
        ctrl.initAuthSession();
        const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        let navOnline = false;
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          get: () => ({ onLine: navOnline })
        });
        try {
          ctrl.handleOfflineEvent();
          assert.equal(els.get('offlineBadge').classList.contains('hidden'), false);
          assert.equal(await ctrl.handleOnlineEvent(), undefined);

          pushBehavior = { ok: false, offline: true };
          let colSyncCalls = 0;
          let colSyncBehavior = { ok: false, offline: true };
          mods.sync.syncOwnedCollection = async () => {
            colSyncCalls++;
            return colSyncBehavior;
          };

          await ctrl.flushCloudPush();
          await ctrl.syncCollectionNow();

          // Come back online -> handleOnlineEvent clears #offlineBadge and flushes pending Hunt & Collection sync
          navOnline = true;
          pushBehavior = { ok: true, shareUrl: 'https://sync.example/api/share/s1' };
          colSyncBehavior = { ok: true, pulledCount: 0, pushedCount: 0, conflictCount: 0 };
          const beforePushCalls = pushCalls;
          const beforeColCalls = colSyncCalls;
          await ctrl.handleOnlineEvent();
          assert.equal(els.get('offlineBadge').classList.contains('hidden'), true);
          assert.equal(pushCalls, beforePushCalls + 1);
          assert.equal(colSyncCalls, beforeColCalls + 1);
          assert.equal(els.get('syncStatusPill').textContent, '@tester · Synced');
        } finally {
          if (origDesc) Object.defineProperty(globalThis, 'navigator', origDesc);
          else delete globalThis.navigator;
        }
      }
    );
  });

  it('covers js/scanner-bridge.js lookup fallbacks, cover matching, and open options', async () => {
    let ownedReleases = [
      null,
      { id: 'o-no-cat', artist: 'Owned Artist', title: 'Owned Album', mbid: 'mbid-owned', mbEditions: [null, { catNo: 'CAT-ED-1' }] },
      { id: 'o-bc', artist: 'BC Artist', title: 'BC Album', catNo: 'BC-100', barcode: '4900000000100' }
    ];
    let albums = [
      null,
      { id: 'h-no-cat', artist: 'Hunt Artist', title: 'Hunt Album', mbid: 'mbid-hunt' },
      { id: 'h-blank', artist: 'Blank', title: 'Blank', catNo: '   ', mbEditions: [{ catno: '   ' }] },
      { id: 'h-cov', artist: 'Cov', title: 'Cov', barcode: '4900000000200' }
    ];
    const state = {
      acquiredMap: {},
      coverCache: {
        'h-cov': { variants: [{ url: 'https://img/hcov.jpg' }], selectedIndex: 0 }
      }
    };
    const collectionCoverCache = {};
    let appMode = 'hunt';
    const openedForms = [];
    const mods = {
      collectionMod: null,
      db: {
        putOwnedReleasesBatch: async () => null
      },
      trackResolver: {}
    };

    const bridge = scannerBridgeMod.createScannerBridge({
      getModules: () => mods,
      getAlbums: () => albums,
      getOwnedReleases: () => ownedReleases,
      getOwnedAllReleases: () => ownedReleases.filter(Boolean),
      getOwnedDisplayItems: () => [{ id: 'o-no-cat', artist: 'Owned Artist', title: 'Owned Album' }],
      getState: () => state,
      getCollectionCoverCache: () => collectionCoverCache,
      getAppMode: () => appMode,
      isCollectionMode: () => appMode === 'collection',
      setAppMode: (m) => { appMode = m; },
      findOwnedById: (id) => ownedReleases.find((r) => r && r.id === id) || null,
      toggleAcquired: (id) => { state.acquiredMap[id] = !state.acquiredMap[id]; },
      getEffectiveTracksInfo: () => null,
      resolveCoverForAlbum: async () => [{ url: 'https://img/resolved.jpg' }],
      upsertLocalOwnedState: async () => {},
      readHuntAdditions: () => [],
      saveHuntAdditions: () => {},
      ensureCategoryPresent: () => {},
      renderCategoryPills: () => {},
      renderAll: () => {},
      scheduleCloudPush: () => {},
      scheduleCollectionSync: () => {},
      getActiveWritableGoogleSheetUrl: () => '',
      getSyncContext: () => ({}),
      openReleaseFormModal: (draft, heading) => openedForms.push({ draft, heading }),
      jumpToItem: () => {},
      showToast: () => {},
      getLocation: () => ({ search: '', href: 'https://app.example/' }),
      getConfig: () => ({}),
      getSelectedCacheVariantUrl: (entry) => (entry && entry.variants && entry.variants[0] ? entry.variants[0].url : '')
    });

    // lookupCodeLocally & lookupCandidateLocally without collectionMod
    assert.equal(bridge.lookupCodeLocally('CAT-ED-1').status, 'owned');
    assert.equal(bridge.lookupCandidateLocally(null, '123').status, 'unknown');
    assert.equal(bridge.lookupCandidateLocally({ catNos: ['MISSING-1'], mbid: 'mbid-owned' }, '4900000000111').status, 'owned');

    // Hunt MBID match + recordLearnedBarcode with empty scannedCode and hunt item lacking regCatNo
    const huntMbidNoCode = bridge.lookupCandidateLocally({ mbid: 'mbid-hunt' }, '');
    assert.equal(huntMbidNoCode.status, 'hunt');
    const huntMbidBc = bridge.lookupCandidateLocally({ mbid: 'mbid-hunt' }, '4900000000222');
    assert.equal(huntMbidBc.status, 'hunt');
    assert.equal(bridge.lookupCodeLocally('4900000000222').status, 'hunt');

    // collectionMod with normalizeTextKey but WITHOUT stripTrailingParens (covers `strip` fallback fn)
    mods.collectionMod = {
      normalizeCatNo: (s) => String(s || '').trim().toUpperCase(),
      normalizeTextKey: (s) => String(s || '').toLowerCase().replace(/\s+/g, ''),
      extractItemCatCodes: () => [],
      generateReleaseId: (cat) => 'own-' + String(cat).toLowerCase(),
      createOwnedRelease: (d) => d,
      ownedToDisplayItem: (r) => r
    };
    assert.equal(bridge.lookupCandidateLocally({ artist: 'Owned Artist', title: 'Owned Album' }, '').status, 'owned');
    assert.equal(bridge.lookupCandidateLocally({ barcode: '4999' }, '').code, '4999');
    assert.equal(bridge.lookupCandidateLocally({ catNo: 'Z-9' }, '').code, 'Z-9');
    assert.equal(bridge.lookupCandidateLocally({}, '').code, '');

    // getLocalCoverUrl with recordsMatchByMeta without normalizeCatNo -> fallback `normCatFn` + barcode & catNo match
    const savedNormCat = mods.collectionMod.normalizeCatNo;
    mods.collectionMod.normalizeCatNo = undefined;
    ownedReleases.push({ id: 'o-match-bc', barcode: '4900000000200' });
    assert.equal(bridge.getLocalCoverUrl('owned', 'o-match-bc'), 'https://img/hcov.jpg');
    ownedReleases.push({ id: 'o-match-cat', catNo: 'CAT-COV-1' });
    albums.push({ id: 'h-cov-cat', regCatNo: 'cat-cov-1' });
    state.coverCache['h-cov-cat'] = { variants: [{ url: 'https://img/hcat.jpg' }], selectedIndex: 0 };
    assert.equal(bridge.getLocalCoverUrl('owned', 'o-match-cat'), 'https://img/hcat.jpg');
    mods.collectionMod.normalizeCatNo = savedNormCat;

    // commitScannedBatch when db.putOwnedReleasesBatch returns null + quickAddReleaseFromScanner + foundAndAddHuntItem
    const qaOk = await bridge.quickAddReleaseFromScanner({ coverUrl: 'https://img/cand.jpg' }, 'SCAN-OK');
    assert.equal(qaOk.ok, true);
    const huntFound = await bridge.foundAndAddHuntItem('h-no-cat', { catNo: 'F-1' }, '');
    assert.equal(huntFound.ok, true);

    // Trigger failure paths for quickAddReleaseFromScanner & foundAndAddHuntItem when db lacks putOwnedReleasesBatch
    const origPutBatch = mods.db.putOwnedReleasesBatch;
    mods.db.putOwnedReleasesBatch = null;
    assert.equal((await bridge.quickAddReleaseFromScanner({}, 'X')).ok, false);
    assert.equal((await bridge.foundAndAddHuntItem('h-no-cat', {}, '')).ok, false);
    mods.db.putOwnedReleasesBatch = origPutBatch;

    // addScannedItemToHunt with punctuation-only catNo -> slugBase falls back to 'item'
    const addedHunt = await bridge.addScannedItemToHunt({ catNo: '---', artist: 'S', title: 'T' }, '');
    assert.equal(addedHunt.ok, true);
    assert.equal(addedHunt.hunt.id, 'hunt-scan-item');

    // resolveCoverForScanner & getIndexableCovers
    assert.equal(await bridge.resolveCoverForScanner('hunt', 'h-no-cat'), 'https://img/resolved.jpg');
    const idxSnap = bridge.getIndexableCovers();
    assert.ok(idxSnap.covers.some((c) => c.variantLabel === 'Jacket'));

    // buildOpenOptions callbacks (including lookupReleaseOnline, lookupExternalRelease, lookupLocalItemById, etc.)
    const opts = bridge.buildOpenOptions({ scannerManager: null });
    assert.deepEqual(await opts.lookupReleaseOnline('CAT-1'), []);
    assert.deepEqual(await opts.lookupExternalRelease({ kind: 'title', query: 'X' }), []);
    mods.trackResolver = {
      lookupReleaseCandidates: async () => [{ catNo: 'MB-1' }],
      lookupExternalReleaseReference: async () => [{ catNo: 'EXT-1' }]
    };
    assert.equal((await opts.lookupReleaseOnline('CAT-1')).length, 1);
    assert.equal((await opts.lookupExternalRelease({ kind: 'title', query: 'X' })).length, 1);

    opts.openAddReleaseWithCover({ title: 'T' }, 'C-1', 'data:image/png;base64,AA');
    opts.openAddReleaseWithCandidate({ title: 'T2' }, 'C-2');
    opts.openAddReleaseWithCode('C-3');
    assert.equal(openedForms.length, 3);
    assert.equal(appMode, 'collection');

    assert.equal(opts.lookupLocalItemById('owned', 'o-no-cat').status, 'owned');
    assert.equal(opts.lookupLocalItemById('owned', 'missing').status, 'unknown');
    assert.equal(opts.lookupLocalItemById('hunt', 'h-no-cat').status, 'hunt');
    assert.equal(opts.lookupLocalItemById('hunt', 'missing').status, 'unknown');
    assert.equal(opts.onMarkHuntAcquired(''), false);
    assert.equal(opts.onMarkHuntAcquired('h-no-cat'), true);
  });

  it('covers js/scanner-cover-flow.js error paths, Image onerror, Lens fallbacks, and storage guards', async () => {
    const els = new Map();
    const getEl = (id) => (els.has(id) ? els.get(id) : null);
    let scanMode = 'cover';
    let online = false;
    const coverStatuses = [];
    const lensHints = [];
    const savedEntries = [];

    let snapshotMode = 'no-covers';
    let ctx = {
      db: {
        getAllScannerCoverEntries: async () => [],
        putScannerCoverEntry: async (e) => savedEntries.push(e)
      },
      getIndexableCovers: () => {
        if (snapshotMode === 'no-covers') return { totalReleases: 0 };
        if (snapshotMode === 'with-entry') {
          return {
            totalReleases: 1,
            covers: [
              { entryKey: 'hunt:h1|u1', scope: 'hunt', itemId: 'h1', coverUrl: 'https://ex.com/a.jpg' }
            ],
            missingReleases: []
          };
        }
        return { totalReleases: 0, covers: [] };
      },
      sessionStorageImpl: {
        getItem: () => 'null',
        setItem: () => { throw new Error('quota'); },
        removeItem: () => {}
      },
      fetchImpl: async () => { throw new Error('network down'); }
    };

    const mockRoot = {
      File: function MockFile(parts, name, opts) {
        this.parts = parts;
        this.name = name;
        this.type = opts.type;
      },
      URL: {
        createObjectURL: () => 'blob:mock',
        revokeObjectURL: () => {}
      },
      open: () => {},
      navigator: null
    };

    let rankResult = { topMatches: [], confidence: 'low', needsMultiCrop: false };
    const coverFlow = scannerCoverFlowMod.createScannerCoverFlow({
      root: mockRoot,
      getEl,
      getContext: () => ctx,
      getDomMod: () => ({ buildCoverCandidatesHtml: () => '' }),
      getDecodersMod: () => ({
        rankCoverMatches: () => rankResult,
        encodeInt8Base64: (v) => String(v),
        parseExternalReleaseInput: (raw) => (raw ? { kind: 'text', query: raw } : { kind: 'empty' })
      }),
      normalizeCode: (c) => ({ code: c }),
      isNavigatorOnline: () => online,
      triggerScanFeedback: () => {},
      setReticleState: () => {},
      setCoverStatus: (msg, isErr) => coverStatuses.push({ msg, isErr }),
      setLensHint: (msg) => lensHints.push(msg),
      setCoverViewfinderCollapsed: () => {},
      computeViewfinderVisibleBox: () => ({ vw: 256, vh: 256, visX: 0, visY: 0, visW: 256, visH: 256 }),
      getScanMode: () => scanMode,
      isWorkerCoverReady: () => true,
      initCoverInWorkerFromCache: async () => {},
      requestCoverEmbed: async () => ({ vectors: { full: [1], right80: [2], top75: [3] }, ms: 1 }),
      hud: {
        showResolvedMatch: () => {},
        handleDetectedCode: () => {},
        startExternalLookup: () => 1,
        renderOnlineCandidatesIntoHud: () => {}
      }
    });

    const mockDoc = {
      createElement: (tag) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              fillRect() {},
              drawImage() {},
              getImageData: () => ({ data: new Uint8ClampedArray(256 * 256 * 4) })
            })
          };
        }
        return { href: '', download: '', click() {} };
      }
    };

    function FailImage() {
      setTimeout(() => { if (this.onerror) this.onerror(); }, 0);
    }
    function OkImage() {
      setTimeout(() => { if (this.onload) this.onload(); }, 0);
    }

    await withPatchedGlobals({ document: mockDoc, Image: FailImage }, async () => {
      // saveCoverLensDraft when setItem throws + readCoverLensDraft returning 'null'
      coverFlow.setCapturedDataUrl('data:image/jpeg;base64,AA==');
      coverFlow.saveCoverLensDraft();
      assert.equal(coverFlow.readCoverLensDraft(), null);

      // renderCoverResults when scannerCoverResultsBox missing
      coverFlow.renderCoverResults('summary', []);

      // syncCoverIndex with snapshot.covers omitted
      await coverFlow.syncCoverIndex({ resolveMissing: false });

      // syncCoverIndex with fetch throwing -> rasterizeCoverUrlToRgba catch branch
      snapshotMode = 'with-entry';
      ctx.globalObj = { Image: FailImage, URL: mockRoot.URL };
      const fetchErrRes = await coverFlow.syncCoverIndex({ resolveMissing: false });
      assert.equal(fetchErrRes.failed, 1);

      // syncCoverIndex with fetch OK, globalObj omitted (uses deps.root.Image = FailImage) -> Image onerror
      ctx.globalObj = null;
      mockRoot.Image = FailImage;
      ctx.fetchImpl = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      const imgErrRes = await coverFlow.syncCoverIndex({ resolveMissing: false });
      assert.equal(imgErrRes.failed, 1);
      delete mockRoot.Image;

      // Now OkImage succeeds with entry missing optional metadata fields
      ctx.globalObj = {
        Image: OkImage,
        URL: mockRoot.URL
      };
      const okSyncRes = await coverFlow.syncCoverIndex({ resolveMissing: false });
      assert.equal(okSyncRes.indexed, 1);
      assert.equal(savedEntries[0].title, '');

      // handleSnapCover with no match found
      ctx.captureCoverFrame = async () => ({
        width: 256,
        height: 256,
        data: new Uint8ClampedArray(256 * 256 * 4),
        dataUrl: 'data:image/jpeg;base64,AA=='
      });
      els.set('scannerCoverResultsBox', createEventTargetStub());
      const snapRes = await coverFlow.handleSnapCover();
      assert.equal(snapRes.ok, true);
      assert.ok(els.get('scannerCoverResultsBox'));

      // handleShareToLens: invalid data URL without comma + hidden resultsBox in 'cover' mode + desktop fallback
      coverFlow.setCapturedDataUrl('not-a-data-url');
      els.get('scannerCoverResultsBox').classList.add('hidden');
      const badShare = await coverFlow.handleShareToLens();
      assert.equal(badShare.method, 'desktop-fallback');

      // handleShareToLens desktop fallback with valid data URL & omitted ctx.globalObj/navigatorImpl
      coverFlow.setCapturedDataUrl('data:image/jpeg;base64,SGVsbG8=');
      ctx.globalObj = undefined;
      ctx.navigatorImpl = undefined;
      const goodShare = await coverFlow.handleShareToLens();
      assert.equal(goodShare.method, 'desktop-fallback');

      // handleLensPasteLookup when scannerLensInput missing -> 'empty'
      assert.equal((await coverFlow.handleLensPasteLookup()).kind, 'empty');
      coverFlow.setCapturedDataUrl(null);
      assert.equal(coverFlow.getCapturedDataUrl(), '');
    });
  });

  it('covers js/app-collection-modals.js fallbacks and missing-DOM guards', async () => {
    const els = new Map();
    const skippedIds = new Set();
    const getEl = (id) => {
      if (skippedIds.has(id)) return null;
      if (!els.has(id)) els.set(id, createEventTargetStub());
      return els.get(id);
    };
    const mockDoc = {
      getElementById: (id) => getEl(id),
      createElement: () => ({ click() {}, href: '', download: '' }),
      body: { appendChild() {}, removeChild() {} }
    };

    const toasts = [];
    let collectionCat = 'All';
    const ownedMap = new Map([
      [
        'own-1',
        {
          id: 'own-1',
          artist: 'Artist 1',
          title: 'Title 1',
          category: 'OST',
          catNo: 'CAT-1',
          customCovers: { variants: [null, { url: 'data:image/jpeg;base64,AA' }, { url: 'https://keep.example/a.jpg' }] }
        }
      ]
    ]);
    let albums = [{ id: 'h-1', artist: 'A', title: 'T', regCatNo: 'H-1' }];
    let activeItem = albums[0];
    let ownedIndex = { byCatNo: new Map() };

    const mods = {
      db: {
        putOwnedRelease: async () => null,
        putOwnedReleasesBatch: async () => null
      },
      trackResolver: {
        formatTracklistForEdit: (tracks) => tracks.map((t) => t.title).join('\n'),
        parseTracklistText: (val) => (String(val).trim() ? [{ title: 'Parsed Track' }] : []),
        deriveTrackReleaseKey: () => 'catno:CAT-1',
        lookupReleaseCandidates: async () => [{ artist: 'MB Art', title: 'MB Title', tracks: [{ title: 'T1' }] }]
      },
      sync: {
        pushOwnedSheetSync: async () => ({ ok: true, createdTab: true, writtenRows: 1 })
      },
      sheetAdapter: {
        isGoogleSheetCsvUrl: (u) => String(u).includes('docs.google.com')
      },
      collectionMod: {
        normalizeCatNo: (s) => String(s || '').trim().toUpperCase(),
        ownedToDisplayItem: (r) => r,
        generateReleaseId: () => 'own-new',
        createOwnedRelease: (d) => d,
        graduateHuntItemToOwned: (h) => ({ id: 'own-grad', artist: h.artist, title: h.title, catNo: h.regCatNo }),
        crossReferenceHuntItem: () => ({ status: 'none' }),
        exportCollectionJson: (list) => ({ schemaVersion: 1, items: list })
      },
      coverResolver: { escapeHTML: (s) => String(s) }
    };

    const ctrl = appCollectionModalsMod.createCollectionModalsController({
      getModules: () => mods,
      normalizeCatalogUrl: (u) => u,
      getAlbums: () => albums,
      getState: () => ({ acquiredMap: { 'h-1': true }, coverCache: {} }),
      isCollectionMode: () => false,
      getCollectionCategory: () => collectionCat,
      getOwnedAllReleases: () => Array.from(ownedMap.values()),
      getOwnedReleases: () => Array.from(ownedMap.values()),
      getOwnedIndex: () => ownedIndex,
      findOwnedById: (id) => ownedMap.get(id) || null,
      getActiveLightboxItem: () => activeItem,
      getActiveVariant: () => null,
      getEffectiveTracksInfo: () => ({ tracks: [] }),
      getSelectedCacheVariantUrl: () => '',
      setManualTracksEntry: () => {},
      upsertLocalOwnedState: async (r) => { ownedMap.set(r.id, r); },
      hydrateOwnedFromDb: async () => {},
      softDeleteOwnedRelease: async () => {},
      renderCategoryPills: () => {},
      renderAll: () => {},
      renderLightbox: () => {},
      getActiveWritableGoogleSheetUrl: () => 'https://docs.google.com/spreadsheets/d/s1/edit',
      renderSheetSyncBotBanner: () => {},
      getSheetSyncBotInfo: () => ({ sheetSyncBotEmail: 'bot@example.com', sheetSyncOwnedSecondTabSupported: true }),
      loadSheetSyncBotInfo: async () => {},
      setSheetSyncSecondTabSupported: () => {},
      copyText: () => {},
      showToast: (m) => toasts.push(m),
      syncController: {
        getOwnedSheetUrl: () => '',
        getSyncSession: () => ({ token: 'tok', user: { login: 'u' } }),
        getSyncShareUrl: () => '',
        getSyncApiUrl: () => 'https://sync.example',
        isAutoSyncOwnedSheet: () => true,
        isSameGoogleSheetTab: () => false,
        setOwnedSheetLastStatus: () => {},
        renderOwnedSheetAutoSyncHint: () => {},
        persistOwnedSheetPrefs: async () => {},
        syncCollectionNow: async () => ({ ok: true }),
        scheduleCollectionSync: () => {}
      }
    });

    class MockFileReaderNonString {
      readAsDataURL() {
        this.result = new ArrayBuffer(8);
        if (this.onload) this.onload();
      }
    }
    class MockFileReaderString {
      readAsDataURL() {
        this.result = 'data:image/png;base64,AAAA';
        if (this.onload) this.onload();
      }
    }

    await withPatchedGlobals({ document: mockDoc, FileReader: MockFileReaderNonString, Image: undefined }, async () => {
      ctrl.bindEvents();

      // openReleaseFormModal with null + customCovers containing null variant entry
      ctrl.openReleaseFormModal(null);
      assert.equal(getEl('releaseFormHeading').textContent, 'Add Owned Release');
      ctrl.openReleaseFormModal(
        { customCovers: { variants: [null, { url: 'data:image/jpeg;base64,AA' }] } },
        'Custom Heading'
      );

      // openReleaseFormForEdit without collectionMod -> fallback owned.tracks
      const savedColMod = mods.collectionMod;
      mods.collectionMod = null;
      ctrl.openReleaseFormForEdit('own-1');
      mods.collectionMod = savedColMod;

      // batchGraduateBtn without collectionMod
      mods.collectionMod = null;
      await getEl('batchGraduateBtn').dispatch('click');
      mods.collectionMod = savedColMod;

      // batchGraduateBtn without ownedIndex and db returning null
      ownedIndex = null;
      await getEl('batchGraduateBtn').dispatch('click');
      assert.ok(toasts.some((t) => t.includes('Added 1 release')));

      // lbGraduateBtn with getActiveVariant returning null
      await getEl('lbGraduateBtn').dispatch('click');

      // rfTracksInput with track missing .disc
      getEl('rfTracksInput').value = '01. Track';
      await getEl('rfTracksInput').dispatch('input');
      assert.equal(getEl('rfTracksPreview').textContent, '1 track');

      // rfCoverFileInput with non-string FileReader result, then missing Image ctor
      getEl('rfCoverFileInput').files = [{ name: 'a.png' }];
      await getEl('rfCoverFileInput').dispatch('change');
      assert.ok(toasts.includes('Unable to read image file'));

      globalThis.FileReader = MockFileReaderString;
      await getEl('rfCoverFileInput').dispatch('change');

      // Lookup candidate with tracks & missing trackSource
      getEl('releaseLookupInput').value = 'CAT-1';
      await getEl('releaseLookupBtn').dispatch('click');
      await getEl('releaseLookupResults').dispatch('click', {
        target: { closest: () => ({ getAttribute: () => '0' }) }
      });

      // saveReleaseFormBtn with rfCoverRemoved = true and null variant in customCovers
      ctrl.openReleaseFormForEdit('own-1');
      await getEl('rfClearCoverBtn').dispatch('click');
      await getEl('saveReleaseFormBtn').dispatch('click');

      // saveReleaseFormBtn with rfDraftCapturedCoverUrl & null entry in existingOwned.customCovers.variants & db returning null
      ctrl.openReleaseFormForEdit('own-1');
      await getEl('rfCoverFileInput').dispatch('change');
      await getEl('saveReleaseFormBtn').dispatch('click');

      // Missing DOM element branches for backup/sheet modals
      skippedIds.add('collectionBackupTextarea');
      await getEl('downloadCollectionJsonBtn').dispatch('click');
      skippedIds.delete('collectionBackupTextarea');

      skippedIds.add('ownedSheetUrlInput');
      await getEl('importOwnedSheetBtn').dispatch('click');
      await getEl('pushOwnedSheetBtn').dispatch('click');
      assert.ok(toasts.some((t) => t.includes('Created "Owned Collection" tab')));

      // Replace All arming & resetReplaceArm on textarea input / invalid JSON / close modal
      mods.collectionMod.planCollectionJsonImport = (parsed) => {
        if (parsed && parsed.bad) return { ok: false, errors: ['Bad schema'] };
        return { ok: true, toUpsert: [], addedCount: 1, updatedCount: 0, deletedCount: 2 };
      };
      getEl('collectionBackupTextarea').value = '{not json';
      await getEl('importCollectionReplaceBtn').dispatch('click');
      assert.ok(toasts.includes('Invalid JSON format'));
      getEl('collectionBackupTextarea').value = '{"bad":true}';
      await getEl('importCollectionReplaceBtn').dispatch('click');
      assert.ok(toasts.some((t) => t.includes('Validation failed: Bad schema')));
      getEl('collectionBackupTextarea').value = '{"schemaVersion":1,"items":[]}';
      await getEl('importCollectionReplaceBtn').dispatch('click');
      assert.ok(getEl('importCollectionReplaceBtn').textContent.includes('Confirm Replace (1 new / 2 removed)?'));
      await getEl('collectionBackupTextarea').dispatch('input');
      assert.equal(getEl('importCollectionReplaceBtn').textContent, 'Replace All');
      await getEl('importCollectionReplaceBtn').dispatch('click');
      assert.ok(getEl('importCollectionReplaceBtn').textContent.includes('Confirm Replace'));
      await getEl('closeCollectionBackupBtn').dispatch('click');
      assert.equal(getEl('importCollectionReplaceBtn').textContent, 'Replace All');
    });
  });

  it('covers js/app-render.js sorting modes, price/priority parsers, and renderSortControl', async () => {
    assert.equal(appRenderMod.normalizeSortMode('artist-asc', 'hunt'), 'artist-asc');
    assert.equal(appRenderMod.normalizeSortMode('recent', 'hunt'), 'default');
    assert.equal(appRenderMod.normalizeSortMode('recent', 'collection'), 'recent');
    assert.equal(appRenderMod.normalizeSortMode('bogus', 'collection'), 'default');

    assert.equal(appRenderMod.parseSortablePrice('¥1,250'), 1250);
    assert.equal(appRenderMod.parseSortablePrice('—'), Infinity);
    assert.equal(appRenderMod.parseSortablePrice(null), Infinity);

    assert.deepEqual(appRenderMod.sortItemsForMode(null, 'artist-asc', 'hunt'), []);

    const huntSample = [
      { id: '1', priority: 'Low', artist: 'Zed', title: 'Beta', regCatNo: 'ZZ-2' },
      { id: '2', priority: 'High', artist: '', artistJa: 'あいう', title: 'Alpha', regCatNo: 'AA-1' },
      { id: '3', priority: 'Medium', artist: 'Mid', title: '', titleJa: 'Gamma', regCatNo: '' },
      { id: '4', priority: 'Other', artist: 'Other', title: 'Delta', catNo: 'CC-3' },
      null
    ];
    assert.equal(appRenderMod.sortItemsForMode(huntSample, 'default', 'hunt').length, 5);
    const byPriority = appRenderMod.sortItemsForMode(huntSample, 'priority', 'hunt');
    assert.equal(byPriority[0].id, '2');
    assert.equal(byPriority[1].id, '3');
    assert.equal(byPriority[2].id, '1');
    assert.equal(byPriority[3].id, '4');
    assert.equal(byPriority[4], null);

    const byArtist = appRenderMod.sortItemsForMode(huntSample.slice(0, 4), 'artist-asc', 'hunt');
    assert.equal(byArtist[0].id, '3');
    const byTitle = appRenderMod.sortItemsForMode(huntSample.slice(0, 4), 'title-asc', 'hunt');
    assert.equal(byTitle[0].id, '2');
    const byCat = appRenderMod.sortItemsForMode(huntSample.slice(0, 4), 'catno-asc', 'hunt');
    assert.equal(byCat[0].id, '2');
    assert.equal(byCat[3].id, '3');

    const colSample = [
      { id: 'c1', artist: 'B', title: 'T2', catNo: 'B-2', createdAt: 100, purchaseDate: '2026-01-10', purchasePrice: '¥1,500' },
      { id: 'c2', artist: 'A', title: 'T1', catNo: 'A-1', clientUpdatedAt: 300, purchaseDate: '', price: '—' },
      { id: 'c3', artist: 'C', title: 'T3', catNo: 'C-3', createdAt: 200, purchaseDate: '2026-05-01', purchasePrice: '¥800' }
    ];
    assert.deepEqual(appRenderMod.sortItemsForMode(colSample, 'recent', 'collection').map((x) => x.id), ['c2', 'c3', 'c1']);
    assert.deepEqual(appRenderMod.sortItemsForMode(colSample, 'purchase-date-desc', 'collection').map((x) => x.id), ['c3', 'c1', 'c2']);
    assert.deepEqual(appRenderMod.sortItemsForMode(colSample, 'price-asc', 'collection').map((x) => x.id), ['c3', 'c1', 'c2']);

    const mockSelect = createEventTargetStub();
    await withPatchedGlobals({ document: { getElementById: (id) => (id === 'sortSelect' ? mockSelect : null) } }, async () => {
      appRenderMod.renderSortControl('collection', 'price-asc');
      assert.equal(mockSelect.value, 'price-asc');
      assert.ok(mockSelect.innerHTML.includes('Price (Low → High)'));
    });
    await withPatchedGlobals({ document: { getElementById: () => null } }, async () => {
      appRenderMod.renderSortControl('hunt', 'default');
    });
  });

  it('covers js/theme-init.js bootstrap paths and js/app-render.js modal focus helpers', async () => {
    const themeInitPath = path.join(__dirname, '..', 'js', 'theme-init.js');
    const themeInitSrc = fs.readFileSync(themeInitPath, 'utf8');

    function runThemeInit({ savedTheme = null, lightOs = false, includeMeta = true, throwStorage = false } = {}) {
      const attrs = {};
      const metaAttrs = {};
      const sandbox = {
        localStorage: {
          getItem() {
            if (throwStorage) throw new Error('blocked');
            return savedTheme;
          }
        },
        window: null,
        matchMedia: () => ({ matches: lightOs }),
        document: {
          documentElement: {
            setAttribute(k, v) { attrs[k] = v; }
          },
          getElementById(id) {
            if (!includeMeta || id !== 'themeColorMeta') return null;
            return { setAttribute(k, v) { metaAttrs[k] = v; } };
          }
        }
      };
      sandbox.window = sandbox;
      vm.runInNewContext(themeInitSrc, sandbox, { filename: themeInitPath });
      return { attrs, metaAttrs };
    }

    assert.deepEqual(runThemeInit({ savedTheme: 'washi-light' }), {
      attrs: { 'data-theme': 'washi-light', 'data-theme-pref': 'washi-light' },
      metaAttrs: { content: '#f6f3ec' }
    });
    assert.deepEqual(runThemeInit({ savedTheme: 'system', lightOs: true }), {
      attrs: { 'data-theme': 'washi-light', 'data-theme-pref': 'system' },
      metaAttrs: { content: '#f6f3ec' }
    });
    assert.deepEqual(runThemeInit({ savedTheme: 'system', lightOs: false }), {
      attrs: { 'data-theme': 'obi-dark', 'data-theme-pref': 'system' },
      metaAttrs: { content: '#11100f' }
    });
    assert.deepEqual(runThemeInit({ savedTheme: 'invalid', includeMeta: false }), {
      attrs: { 'data-theme': 'obi-dark', 'data-theme-pref': 'obi-dark' },
      metaAttrs: {}
    });
    assert.deepEqual(runThemeInit({ throwStorage: true }), {
      attrs: {},
      metaAttrs: {}
    });

    // Modal focus manager & visibility edge branches
    assert.equal(appRenderMod.isElementVisibleForFocus(null), false);
    assert.equal(appRenderMod.isElementVisibleForFocus({ disabled: true }), false);
    assert.deepEqual(appRenderMod.getFocusableElements(null), []);

    let focusedEl = null;
    const makeEl = (id, { hidden = false, ariaHidden = false, display = 'block', visibility = 'visible', parent = null } = {}) => {
      const cls = new Set(hidden ? ['hidden'] : []);
      const attrs = new Map(ariaHidden ? [['aria-hidden', 'true']] : []);
      return {
        id,
        nodeType: 1,
        disabled: false,
        parentElement: parent,
        classList: {
          add: (c) => cls.add(c),
          remove: (c) => cls.delete(c),
          contains: (c) => cls.has(c)
        },
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        focus() { focusedEl = this; },
        _css: { display, visibility }
      };
    };

    const hiddenParent = makeEl('hp', { hidden: true });
    const hiddenChild = makeEl('hc', { parent: hiddenParent });
    const ariaHiddenChild = makeEl('ah', { ariaHidden: true });
    const cssNoneEl = makeEl('cn', { display: 'none' });
    const cssHiddenEl = makeEl('ch', { visibility: 'hidden' });
    const visBtn1 = makeEl('b1');
    const visBtn2 = makeEl('b2');
    const triggerEl = makeEl('trig');
    const emptyModal = makeEl('emptyModal');
    emptyModal.classList.add('open');
    emptyModal.querySelectorAll = () => [];

    const popModal = makeEl('popModal');
    popModal.classList.add('open');
    popModal.querySelectorAll = () => [hiddenChild, ariaHiddenChild, cssNoneEl, cssHiddenEl, visBtn1, visBtn2];

    const mockDoc = {
      get activeElement() {
        return focusedEl;
      }
    };
    await withPatchedGlobals(
      {
        document: mockDoc,
        window: { getComputedStyle: (el) => el._css || { display: 'block', visibility: 'visible' } }
      },
      async () => {
        assert.equal(appRenderMod.isElementVisibleForFocus(hiddenChild), false);
        assert.equal(appRenderMod.isElementVisibleForFocus(ariaHiddenChild), false);
        assert.equal(appRenderMod.isElementVisibleForFocus(cssNoneEl), false);
        assert.equal(appRenderMod.isElementVisibleForFocus(cssHiddenEl), false);

        const mf = appRenderMod.createModalFocusManager();
        mf.openModal(null);
        mf.closeModal(null);
        assert.equal(mf.getActiveModal(), null);
        assert.equal(mf.handleKeydown({ key: 'Tab' }), false);

        // Empty-focusable modal sets tabindex="-1", focuses modal itself, and traps Tab
        focusedEl = triggerEl;
        let escCalled = 0;
        mf.openModal(emptyModal, { onEscape: () => { escCalled++; } });
        assert.equal(emptyModal.getAttribute('tabindex'), '-1');
        assert.equal(focusedEl, emptyModal);
        assert.equal(mf.handleKeydown({ key: 'Tab', preventDefault() {} }), true);
        assert.equal(mf.handleKeydown({ key: 'Enter' }), false);
        assert.equal(mf.handleKeydown({ key: 'Escape' }), true);
        assert.equal(escCalled, 1);
        mf.closeModal(emptyModal, { restoreFocus: false });
        assert.equal(focusedEl, emptyModal);

        // Modal with multiple focusable items: forward wrap & non-wrap
        mf.openModal(popModal, { triggerEl, ignoreEscapeInInputs: true });
        assert.equal(mf.getActiveModal(), popModal);
        assert.equal(focusedEl, visBtn1);
        // Re-opening same modal replaces prior entry cleanly
        mf.openModal(popModal, { triggerEl, initialFocusEl: visBtn1, ignoreEscapeInInputs: true });
        assert.equal(mf.handleKeydown({ key: 'Tab' }), false);
        focusedEl = visBtn2;
        assert.equal(mf.handleKeydown({ key: 'Tab', preventDefault() {} }), true);
        assert.equal(focusedEl, visBtn1);
        assert.equal(mf.handleKeydown({ key: 'Escape', target: { tagName: 'INPUT' } }), false);
        assert.equal(mf.handleKeydown({ key: 'Escape' }), false);

        mf.closeModal(popModal);
        assert.equal(focusedEl, triggerEl);
      }
    );
  });

  it('covers appRender.renderCollectionStats & getCategoryColorIndex edge branches', async () => {
    const idxA = appRenderMod.getCategoryColorIndex('', 2);
    const idxB = appRenderMod.getCategoryColorIndex('Game', 0);
    assert.ok(idxA >= 0 && idxA < 6);
    assert.ok(idxB >= 0 && idxB < 6);

    const bar = createEventTargetStub();
    const mockDocMissing = { getElementById: () => null };
    withPatchedGlobals({ document: mockDocMissing }, () => {
      appRenderMod.renderCollectionStats({ colMode: true, ownedReleases: [] });
    });

    const mockDoc = { getElementById: (id) => (id === 'collectionStatsBar' ? bar : null) };
    withPatchedGlobals({ document: mockDoc }, () => {
      appRenderMod.renderCollectionStats(null);
      assert.equal(bar.classList.contains('hidden'), true);

      const colStub = {
        computeCollectionStats: () => ({
          totalReleases: 1,
          totalTracks: 0,
          withTracksCount: 0,
          trackCoveragePct: 0,
          topCategory: null,
          topShop: null,
          spendByCurrency: []
        })
      };
      appRenderMod.renderCollectionStats({
        colMode: true,
        ownedReleases: [{ id: 'x1' }],
        collectionMod: colStub
      });
      assert.equal(bar.classList.contains('hidden'), false);
      assert.ok(bar.innerHTML.includes('0/1 (0%)'));
      assert.equal(bar.innerHTML.includes('Top Category:'), false);

      appRenderMod.renderCollectionStats({
        colMode: true,
        ownedReleases: [{ id: 'x1' }],
        collectionMod: {
          computeCollectionStats: () => ({
            totalReleases: 2,
            totalTracks: 5,
            withTracksCount: 1,
            trackCoveragePct: 50,
            topCategory: { name: 'Rock & <Indie>', count: 2 },
            topShop: { name: 'Tower', count: 2 },
            spendByCurrency: [{ symbol: '¥', total: 1000, formatted: '¥1,000' }]
          })
        }
      });
      assert.ok(bar.innerHTML.includes('Rock &amp; &lt;Indie&gt; (2)'));
      assert.ok(bar.innerHTML.includes('Tower (2)'));
      assert.ok(bar.innerHTML.includes('¥1,000'));
    });
  });

  it('covers js/app-catalog-loader.js fallbacks, offline/corrupted caches, FileReader path, and VM alias parity', async () => {
    const els = new Map();
    const getEl = (id) => els.get(id) || null;
    const memStore = new Map();
    let toastLog = [];
    let errLog = [];
    let appliedCalls = [];
    let renderCalls = 0;

    const storageStub = {
      deriveStoragePrefix: (ctx) => 'pfx_' + String(ctx.sourceUrl || 'local').replace(/[^a-z0-9]/gi, '_'),
      safeGetItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      safeSetItem: (k, v) => { memStore.set(k, String(v)); },
      setActiveCatalogUrl() {},
      clearActiveCatalogUrl() {}
    };

    const mockDoc = { getElementById: getEl };
    let hostState = {
      catalogMeta: {},
      hasLoadedCatalog: false,
      isCollectionMode: false,
      albums: [],
      noteDismissedKey: 'note_key'
    };

    let fetchImpl = async () => ({ ok: false, status: 500 });
    await withPatchedGlobals(
      {
        document: mockDoc,
        window: {
          location: { origin: 'null', pathname: '/disk-crate/', search: '' },
          history: { replaceState() { throw new Error('sandboxed'); } }
        },
        fetch: (...a) => fetchImpl(...a),
        FileReader: class MockFileReader {
          readAsText() {
            queueMicrotask(() => {
              if (this._fail) this.onerror();
              else {
                this.result = '{"schemaVersion":1,"meta":{"title":"FR"},"items":[{"id":"fr1","category":"OST","artist":"A","title":"T"}]}';
                this.onload();
              }
            });
          }
        }
      },
      async () => {
        const ctrl = appCatalogLoaderMod.createAppCatalogLoaderController({
          getModules: () => ({
            storage: storageStub,
            coverResolver: null,
            sheetAdapter: null,
            syncCtrl: null
          }),
          getState: () => hostState,
          clearErrorBanner: () => {},
          showErrorBanner: (m) => errLog.push(m),
          showToast: (m) => toastLog.push(m),
          copyText: (txt, msg) => toastLog.push((msg || 'copied') + ':' + txt),
          applyValidatedCatalog: (cat, opts) => appliedCalls.push({ cat, opts }),
          renderAll: () => { renderCalls++; }
        });

        // Missing DOM guards & fallback escaper/normalizer
        ctrl.showCatalogLoader(true);
        ctrl.renderCatalogPresets([]);
        ctrl.renderSheetSyncBotBanner();
        ctrl.syncQueryParamUrl('https://ex.test/c.json');
        assert.equal(ctrl.buildShareUrl('https://ex.test/a b.json'), '/disk-crate/?catalog=https%3A%2F%2Fex.test%2Fa%20b.json');

        // bindEvents with missing DOM doesn't crash
        ctrl.bindEvents();
        await assert.rejects(() => ctrl.loadAndApplyCatalogFromUrl('   '), /Please enter a valid/);

        // Wire catalog presets + loader DOM elements + duplicate warnings
        for (const id of [
          'catalogLoaderScreen', 'pagerTopBar', 'pagerBottomBar', 'catalogPresetsList',
          'sheetSyncBotBanner', 'sheetSyncBotText', 'ownedSheetBotBanner',
          'openCatalogLoaderBtn', 'closeCatalogLoaderBtn', 'loadCatalogUrlBtn', 'catalogUrlInput',
          'loadCatalogFileBtn', 'catalogFileInput', 'copySheetBotEmailBtn', 'copyShareLinkBtn'
        ]) {
          els.set(id, createEventTargetStub());
        }
        ctrl.renderCatalogPresets([{ file: '/pack/main.json', title: '<Main>' }]);
        assert.ok(els.get('catalogPresetsList').innerHTML.includes('<span><Main></span>'));
        ctrl.renderCatalogPresets([]);
        assert.ok(els.get('catalogPresetsList').innerHTML.includes('No presets found'));

        // Presets deduplicate in-flight promise
        fetchImpl = async () => ({ ok: true, status: 200, async json() { return { catalogs: [{ id: 'p1', url: 'https://ex.test/p1.json' }] }; } });
        await Promise.all([ctrl.loadCatalogPresets(), ctrl.loadCatalogPresets()]);
        assert.ok(els.get('catalogPresetsList').innerHTML.includes('p1'));

        // Corrupted JSON cache entry falls back to original network error
        const corruptUrl = 'https://ex.test/corrupt.json';
        memStore.set(ctrl.getJsonCacheKey(corruptUrl), '{broken json');
        fetchImpl = async () => ({ ok: false, status: 503 });
        await assert.rejects(() => ctrl.loadAndApplyCatalogFromUrl(corruptUrl), /HTTP 503/);

        // Missing files on file input & closeBtn while hasLoadedCatalog=false
        ctrl.bindEvents();
        await els.get('closeCatalogLoaderBtn').dispatch('click');
        assert.equal(renderCalls, 0);
        await els.get('copySheetBotEmailBtn').dispatch('click');
        await els.get('copyShareLinkBtn').dispatch('click');
        await els.get('loadCatalogFileBtn').dispatch('click');
        els.get('catalogFileInput').files = [];
        await els.get('catalogFileInput').dispatch('change', { target: { files: [] } });

        // FileReader fallback path (no file.text) succeeds cleanly, and error triggers showErrorBanner
        const frFile = { name: 'via-filereader.json' };
        els.get('catalogFileInput').files = [frFile];
        await els.get('catalogFileInput').dispatch('change', { target: els.get('catalogFileInput') });
        assert.equal(appliedCalls.length, 1);

        // formatDuplicateWarningToast & submitCatalogUrl branches
        assert.ok(ctrl.formatDuplicateWarningToast([{ key: 'K-1' }, { key: 'K-1' }], true).includes('duplicate catalog entries (K-1)'));
        assert.ok(ctrl.formatDuplicateWarningToast([{ title: 'T-1' }], false).includes('1 duplicate row (T-1)'));
        await ctrl.submitCatalogUrl('bad');
        assert.ok(errLog.length >= 1);

        // Bot banner & syncCtrl.getSyncApiUrl integration
        let hintCalls = 0;
        const syncStub = {
          getSyncApiUrl: () => 'https://worker.test/',
          renderOwnedSheetAutoSyncHint: () => { hintCalls++; }
        };
        const ctrlWithBot = appCatalogLoaderMod.createAppCatalogLoaderController({
          getModules: () => ({
            storage: storageStub,
            coverResolver: {
              escapeHTML: (s) => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
              escapeAttr: (s) => String(s || '')
            },
            sheetAdapter: null,
            syncCtrl: syncStub
          }),
          getState: () => hostState,
          clearErrorBanner: () => {},
          showErrorBanner: (m) => errLog.push(m),
          showToast: (m) => toastLog.push(m),
          copyText: (txt, msg) => toastLog.push((msg || 'copied') + ':' + txt),
          applyValidatedCatalog: (cat, opts) => appliedCalls.push({ cat, opts }),
          renderAll: () => { renderCalls++; }
        });
        ctrlWithBot.renderCatalogPresets([{ file: 'a.json', title: '<Escaped>' }]);
        assert.ok(els.get('catalogPresetsList').innerHTML.includes('&lt;Escaped&gt;'));
        fetchImpl = async (u) => {
          if (String(u).endsWith('/api/status')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return { sheetSync: { configured: true, ownedSecondTab: true, serviceAccountEmail: 'bot@ex.iam.gserviceaccount.com' } };
              }
            };
          }
          return { ok: false, status: 404 };
        };
        await ctrlWithBot.loadSheetSyncBotInfo();
        assert.equal(ctrlWithBot.getSheetSyncBotInfo().sheetSyncBotEmail, 'bot@ex.iam.gserviceaccount.com');
        assert.equal(ctrlWithBot.getSheetSyncSecondTabSupported(), true);
        assert.equal(hintCalls, 1);
        assert.ok(ctrlWithBot.getActiveWritableGoogleSheetUrl() === '');
        hostState.catalogMeta = { googleSheetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit' };
        assert.equal(ctrlWithBot.getActiveWritableGoogleSheetUrl(), 'https://docs.google.com/spreadsheets/d/abc/edit');

        // Digital banner visibility in showCatalogLoader(false) across all branches
        hostState.albums = [{ id: 'd1', digitalOnly: true }];
        els.set('digitalNoteBanner', createEventTargetStub());
        els.set('compactCountBar', createEventTargetStub());
        ctrl.showCatalogLoader(false);
        assert.equal(els.get('digitalNoteBanner').classList.contains('hidden'), false);
        memStore.set('note_key', '1');
        ctrl.showCatalogLoader(false);
        assert.equal(els.get('compactCountBar').classList.contains('hidden'), false);
        hostState.isCollectionMode = true;
        ctrl.showCatalogLoader(false);
      }
    );

    // Dual CDHunt/DiskCrate VM test
    const loaderPath = path.join(__dirname, '..', 'js', 'app-catalog-loader.js');
    const vmBox = { CDHunt: {} };
    vmBox.window = vmBox;
    vm.runInNewContext(fs.readFileSync(loaderPath, 'utf8'), vmBox, { filename: loaderPath });
    assert.equal(typeof vmBox.DiskCrate.appCatalogLoader.createAppCatalogLoaderController, 'function');
  });

  it('covers js/scanner-camera.js stream errors, hardware zoom, torch, pinch gestures, and storage fallbacks', async () => {
    assert.equal(scannerCameraMod.getZoomStorageKey('barcode'), 'disk_crate_scanner_zoom_barcode');
    assert.equal(scannerCameraMod.getZoomStorageKey('spine'), 'disk_crate_scanner_zoom_spine');
    assert.equal(scannerCameraMod.getZoomStorageKey('cover'), 'disk_crate_scanner_zoom_cover');
    assert.equal(scannerCameraMod.formatZoomLabel(2), '2×');

    const els = new Map();
    for (const id of [
      'scannerVideo', 'scannerTorchBtn', 'scannerZoomBtn', 'scannerZoomValue',
      'scannerZoomSlider', 'scannerZoomOutBtn', 'scannerZoomInBtn',
      'scannerStartCamBtn', 'scannerSwitchCamBtn', 'scannerViewfinderWrap'
    ]) {
      const stub = createEventTargetStub();
      stub.style = {};
      els.set(id, stub);
    }

    let camErrors = [];
    let livePills = [];
    let toasts = [];
    let beforeStopCount = 0;
    let camLiveCount = 0;
    let abortStart = false;
    let scanMode = 'barcode';
    const localMap = new Map();
    let customStorage = {
      getItem: (k) => localMap.get(k) || null,
      setItem: (k, v) => localMap.set(k, v)
    };
    let trackCapsImpl = () => ({
      torch: true,
      focusMode: ['continuous'],
      zoom: { min: 1, max: 4, step: 0.2 }
    });
    let applyConstraintsImpl = async () => {};
    let playShouldThrow = false;
    let getUserMediaImpl = async () => ({
      getTracks: () => [{ stop() { throw new Error('stop ignored'); } }],
      getVideoTracks: () => [{
        getCapabilities: trackCapsImpl,
        applyConstraints: (...a) => applyConstraintsImpl(...a)
      }]
    });
    let navigatorImpl = { mediaDevices: { getUserMedia: (...a) => getUserMediaImpl(...a) } };

    const camCtrl = scannerCameraMod.createScannerCameraController({
      root: {
        localStorage: {
          getItem: (k) => localMap.get(k) || null,
          setItem: (k, v) => localMap.set(k, v)
        }
      },
      getEl: (id) => els.get(id) || null,
      getContext: () => ({
        storage: customStorage,
        navigatorImpl: navigatorImpl,
        showToast: (m) => toasts.push(m)
      }),
      getScanMode: () => scanMode,
      isNavigatorOnline: () => true,
      shouldAbortStreamStart: () => abortStart,
      onBeforeStop: () => { beforeStopCount++; },
      onCameraLive: () => { camLiveCount++; },
      setCamError: (m) => camErrors.push(m),
      setLightHint: () => {},
      setLivePill: (s, l) => livePills.push({ s, l })
    });

    // Storage fallback chain: storage.getItem -> root.localStorage -> throwing storage
    assert.equal(camCtrl.readSavedZoom('spine'), 1);
    camCtrl.writeSavedZoom('spine', 2.4);
    assert.equal(camCtrl.readSavedZoom('spine'), 2.4);
    customStorage = null;
    assert.equal(camCtrl.readSavedZoom('spine'), 2.4);
    camCtrl.writeSavedZoom('cover', 1.8);
    customStorage = {
      safeGetItem() { throw new Error('bad storage'); },
      safeSetItem() { throw new Error('bad storage'); }
    };
    assert.equal(camCtrl.readSavedZoom('cover'), 1);
    camCtrl.writeSavedZoom('cover', 2.0);
    customStorage = {
      safeGetItem: (k) => localMap.get(k) || null,
      safeSetItem: (k, v) => localMap.set(k, v)
    };

    // Missing mediaDevices -> returns false
    navigatorImpl = null;
    assert.equal(await camCtrl.startCamera(), false);
    assert.ok(camErrors.at(-1).includes('Camera API unavailable'));

    // NotAllowedError & generic getUserMedia error
    navigatorImpl = { mediaDevices: { getUserMedia: (...a) => getUserMediaImpl(...a) } };
    getUserMediaImpl = async () => {
      const e = new Error('denied');
      e.name = 'NotAllowedError';
      throw e;
    };
    assert.equal(await camCtrl.startCamera(), false);
    assert.ok(camErrors.at(-1).includes('permission denied'));

    getUserMediaImpl = async () => { throw new Error('device busy'); };
    assert.equal(await camCtrl.startCamera(), false);
    assert.ok(camErrors.at(-1).includes('device busy'));

    // Abort when panel closed mid-getUserMedia
    let stoppedOnAbort = false;
    getUserMediaImpl = async () => ({
      getTracks: () => [{ stop() { stoppedOnAbort = true; } }]
    });
    abortStart = true;
    assert.equal(await camCtrl.startCamera(), false);
    assert.equal(stoppedOnAbort, true);
    assert.equal(camCtrl.hasActiveStream(), false);
    abortStart = false;

    // Hardware zoom + torch + play error tolerance
    els.get('scannerVideo').play = async () => {
      if (playShouldThrow) throw new Error('autoplay');
    };
    playShouldThrow = true;
    getUserMediaImpl = async () => ({
      getTracks: () => [{ stop() {} }],
      getVideoTracks: () => [{
        getCapabilities: trackCapsImpl,
        applyConstraints: (...a) => applyConstraintsImpl(...a)
      }]
    });
    assert.equal(await camCtrl.startCamera(), true);
    assert.equal(camCtrl.hasActiveStream(), true);
    assert.ok(camCtrl.getActiveVideoTrack());
    assert.equal(camCtrl.getZoomInfo().zoomEngine, 'hardware');
    assert.equal(camLiveCount, 1);

    // Torch toggle on/off + failure toast
    await camCtrl.toggleTorch();
    assert.equal(els.get('scannerTorchBtn').textContent, '⚡ On');
    await camCtrl.toggleTorch();
    assert.equal(els.get('scannerTorchBtn').textContent, '⚡');
    applyConstraintsImpl = async () => { throw new Error('torch failed'); };
    await camCtrl.toggleTorch();
    assert.ok(toasts.includes('Torch unavailable on this camera'));
    applyConstraintsImpl = async () => {};

    // cycleZoomPreset, stepZoom, pinch-to-zoom, slider, switchCamera
    camCtrl.bindControls();
    await els.get('scannerZoomBtn').dispatch('click');
    assert.equal(camCtrl.getZoomInfo().currentZoom, 2);
    await els.get('scannerZoomInBtn').dispatch('click');
    await els.get('scannerZoomOutBtn').dispatch('click');
    els.get('scannerZoomSlider').value = '3.4';
    await els.get('scannerZoomSlider').dispatch('input');
    assert.equal(camCtrl.getZoomInfo().currentZoom, 3.4);

    // 2-finger pinch start, move, end + single touch no-op
    await els.get('scannerViewfinderWrap').dispatch('touchstart', { touches: [{ clientX: 0, clientY: 0 }] });
    await els.get('scannerViewfinderWrap').dispatch('touchstart', {
      touches: [{ clientX: 0, clientY: 0 }, { clientX: 100, clientY: 0 }]
    });
    await els.get('scannerViewfinderWrap').dispatch('touchmove', {
      touches: [{ clientX: 0, clientY: 0 }, { clientX: 200, clientY: 0 }]
    });
    await els.get('scannerViewfinderWrap').dispatch('touchend');
    await els.get('scannerViewfinderWrap').dispatch('touchcancel');

    // Capabilities error hides torch cleanly + switchCamera flips facingMode
    trackCapsImpl = () => { throw new Error('caps unsupported'); };
    assert.equal(await camCtrl.switchCamera(), true);
    camCtrl.resetZoomForOpen();
    camCtrl.stopCameraOnly();
    assert.equal(beforeStopCount >= 2, true);
    assert.equal(camCtrl.hasActiveStream(), false);

    // VM CDHunt alias check
    const camPath = path.join(__dirname, '..', 'js', 'scanner-camera.js');
    const vmBox = { CDHunt: {} };
    vmBox.window = vmBox;
    vm.runInNewContext(fs.readFileSync(camPath, 'utf8'), vmBox, { filename: camPath });
    assert.equal(typeof vmBox.DiskCrate.scannerCamera.createScannerCameraController, 'function');
  });

  it('covers appRender file I/O helpers and js/app-lightbox.js edge branches and VM alias', async () => {
    await assert.rejects(() => appRenderMod.readUploadedTextFile(null), /No file selected/);
    assert.equal(await appRenderMod.readUploadedTextFile({ async text() { return 'direct'; } }), 'direct');

    await withPatchedGlobals(
      {
        FileReader: class MockFR {
          readAsText(f) {
            queueMicrotask(() => {
              if (f.fail) this.onerror();
              else {
                this.result = 'via-fr';
                this.onload();
              }
            });
          }
        },
        window: {},
        Blob: function BrokenBlob() { throw new Error('no blob'); }
      },
      async () => {
        assert.equal(await appRenderMod.readUploadedTextFile({}), 'via-fr');
        await assert.rejects(() => appRenderMod.readUploadedTextFile({ fail: true }), /Failed to read file/);
        assert.equal(appRenderMod.downloadTextFile('a.json', 'application/json', '{}'), false);
      }
    );

    const els = new Map();
    const getEl = (id) => els.get(id) || null;
    const bodyChildren = [];
    const mockDoc = {
      getElementById: getEl,
      createElement: () => ({ href: '', download: '', click() {} }),
      body: {
        appendChild: (c) => bodyChildren.push(c),
        removeChild: () => {}
      }
    };
    let filtered = [];
    let activeCache = {};
    let state = { lightboxIndex: 0, acquiredMap: {} };
    let colMode = false;
    let renderCalls = [];
    let toasts = [];
    let syncPushCount = 0;
    let persistCount = 0;

    await withPatchedGlobals({ document: mockDoc }, async () => {
      const ctrl = appLightboxMod.createAppLightboxController({
        getModules: () => ({
          coverResolver: {
            escapeHTML: (s) => s,
            escapeAttr: (s) => s,
            buildJewelCaseDataURI: () => 'data:svg,'
          },
          appRender: {
            sharedModalFocus: { openModal() {}, closeModal() {} },
            renderLightbox: (opts) => renderCalls.push(opts.direction)
          },
          mediaCtrl: {
            enqueueCoverLookup() {},
            syncTrackUiForLightboxItem() {},
            attachImageErrorHandlers() {},
            triggerCarouselAnimation() {},
            getActiveVariant: () => null,
            handlePerEntryRefresh: () => {},
            refreshCardDOM() {}
          }
        }),
        getState: () => ({
          state,
          isCollectionMode: () => colMode,
          getFilteredAlbums: () => filtered,
          getActiveCoverCache: () => activeCache,
          syncPageToLightboxItem() {}
        }),
        setLightboxIndex: (n) => { state.lightboxIndex = n; },
        toggleAcquired: (id) => { toasts.push('acq:' + id); },
        persistOwnedCoverChange: () => { persistCount++; },
        saveCoverCache: () => {},
        scheduleCloudPush: () => { syncPushCount++; },
        copyText: (t) => toasts.push('copy:' + t),
        showToast: (m) => toasts.push(m),
        buildCoverInnerHTML: () => '',
        getHuntCrossRef: () => null,
        renderLightboxTracksPanel: () => {}
      });

      // Missing DOM & empty filter safe no-ops
      ctrl.openLightbox(0);
      ctrl.stepLightbox(1);
      ctrl.closeLightbox();
      ctrl.saveCustomCover();
      ctrl.bindEvents();

      for (const id of [
        'lightboxModal', 'closeLightboxBtn', 'lbPrevBtn', 'lbNextBtn',
        'lbCatalogBtn', 'lbAcquireBtn', 'lbRefreshCoverBtn', 'lbToggleCustomBtn',
        'saveCustomCoverBtn', 'customCoverInput', 'customCoverLabel', 'customCoverDrawer',
        'lbCoverFrame'
      ]) {
        els.set(id, createEventTargetStub());
      }
      ctrl.bindEvents();

      filtered = [{ id: 'it1', regCatNo: 'CAT-1' }, { id: 'it2', catalog: 'CAT-2' }];
      ctrl.openLightbox(0);
      assert.equal(renderCalls.at(-1), 'flip');
      // Already open -> step direction
      ctrl.openLightbox(1);
      assert.equal(renderCalls.at(-1), 'next');
      ctrl.openLightbox(0);
      assert.equal(renderCalls.at(-1), 'prev');

      // Custom cover save in Hunt & Collection modes
      els.get('customCoverInput').value = 'https://img.test/a.jpg';
      els.get('customCoverLabel').value = '通常盤 Regular';
      await els.get('saveCustomCoverBtn').dispatch('click');
      assert.equal(syncPushCount, 1);

      colMode = true;
      els.get('customCoverInput').value = 'https://img.test/b.jpg';
      await els.get('saveCustomCoverBtn').dispatch('click');
      assert.equal(persistCount, 1);

      // Button actions & touch swipes (horizontal vs vertical ignore)
      await els.get('lbCatalogBtn').dispatch('click');
      await els.get('lbAcquireBtn').dispatch('click');
      await els.get('lbRefreshCoverBtn').dispatch('click');
      await els.get('lbToggleCustomBtn').dispatch('click');
      assert.equal(els.get('customCoverDrawer').classList.contains('open'), true);

      await els.get('lbCoverFrame').dispatch('touchstart', { changedTouches: [] });
      await els.get('lbCoverFrame').dispatch('touchstart', { changedTouches: [{ screenX: 200, screenY: 100 }] });
      await els.get('lbCoverFrame').dispatch('touchend', { changedTouches: [{ screenX: 180, screenY: 220 }] });
      assert.equal(state.lightboxIndex, 0);
      await els.get('lbCoverFrame').dispatch('touchend', { changedTouches: [{ screenX: 100, screenY: 102 }] });
      assert.equal(state.lightboxIndex, 1);
      await els.get('closeLightboxBtn').dispatch('click');
      assert.equal(els.get('lightboxModal').classList.contains('open'), false);
    });

    const lbPath = path.join(__dirname, '..', 'js', 'app-lightbox.js');
    const lbBox = { CDHunt: {} };
    lbBox.window = lbBox;
    vm.runInNewContext(fs.readFileSync(lbPath, 'utf8'), lbBox, { filename: lbPath });
    assert.equal(typeof lbBox.DiskCrate.appLightbox.createAppLightboxController, 'function');
  });

  it('covers js/scanner-worker-client.js init, ORT errors, embed promises, worker errors, and VM alias', async () => {
    let manager = null;
    let manifest = null;
    let activeCaps = { nativeEan13: true };
    let scanMode = 'spine';
    let hudStatuses = [];
    let spineStatuses = [];
    let coverStatuses = [];
    let frameErrors = 0;
    let summaryUpdates = 0;
    let detectorShouldThrow = false;
    let workerShouldThrowTerminate = false;
    let lastWorker = null;

    class MockWorker {
      constructor() {
        lastWorker = this;
        this.posted = [];
      }
      postMessage(msg, transfer) {
        this.posted.push({ msg, transfer });
        if (workerShouldThrowTerminate && msg && msg.type === 'shutdown') {
          throw new Error('shutdown err');
        }
      }
      terminate() {
        if (workerShouldThrowTerminate) throw new Error('terminate err');
      }
    }

    const client = scannerWorkerClientMod.createScannerWorkerClient({
      root: {},
      getContext: () => ({
        WorkerCtor: MockWorker,
        globalObj: {
          BarcodeDetector: class MockDetector {
            constructor() {
              if (detectorShouldThrow) throw new Error('detector boom');
            }
          }
        }
      }),
      getManagerMod: () => ({ detectCapabilities: async () => activeCaps }),
      getManager: () => manager,
      getManifest: () => manifest,
      getActiveCaps: () => activeCaps,
      setActiveCaps: (c) => { activeCaps = c; },
      getScanMode: () => scanMode,
      isNavigatorOnline: () => true,
      setHudStatus: (m) => hudStatuses.push(m),
      setLivePill: () => {},
      setSpineLiveStatus: (m, err) => spineStatuses.push({ m, err: Boolean(err) }),
      setCoverStatus: (m, err) => coverStatuses.push({ m, err: Boolean(err) }),
      updateCoverIndexSummaryText: () => { summaryUpdates++; },
      onFrameResult: () => {},
      onFrameError: () => { frameErrors++; }
    });

    // Missing manager/manifest -> returns false safely
    assert.equal(await client.initScannerWorkerFromCache(), false);
    assert.equal(await client.initOcrInWorkerFromCache(), false);
    assert.equal(await client.initCoverInWorkerFromCache(), false);
    assert.equal(client.postMessage({ type: 'noop' }), false);
    assert.equal(await client.requestCoverEmbed(null, 1, 1), null);

    // Missing ORT pack or files
    manager = {
      readCachedFileBytes: async (p) => (p.includes('shell') ? new Uint8Array([1, 2]) : null)
    };
    manifest = {
      packs: [{ id: 'engine-shell', required: true, available: true, files: [{ path: 'shell.wasm', sha256: 'a' }] }]
    };

    // BarcodeDetector throws -> falls back gracefully
    detectorShouldThrow = true;
    const initP = client.initScannerWorkerFromCache();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(lastWorker);
    lastWorker.onmessage({ data: { type: 'ready', engineVersion: 1, ping: 301 } });
    assert.equal(await initP, true);
    assert.equal(client.getNativeDetector(), null);
    assert.equal(client.getBarcodeEngine(), 'manual-only');

    // Missing ORT runtime bytes -> initOcr / initCover return false
    assert.equal(await client.readOrtRuntimeBytes([]), null);
    manifest.packs.push({ id: 'onnx-runtime', available: true, files: [] });
    assert.equal(await client.readOrtRuntimeBytes(manifest.packs), null);
    manifest.packs.push({
      id: 'catno-ocr',
      available: true,
      files: [{ path: 'm_det.onnx', sha256: 'd' }, { path: 'm_rec.onnx', sha256: 'r' }, { path: 'd.txt', sha256: 't' }]
    });
    assert.equal(await client.initOcrInWorkerFromCache(), false);

    // Cover init missing .onnx or missing cached bytes
    manifest.packs.push({ id: 'cover-embed', available: true, files: [] });
    assert.equal(await client.initCoverInWorkerFromCache(), false);
    manifest.packs[manifest.packs.length - 1] = {
      id: 'cover-embed',
      available: true,
      files: [{ path: 'clip.onnx', sha256: 'c' }]
    };
    assert.equal(await client.initCoverInWorkerFromCache(), false);

    // Worker error & onerror settle pending promises and embed requests in both spine and cover modes
    manager.readCachedFileBytes = async (p) => new Uint8Array(p.endsWith('.txt') ? [65] : [1, 2, 3]);
    manifest.packs[1] = {
      id: 'onnx-runtime',
      available: true,
      files: [{ path: 'ort.js', sha256: 'j' }, { path: 'ort.wasm', sha256: 'w' }]
    };

    const coverReadyP = client.initCoverInWorkerFromCache();
    await new Promise((r) => setTimeout(r, 10));
    lastWorker.onmessage({ data: { type: 'cover-ready', provider: 'wasm' } });
    assert.equal(await coverReadyP, true);
    assert.equal(summaryUpdates, 1);

    const embP = client.requestCoverEmbed(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1);
    scanMode = 'cover';
    lastWorker.onmessage({ data: { type: 'error', error: 'bad frame' } });
    assert.equal(frameErrors, 1);
    assert.equal(await embP, null);
    assert.ok(coverStatuses.at(-1).err);

    // Terminate with throwing shutdown & terminate
    workerShouldThrowTerminate = true;
    const ocrFailP = client.initOcrInWorkerFromCache();
    await new Promise((r) => setTimeout(r, 10));
    client.terminateWorker();
    assert.equal(await ocrFailP, false);
    assert.equal(client.getActiveWorker(), null);

    // VM CDHunt alias check
    const wcPath = path.join(__dirname, '..', 'js', 'scanner-worker-client.js');
    const wcBox = { CDHunt: {} };
    wcBox.window = wcBox;
    vm.runInNewContext(fs.readFileSync(wcPath, 'utf8'), wcBox, { filename: wcPath });
    assert.equal(typeof wcBox.DiskCrate.scannerWorkerClient.createScannerWorkerClient, 'function');
  });
});
