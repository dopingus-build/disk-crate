/**
 * @fileoverview Main Disk Crate application controller: catalog/repository loading,
 * filtering, state persistence, lazy cover queueing, modals, and Crate Flip lightbox.
 */
(function () {
  'use strict';

  const DiskCrate = window.DiskCrate || window.CDHunt || {};
  const storage = DiskCrate.storage;
  const coverResolver = DiskCrate.coverResolver;
  const db = DiskCrate.db || null;
  const trackResolver = DiskCrate.trackResolver || null;
  const sync = DiskCrate.sync || null;
  const sheetAdapter = DiskCrate.sheetAdapter || null;
  const collectionMod = DiskCrate.collection || null;
  const appRender = DiskCrate.appRender || null;
  const appSyncMod = DiskCrate.appSync || null;
  const appMediaMod = DiskCrate.appMedia || null;
  const appCollectionModalsMod = DiskCrate.appCollectionModals || null;
  const validateCatalog = window.validateCatalog || DiskCrate.validateCatalog;
  const normalizeCatalogUrl = window.normalizeCatalogUrl || DiskCrate.normalizeCatalogUrl || function (u) {
    return String(u || '').trim();
  };

  if (!storage || !coverResolver || !appRender || !appSyncMod || !appMediaMod || !appCollectionModalsMod) {
    throw new Error('Required DiskCrate modules (storage, coverResolver, appRender, appSync, appMedia, appCollectionModals) are not loaded.');
  }

  const modalFocus = appRender.sharedModalFocus || appRender.createModalFocusManager();

  const METADATA_RAW_BASE_URL = 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/';
  const METADATA_INDEX_URL = METADATA_RAW_BASE_URL + 'index.json';

  const safeGetItem = storage.safeGetItem;
  const safeSetItem = storage.safeSetItem;
  const safeRemoveItem = storage.safeRemoveItem;

  const escapeHTML = coverResolver.escapeHTML;
  const escapeAttr = coverResolver.escapeAttr;
  const buildJewelCaseDataURI = coverResolver.buildJewelCaseDataURI;
  const tryMusicBrainzCovers = coverResolver.tryMusicBrainzCovers;
  const tryItunesCovers = coverResolver.tryItunesCovers;

  let CHECKLIST_KEY = 'cd_hunt_default_checklist_v2';
  let COVER_CACHE_KEY = 'cd_hunt_default_cover_cache_v6';
  let VIEW_MODE_KEY = 'cd_hunt_default_view_mode_v1';
  let NOTE_DISMISSED_KEY = 'cd_hunt_default_note_dismissed_v1';
  let HUNT_ADDITIONS_KEY = 'cd_hunt_default_hunt_additions_v1';

  let ALBUMS = [];
  let CATEGORIES = [];
  let CATALOG_META = {};
  let ACTIVE_STORAGE_CONTEXT = {};
  let activeStoragePrefix = null;
  let hasLoadedCatalog = false;
  let activeCatalogUrl = null;
  let activeCatalogLabel = null;
  let presetsPromise = null;
  let presetsLoaded = false;
  let activeMetadataBaseUrl = METADATA_RAW_BASE_URL;
  let customRepoLoaded = false;
  let sheetSyncBotEmail = null;
  let sheetSyncOwnedSecondTabSupported = null;
  let sheetSyncStatusChecked = false;

  let appMode = 'hunt';
  let ownedReleases = [];
  let ownedAllReleases = [];
  let ownedDisplayItems = [];
  let ownedIndex = collectionMod ? collectionMod.buildOwnedIndex([], trackResolver) : null;
  let collectionCategory = 'All';
  let collectionQuickFilter = 'all';
  let collectionCoverCache = {};

  function isCollectionMode() {
    return appMode === 'collection';
  }

  function getActiveItems() {
    return isCollectionMode() ? ownedDisplayItems : ALBUMS;
  }

  function getActiveCoverCache() {
    return isCollectionMode() ? collectionCoverCache : state.coverCache;
  }

  function findActiveItemById(id) {
    return getActiveItems().find(function (a) { return a && a.id === id; }) || null;
  }

  function findOwnedById(id) {
    return ownedReleases.find(function (r) { return r && r.id === id; }) || null;
  }

  function syncModeQueryParam(mode) {
    try {
      if (window.history && typeof window.history.replaceState === 'function' && window.location) {
        const params = new URLSearchParams(window.location.search || '');
        if (mode === 'collection') {
          params.set('mode', 'collection');
        } else {
          params.delete('mode');
        }
        const basePath = window.location.pathname || '';
        const queryStr = params.toString();
        window.history.replaceState(null, '', queryStr ? basePath + '?' + queryStr : basePath);
      }
    } catch (e) {}
  }

  function rebuildOwnedStateAndCovers() {
    ownedDisplayItems = collectionMod
      ? ownedReleases.map(function (r) { return collectionMod.ownedToDisplayItem(r); }).filter(Boolean)
      : [];
    const indexInput = ownedReleases.map(function (r) {
      if (!r || !collectionMod) return r;
      const disp = collectionMod.ownedToDisplayItem(r);
      const eff = disp ? getEffectiveTracksInfo(disp) : null;
      if (eff && Array.isArray(eff.tracks) && eff.tracks.length > 0 && (eff.isOverride || !Array.isArray(r.tracks) || r.tracks.length === 0)) {
        return Object.assign({}, r, { tracks: eff.tracks, trackSource: eff.trackSource || r.trackSource });
      }
      return r;
    });
    ownedIndex = collectionMod ? collectionMod.buildOwnedIndex(indexInput, trackResolver) : null;

    const nextCovers = {};
    ownedReleases.forEach(function (owned) {
      const existingMem = collectionCoverCache[owned.id];
      const existingAuto = existingMem && Array.isArray(existingMem.variants)
        ? existingMem.variants.filter(function (v) { return v && v.source !== 'custom'; })
        : [];
      const customVars = owned.customCovers && Array.isArray(owned.customCovers.variants)
        ? owned.customCovers.variants.map(function (v) {
            return {
              url: v.url,
              label: v.label || 'Custom Jacket',
              catNo: v.catNo || '',
              source: 'custom',
              isRegular: !!v.isRegular
            };
          })
        : [];
      const combined = customVars.concat(existingAuto);
      if (combined.length > 0) {
        let selIdx = 0;
        if (owned.selectedVariant && owned.selectedVariant.url) {
          const hit = combined.findIndex(function (v) { return v.url === owned.selectedVariant.url; });
          if (hit !== -1) selIdx = hit;
        } else if (owned.customCovers && typeof owned.customCovers.selectedIndex === 'number') {
          selIdx = Math.max(0, Math.min(owned.customCovers.selectedIndex, combined.length - 1));
        }
        nextCovers[owned.id] = { variants: combined, selectedIndex: selIdx };
      }
    });
    collectionCoverCache = nextCovers;
  }

  function applyCatalogData(catalog, sourceContext) {
    const data = catalog && typeof catalog === 'object' ? catalog : {};
    CATALOG_META = data.meta && typeof data.meta === 'object' ? data.meta : {};
    ALBUMS = Array.isArray(data.items) ? data.items : [];
    CATEGORIES = Array.isArray(data.categories) && data.categories.length > 0
      ? data.categories
      : appRender.deriveCategories(ALBUMS);

    ACTIVE_STORAGE_CONTEXT = {
      sourceUrl: sourceContext && sourceContext.sourceUrl ? sourceContext.sourceUrl : '',
      fileName: sourceContext && sourceContext.fileName ? sourceContext.fileName : '',
      meta: CATALOG_META,
      items: ALBUMS
    };

    const keys = storage.getStorageKeys(ACTIVE_STORAGE_CONTEXT);
    activeStoragePrefix = keys.prefix;
    CHECKLIST_KEY = keys.checklistKey;
    COVER_CACHE_KEY = keys.coverCacheKey;
    VIEW_MODE_KEY = keys.viewModeKey;
    NOTE_DISMISSED_KEY = keys.noteDismissedKey;
    HUNT_ADDITIONS_KEY = keys.huntAdditionsKey || (keys.prefix + '_hunt_additions_v1');

    if (CATALOG_META.documentTitle) document.title = CATALOG_META.documentTitle;
    if (CATALOG_META.title) document.getElementById('brandTitle').textContent = CATALOG_META.title;
    if (CATALOG_META.subtitle) document.getElementById('brandSub').textContent = CATALOG_META.subtitle;
    if (CATALOG_META.searchPlaceholder) {
      document.getElementById('searchInput').setAttribute('placeholder', CATALOG_META.searchPlaceholder);
    }
    if (CATALOG_META.digitalSectionTitle) {
      document.getElementById('digitalSectionTitle').textContent = CATALOG_META.digitalSectionTitle;
    }
    if (CATALOG_META.digitalSectionSubtitle) {
      document.getElementById('digitalSectionSub').textContent = CATALOG_META.digitalSectionSubtitle;
    }

    const digitalItems = ALBUMS.filter(function (a) { return !!a.digitalOnly; });
    const noteBanner = document.getElementById('digitalNoteBanner');
    const compactBar = document.getElementById('compactCountBar');
    if (digitalItems.length === 0) {
      noteBanner.classList.add('hidden');
      compactBar.classList.add('hidden');
    } else {
      noteBanner.classList.remove('hidden');
      compactBar.classList.add('hidden');
      document.getElementById('digitalNoteTag').textContent = 'DIGITAL-ONLY (' + digitalItems.length + ')';
      const namesHTML = digitalItems.map(function (d) {
        const shortTitle = String(d.title || '').split('(')[0].trim();
        return '<strong>' + escapeHTML(d.artist) + ' — ' + escapeHTML(shortTitle) + '</strong>';
      }).join(' &amp; ');
      document.getElementById('digitalNoteText').innerHTML = namesHTML + ' have no physical CDs (see section below).';
    }
  }

  function readHuntAdditions() {
    const raw = safeGetItem(HUNT_ADDITIONS_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveHuntAdditions(list) {
    safeSetItem(HUNT_ADDITIONS_KEY, JSON.stringify(Array.isArray(list) ? list : []));
  }

  function ensureCategoryPresent(catName) {
    const clean = String(catName || '').trim();
    if (!clean || CATEGORIES.some(function (c) { return c && c.key === clean; })) return;
    CATEGORIES.push({
      key: clean,
      label: clean,
      dot: appRender.getCategoryColor(clean, CATEGORIES.length)
    });
  }

  function mergeHuntAdditionsIntoActiveCatalog() {
    const additions = readHuntAdditions();
    if (additions.length === 0) return;
    const seenIds = new Set(ALBUMS.map(function (a) { return a && a.id; }).filter(Boolean));
    const seenBarcodes = new Set(
      ALBUMS.map(function (a) { return a && a.barcode ? String(a.barcode).replace(/[\s-]+/g, '') : ''; }).filter(Boolean)
    );
    const seenCats = new Set();
    ALBUMS.forEach(function (a) {
      if (a && a.regCatNo) seenCats.add(String(a.regCatNo).trim().toUpperCase());
    });
    additions.forEach(function (item) {
      if (!item || !item.id || seenIds.has(item.id)) return;
      const bc = item.barcode ? String(item.barcode).replace(/[\s-]+/g, '') : '';
      const cat = item.regCatNo ? String(item.regCatNo).trim().toUpperCase() : '';
      if ((bc && seenBarcodes.has(bc)) || (cat && seenCats.has(cat))) return;
      const normalized = Object.assign({}, item, {
        category: item.category || 'Scanned Hunt',
        artistJa: item.artistJa || '',
        titleJa: item.titleJa || '',
        catalog: item.catalog || cat || bc || item.id,
        kana: item.kana || '—',
        filing: item.filing || ('Scanned' + (bc ? ' · Barcode ' + bc : '')),
        price: item.price || '—',
        priority: item.priority || 'Medium'
      });
      ALBUMS.push(normalized);
      seenIds.add(normalized.id);
      if (bc) seenBarcodes.add(bc);
      if (cat) seenCats.add(cat);
      ensureCategoryPresent(normalized.category);
    });
  }

  function getActiveWritableGoogleSheetUrl() {
    const candidate = (CATALOG_META && CATALOG_META.googleSheetUrl) || activeCatalogUrl || '';
    return typeof candidate === 'string' && candidate.indexOf('/spreadsheets/d/') !== -1 ? candidate.trim() : '';
  }

  function showErrorBanner(msg) {
    const banner = document.getElementById('errorBanner');
    if (!banner) return;
    banner.style.display = 'block';
    banner.textContent = msg;
  }

  function clearErrorBanner() {
    const banner = document.getElementById('errorBanner');
    if (!banner) return;
    banner.style.display = 'none';
    banner.textContent = '';
  }

  function renderCatalogPresets(catalogs, baseUrl) {
    const listEl = document.getElementById('catalogPresetsList');
    if (!listEl) return;
    const resolvedBase = baseUrl || activeMetadataBaseUrl || METADATA_RAW_BASE_URL;

    if (!Array.isArray(catalogs) || catalogs.length === 0) {
      listEl.innerHTML = '<span class="preset-sub">No presets found in index.json — paste a URL or load a local JSON file.</span>';
      return;
    }

    listEl.innerHTML = catalogs.map(function (entry) {
      const presetUrl = entry.url
        ? normalizeCatalogUrl(entry.url)
        : resolvedBase + String(entry.file || '').replace(/^\/+/, '');
      const title = entry.title || entry.id || entry.file || 'Catalog';
      const subtitle = entry.subtitle || presetUrl;
      return (
        '<button type="button" class="btn preset-btn" data-action="load-preset" data-preset-url="' + escapeAttr(presetUrl) + '" data-preset-id="' + escapeAttr(entry.id || '') + '">' +
          '<span>' + escapeHTML(title) + '</span>' +
          '<span class="preset-sub">' + escapeHTML(subtitle) + '</span>' +
        '</button>'
      );
    }).join('');
  }

  function loadCatalogPresets() {
    if (presetsLoaded || customRepoLoaded) return Promise.resolve();
    if (presetsPromise) return presetsPromise;

    const listEl = document.getElementById('catalogPresetsList');
    if (listEl && !listEl.innerHTML) {
      listEl.innerHTML = '<span class="preset-sub">Loading presets from cd-metadata...</span>';
    }

    presetsPromise = (async function () {
      try {
        const res = await fetch(METADATA_INDEX_URL);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const indexData = await res.json();
        if (customRepoLoaded) return;
        const list = indexData && Array.isArray(indexData.catalogs) ? indexData.catalogs : [];
        presetsLoaded = true;
        renderCatalogPresets(list, activeMetadataBaseUrl);
      } catch (err) {
        if (!customRepoLoaded && listEl) {
          listEl.innerHTML = '<span class="preset-sub">Presets unavailable offline — paste a URL or load a local JSON file.</span>';
        }
      } finally {
        presetsPromise = null;
      }
    })();

    return presetsPromise;
  }

  function renderSheetSyncBotBanner() {
    const banner = document.getElementById('sheetSyncBotBanner');
    const textEl = document.getElementById('sheetSyncBotText');
    if (banner && textEl) {
      if (sheetSyncBotEmail) {
        textEl.textContent = 'Two-way Google Sheet sync: share your Sheet as Editor with ' + sheetSyncBotEmail;
        banner.classList.remove('hidden');
      } else {
        textEl.textContent = '';
        banner.classList.add('hidden');
      }
    }
    const ownedBanner = document.getElementById('ownedSheetBotBanner');
    if (ownedBanner) {
      if (sheetSyncBotEmail) {
        ownedBanner.textContent = 'Two-way Google Sheet sync: share your Owned Sheet as Editor with ' + sheetSyncBotEmail;
        ownedBanner.classList.remove('hidden');
      } else {
        ownedBanner.textContent = '';
        ownedBanner.classList.add('hidden');
      }
    }
  }

  async function loadSheetSyncBotInfo() {
    const apiUrl = syncCtrl.getSyncApiUrl();
    if (!apiUrl || sheetSyncStatusChecked) return;
    sheetSyncStatusChecked = true;
    try {
      const res = await fetch(apiUrl.replace(/\/+$/, '') + '/api/status');
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.sheetSync) {
        sheetSyncOwnedSecondTabSupported = Boolean(data.sheetSync.ownedSecondTab);
        if (data.sheetSync.configured && data.sheetSync.serviceAccountEmail) {
          sheetSyncBotEmail = String(data.sheetSync.serviceAccountEmail);
          renderSheetSyncBotBanner();
        }
        syncCtrl.renderOwnedSheetAutoSyncHint();
      }
    } catch (err) {
      // Ignore offline / mock failures silently
    }
  }

  function showCatalogLoader(visible) {
    const loader = document.getElementById('catalogLoaderScreen');
    if (!loader) return;

    const noteBanner = document.getElementById('digitalNoteBanner');
    const compactBar = document.getElementById('compactCountBar');
    const gridEl = document.getElementById('albumGrid');
    const digSection = document.getElementById('digitalOnlySection');
    const emptyBox = document.getElementById('emptyState');
    const closeBtn = document.getElementById('closeCatalogLoaderBtn');
    const shareBtn = document.getElementById('copyShareLinkBtn');
    const urlInput = document.getElementById('catalogUrlInput');
    const infoEl = document.getElementById('activeCatalogInfo');

    if (visible && !isCollectionMode()) {
      loader.classList.remove('hidden');
      if (noteBanner) noteBanner.classList.add('hidden');
      if (compactBar) compactBar.classList.add('hidden');
      if (gridEl) gridEl.classList.add('hidden');
      if (digSection) digSection.classList.add('hidden');
      if (emptyBox) emptyBox.classList.add('hidden');
      document.getElementById('pagerTopBar').classList.add('hidden');
      document.getElementById('pagerBottomBar').classList.add('hidden');
      if (closeBtn) closeBtn.classList.toggle('hidden', !hasLoadedCatalog);
      if (shareBtn) shareBtn.classList.toggle('hidden', !activeCatalogUrl);
      if (urlInput) {
        urlInput.value = activeCatalogUrl || '';
      }
      if (infoEl) {
        if (activeCatalogLabel) {
          infoEl.classList.remove('hidden');
          infoEl.textContent = activeCatalogLabel;
        } else {
          infoEl.classList.add('hidden');
          infoEl.textContent = '';
        }
      }
      renderSheetSyncBotBanner();
      loadSheetSyncBotInfo();
      loadCatalogPresets();
    } else {
      loader.classList.add('hidden');
      if (isCollectionMode()) {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.add('hidden');
        if (digSection) digSection.classList.add('hidden');
        return;
      }
      const hasDigital = ALBUMS.some(function (a) { return !!a.digitalOnly; });
      if (!hasDigital) {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.add('hidden');
      } else if (safeGetItem(NOTE_DISMISSED_KEY) === '1') {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.remove('hidden');
      } else {
        if (noteBanner) noteBanner.classList.remove('hidden');
        if (compactBar) compactBar.classList.add('hidden');
      }
    }
  }

  function applyHeaderTextForMode() {
    const brandTitleEl = document.getElementById('brandTitle');
    const brandSubEl = document.getElementById('brandSub');
    const searchEl = document.getElementById('searchInput');
    if (isCollectionMode()) {
      document.title = 'Disk Crate — Owned Collection';
      if (brandTitleEl) brandTitleEl.textContent = 'Disk Crate · Collection';
      if (brandSubEl) brandSubEl.textContent = 'Owned Releases Database (IndexedDB + Incremental Sync)';
      if (searchEl) searchEl.setAttribute('placeholder', 'Search owned releases, track titles, cat #, barcode, or notes...');
    } else {
      document.title = CATALOG_META.documentTitle || 'Disk Crate — Cover Album & Checklist';
      if (brandTitleEl) brandTitleEl.textContent = CATALOG_META.title || 'Disk Crate';
      if (brandSubEl) brandSubEl.textContent = CATALOG_META.subtitle || 'Cover Album & Crate Checklist (通常盤 Priority)';
      if (searchEl) {
        searchEl.setAttribute(
          'placeholder',
          CATALOG_META.searchPlaceholder || 'Search English, Romaji, 日本語, track title, anime/game, or catalog #...'
        );
      }
    }
  }

  function countGraduatableHuntItems() {
    if (!collectionMod || !hasLoadedCatalog) return 0;
    let count = 0;
    ALBUMS.forEach(function (item) {
      if (!item || item.digitalOnly || !state.acquiredMap[item.id]) return;
      const xref = ownedIndex
        ? collectionMod.crossReferenceHuntItem(item, ownedIndex, null, trackResolver)
        : { status: 'none' };
      if (xref.status !== 'exact') count++;
    });
    return count;
  }

  function updateBatchGraduateButton() {
    const btn = document.getElementById('batchGraduateBtn');
    const bar = document.getElementById('batchActionBar');
    if (!btn) return;
    const count = isCollectionMode() ? 0 : countGraduatableHuntItems();
    btn.classList.toggle('hidden', count === 0);
    if (bar) bar.classList.toggle('hidden', count === 0);
    if (count > 0) {
      btn.textContent = 'Move Found to Collection (' + count + ')';
    }
  }

  function updateModeUI() {
    const col = isCollectionMode();
    const huntTab = document.getElementById('modeHuntBtn');
    const colTab = document.getElementById('modeCollectionBtn');
    if (huntTab) {
      huntTab.classList.toggle('active', !col);
      huntTab.setAttribute('aria-selected', !col ? 'true' : 'false');
    }
    if (colTab) {
      colTab.classList.toggle('active', col);
      colTab.setAttribute('aria-selected', col ? 'true' : 'false');
    }

    ['huntingOnlyBtn', 'refreshAllBtn', 'backupBtn', 'openCatalogLoaderBtn'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', col);
    });
    ['addReleaseBtn', 'collectionBackupBtn', 'collectionQuickFilters'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', !col);
    });

    const viewLabel = document.getElementById('viewModeLabel');
    if (viewLabel) {
      viewLabel.textContent = state.viewMode === 'single' ? 'Grid View' : '1-Col View';
    }

    updateBatchGraduateButton();
    applyHeaderTextForMode();
    if (typeof appRender.renderSortControl === 'function') {
      appRender.renderSortControl(appMode, getCurrentSort());
    }
  }

  function setAppMode(nextMode, opts) {
    const normalized = nextMode === 'collection' ? 'collection' : 'hunt';
    const options = opts || {};
    appMode = normalized;
    mediaCtrl.clearPendingQueue();
    mediaCtrl.resetLightboxTrackUi();
    state.lightboxIndex = 0;

    const modal = document.getElementById('lightboxModal');
    if (modal) {
      modal.classList.remove('open');
      modalFocus.closeModal(modal, { restoreFocus: false });
    }

    if (!options.skipQuerySync) {
      syncModeQueryParam(appMode);
    }

    updateModeUI();
    if (isCollectionMode()) {
      showCatalogLoader(false);
      renderCategoryPills();
      renderAll();
    } else if (!hasLoadedCatalog) {
      showCatalogLoader(true);
    } else {
      showCatalogLoader(false);
      renderCategoryPills();
      renderAll();
    }
  }

  function resetAppStateForCatalog(preserveSearch) {
    if (!preserveSearch) {
      state.search = '';
      mediaCtrl.clearTrackMatches();
      const searchInput = document.getElementById('searchInput');
      if (searchInput) searchInput.value = '';
      const clearBtn = document.getElementById('clearSearchBtn');
      if (clearBtn) clearBtn.classList.remove('visible');
    }
    state.category = 'All';
    state.huntingOnly = false;
    state.viewMode = 'grid';
    state.acquiredMap = {};
    state.coverCache = {};
    state.lightboxIndex = 0;
    pageByMode.hunt = 1;
    mediaCtrl.resetAllQueues();
    mediaCtrl.resetLightboxTrackUi();

    const huntBtn = document.getElementById('huntingOnlyBtn');
    if (huntBtn) huntBtn.classList.remove('btn-active-filter');
  }

  function syncQueryParamUrl(catalogUrl) {
    try {
      if (window.history && typeof window.history.replaceState === 'function' && window.location) {
        const params = new URLSearchParams(window.location.search || '');
        if (catalogUrl) {
          params.set('catalog', catalogUrl);
        } else {
          params.delete('catalog');
        }
        const basePath = window.location.pathname || '';
        const queryStr = params.toString();
        window.history.replaceState(null, '', queryStr ? basePath + '?' + queryStr : basePath);
      }
    } catch (e) {
      // Ignore sandboxed history errors
    }
  }

  function buildShareUrl(catalogUrl) {
    const origin = window.location && window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
    const pathname = (window.location && window.location.pathname) || '';
    return origin + pathname + '?catalog=' + encodeURIComponent(catalogUrl);
  }

  function applyValidatedCatalog(catalog, options) {
    const opts = options || {};
    if (typeof validateCatalog === 'function') {
      const validation = validateCatalog(catalog);
      if (!validation.valid) {
        throw new Error('Catalog validation failed: ' + validation.errors.join('; '));
      }
    }

    clearErrorBanner();

    if (opts.sourceUrl) {
      activeCatalogUrl = opts.sourceUrl;
      activeCatalogLabel = 'Active catalog URL: ' + opts.sourceUrl;
      if (typeof storage.setActiveCatalogUrl === 'function') {
        storage.setActiveCatalogUrl(opts.sourceUrl);
      }
      syncQueryParamUrl(opts.sourceUrl);
    } else if (opts.fileName) {
      activeCatalogUrl = null;
      activeCatalogLabel = 'Active local file: ' + opts.fileName;
      if (typeof storage.clearActiveCatalogUrl === 'function') {
        storage.clearActiveCatalogUrl();
      }
      syncQueryParamUrl(null);
    } else {
      activeCatalogUrl = null;
      activeCatalogLabel = null;
    }

    const preserveCollection = syncCtrl.isSuppressSyncPush() && isCollectionMode();
    resetAppStateForCatalog(preserveCollection);
    applyCatalogData(catalog, opts);
    mergeHuntAdditionsIntoActiveCatalog();
    const hadExistingChecklist = safeGetItem(CHECKLIST_KEY) !== null;
    loadStateFromStorage();

    // Only seed Got it? = TRUE from a Sheet when no local/synced checklist baseline exists yet
    // so user unchecks in Disk Crate or cloud D1 stay authoritative across Sheet reloads.
    if (!hadExistingChecklist && opts.sheetChecklist && typeof opts.sheetChecklist === 'object') {
      let addedFromSheet = false;
      Object.keys(opts.sheetChecklist).forEach(function (id) {
        if (opts.sheetChecklist[id] && !state.acquiredMap[id]) {
          state.acquiredMap[id] = true;
          addedFromSheet = true;
        }
      });
      if (addedFromSheet) {
        safeSetItem(CHECKLIST_KEY, JSON.stringify(state.acquiredMap));
      }
    }

    document.getElementById('viewModeLabel').textContent = state.viewMode === 'single' ? 'Grid View' : '1-Col View';
    hasLoadedCatalog = true;
    if (isCollectionMode() && !preserveCollection) {
      appMode = 'hunt';
      syncModeQueryParam('hunt');
    }
    updateModeUI();
    showCatalogLoader(false);
    renderCategoryPills();
    renderAll();
    if (!syncCtrl.isSuppressSyncPush() && opts.sourceUrl) {
      scheduleCloudPush();
    }
  }

  function isCatalogIndex(data) {
    return Boolean(
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      Array.isArray(data.catalogs) &&
      !Array.isArray(data.items)
    );
  }

  function applyCatalogIndex(data, normalizedUrl, labelPrefix) {
    const baseUrl = normalizedUrl.replace(/\/[^/]*$/, '/');
    activeMetadataBaseUrl = baseUrl;
    customRepoLoaded = true;
    presetsLoaded = true;
    activeCatalogLabel = (labelPrefix || 'Loaded repository index: ') + normalizedUrl;
    clearErrorBanner();
    showCatalogLoader(true);
    const urlInput = document.getElementById('catalogUrlInput');
    if (urlInput) urlInput.value = normalizedUrl;
    renderCatalogPresets(data.catalogs, baseUrl);
    return { type: 'index', url: normalizedUrl, catalogs: data.catalogs };
  }

  function getSheetCacheKey(normalizedUrl) {
    return storage.deriveStoragePrefix({ sourceUrl: normalizedUrl }) + '_sheet_csv_v1';
  }

  function formatDuplicateWarningToast(duplicates, warningOnly) {
    const list = Array.isArray(duplicates) ? duplicates : [];
    const labels = [];
    const seen = new Set();
    list.forEach(function (d) {
      const label = (d && (d.key || d.title)) ? String(d.key || d.title) : '';
      if (label && !seen.has(label) && labels.length < 3) {
        seen.add(label);
        labels.push(label);
      }
    });
    const suffix = labels.length > 0 ? ' (' + labels.join(', ') + ')' : '';
    if (warningOnly) {
      return 'Warning: ' + list.length + ' duplicate catalog entr' + (list.length === 1 ? 'y' : 'ies') + suffix;
    }
    return 'Merged ' + list.length + ' duplicate row' + (list.length === 1 ? '' : 's') + suffix;
  }

  async function loadAndApplyCatalogFromUrl(rawUrl) {
    const normalizedUrl = normalizeCatalogUrl(rawUrl);
    if (!normalizedUrl) {
      throw new Error('Please enter a valid metadata JSON, repository, or Google Sheet URL.');
    }

    if (sheetAdapter && sheetAdapter.isGoogleSheetCsvUrl(normalizedUrl)) {
      const cacheKey = getSheetCacheKey(normalizedUrl);
      let csvText = null;
      let loadedFromOfflineCache = false;

      try {
        const sheetRes = await fetch(normalizedUrl);
        if (!sheetRes.ok) {
          throw new Error('Failed to load catalog from ' + normalizedUrl + ' (HTTP ' + sheetRes.status + ')');
        }
        csvText = await sheetRes.text();
        safeSetItem(cacheKey, csvText);
      } catch (err) {
        const cachedCsv = safeGetItem(cacheKey);
        if (!cachedCsv) throw err;
        csvText = cachedCsv;
        loadedFromOfflineCache = true;
      }

      const sheetParsed = sheetAdapter.parseGoogleSheetCsv(csvText, {
        sourceUrl: normalizedUrl
      });
      applyValidatedCatalog(sheetParsed.catalog, {
        sourceUrl: normalizedUrl,
        sheetChecklist: sheetParsed.sheetChecklist
      });

      const hasDups = Array.isArray(sheetParsed.duplicates) && sheetParsed.duplicates.length > 0;
      const dupMsg = hasDups ? formatDuplicateWarningToast(sheetParsed.duplicates, false) : '';
      if (loadedFromOfflineCache && hasDups) {
        showToast('Loaded cached Google Sheet (offline) · ' + dupMsg);
      } else if (loadedFromOfflineCache) {
        showToast('Loaded cached Google Sheet (offline)');
      } else if (hasDups) {
        showToast(dupMsg);
      }
      return {
        type: 'catalog',
        url: normalizedUrl,
        cached: loadedFromOfflineCache,
        toastShown: Boolean(loadedFromOfflineCache || hasDups)
      };
    }

    const res = await fetch(normalizedUrl);
    if (!res.ok) {
      throw new Error('Failed to load catalog from ' + normalizedUrl + ' (HTTP ' + res.status + ')');
    }

    const data = await res.json();
    if (isCatalogIndex(data)) {
      return applyCatalogIndex(data, normalizedUrl, 'Loaded repository index: ');
    }

    if (data && data.meta && data.meta.googleSheetUrl && sheetAdapter) {
      try {
        const sheetCsvUrl = normalizeCatalogUrl(data.meta.googleSheetUrl);
        if (sheetCsvUrl && sheetAdapter.isGoogleSheetCsvUrl(sheetCsvUrl)) {
          const sheetRes = await fetch(sheetCsvUrl);
          if (sheetRes.ok) {
            const sheetCsvText = await sheetRes.text();
            const sheetParsed = sheetAdapter.parseGoogleSheetCsv(sheetCsvText, {
              sourceUrl: data.meta.googleSheetUrl
            });
            const merged = sheetAdapter.mergeCatalogWithSheet(data, sheetParsed);
            applyValidatedCatalog(merged.catalog, {
              sourceUrl: normalizedUrl,
              sheetChecklist: merged.sheetChecklist
            });
            const hasMergeDups = Array.isArray(merged.duplicates) && merged.duplicates.length > 0;
            if (hasMergeDups) {
              showToast(formatDuplicateWarningToast(merged.duplicates, false));
            }
            return { type: 'catalog', url: normalizedUrl, toastShown: hasMergeDups };
          }
        }
      } catch (err) {
        // Non-fatal offline fallback: still apply base JSON catalog
      }
    }

    const jsonDups =
      sheetAdapter && typeof sheetAdapter.detectCatalogDuplicates === 'function'
        ? sheetAdapter.detectCatalogDuplicates(data && data.items)
        : [];
    applyValidatedCatalog(data, { sourceUrl: normalizedUrl });
    const hasJsonDups = jsonDups.length > 0;
    if (hasJsonDups) {
      showToast(formatDuplicateWarningToast(jsonDups, true));
    }
    return { type: 'catalog', url: normalizedUrl, toastShown: hasJsonDups };
  }

  async function hydrateOwnedFromDb() {
    if (!db || typeof db.getAllOwnedReleases !== 'function') return;
    try {
      const [allRows, meta] = await Promise.all([
        db.getAllOwnedReleases({ includeDeleted: true }),
        typeof db.getSyncMeta === 'function' ? db.getSyncMeta('collectionSync') : null
      ]);
      ownedAllReleases = Array.isArray(allRows) ? allRows : [];
      ownedReleases = ownedAllReleases.filter(function (r) {
        return r && (r.deletedAt === null || r.deletedAt === undefined);
      });
      if (meta && meta.lastOwnedSheetUrl) {
        syncCtrl.setOwnedSheetUrl(String(meta.lastOwnedSheetUrl));
      }
      syncCtrl.syncOwnedSheetPrefsFromStorage();
      rebuildOwnedStateAndCovers();
      updateBatchGraduateButton();
      if (hasLoadedCatalog || isCollectionMode()) {
        renderCategoryPills();
        renderAll();
        const modal = document.getElementById('lightboxModal');
        if (modal && modal.classList.contains('open')) {
          renderLightbox();
        }
      }
    } catch (err) {
      // Ignore IndexedDB hydration errors cleanly
    }
  }

  const PAGE_SIZE_KEY = 'disk_crate_page_size_v1';
  const HUNT_SORT_KEY = 'disk_crate_hunt_sort_v1';
  const COLLECTION_SORT_KEY = 'disk_crate_collection_sort_v1';
  const DEFAULT_PAGE_SIZE = appRender.DEFAULT_PAGE_SIZE;
  const THEME_KEY = 'disk_crate_theme_v1';
  const DEFAULT_THEME = 'obi-dark';
  const THEME_PREFS = ['obi-dark', 'washi-light', 'crate-sepia', 'shibuya-night', 'system'];
  const THEME_BTN_MAP = {
    'obi-dark': 'themeBtnObiDark',
    'washi-light': 'themeBtnWashiLight',
    'crate-sepia': 'themeBtnCrateSepia',
    'shibuya-night': 'themeBtnShibuyaNight',
    system: 'themeBtnSystem'
  };
  const THEME_META_COLORS = {
    'obi-dark': '#11100f',
    'washi-light': '#f6f3ec',
    'crate-sepia': '#ede4d3',
    'shibuya-night': '#0d111a'
  };
  const pageByMode = { hunt: 1, collection: 1 };

  const state = {
    search: '',
    category: 'All',
    huntingOnly: false,
    viewMode: 'grid',
    pageSize: DEFAULT_PAGE_SIZE,
    huntSort: 'default',
    collectionSort: 'default',
    themePref: DEFAULT_THEME,
    acquiredMap: {},
    coverCache: {},
    lightboxIndex: 0
  };

  function getCurrentSort() {
    return isCollectionMode() ? state.collectionSort : state.huntSort;
  }

  function normalizeThemePref(raw) {
    return THEME_PREFS.indexOf(raw) !== -1 ? raw : DEFAULT_THEME;
  }

  function resolveAppliedTheme(pref) {
    if (pref !== 'system') return pref;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'washi-light';
    }
    return DEFAULT_THEME;
  }

  function applyTheme(pref, persist) {
    const normalized = normalizeThemePref(pref);
    const applied = resolveAppliedTheme(normalized);
    state.themePref = normalized;
    if (document.documentElement) {
      document.documentElement.setAttribute('data-theme', applied);
      document.documentElement.setAttribute('data-theme-pref', normalized);
    }
    const themeMeta = document.getElementById('themeColorMeta') ||
      (typeof document.querySelector === 'function' ? document.querySelector('meta[name="theme-color"]') : null);
    if (themeMeta && THEME_META_COLORS[applied]) {
      themeMeta.setAttribute('content', THEME_META_COLORS[applied]);
    }
    THEME_PREFS.forEach(function (key) {
      const btn = document.getElementById(THEME_BTN_MAP[key]);
      if (btn) {
        const isActive = key === normalized;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
      }
    });
    if (persist) {
      safeSetItem(THEME_KEY, normalized);
    }
  }

  function getCurrentPage() {
    return isCollectionMode() ? pageByMode.collection : pageByMode.hunt;
  }

  function setCurrentPage(page) {
    if (isCollectionMode()) pageByMode.collection = page;
    else pageByMode.hunt = page;
  }

  function renderPager(pageInfo) {
    appRender.renderPager(pageInfo, state.pageSize);
  }

  function scrollToGridTop() {
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  function getActivePaginatedSource() {
    const filtered = getFilteredAlbums();
    return isCollectionMode() ? filtered : filtered.filter(function (a) { return !a.digitalOnly; });
  }

  function goToPage(nextPage) {
    const info = appRender.paginateList(getActivePaginatedSource(), nextPage, state.pageSize);
    if (info.page === getCurrentPage()) return;
    setCurrentPage(info.page);
    mediaCtrl.clearPendingQueue();
    renderAll();
    scrollToGridTop();
  }

  function getCurrentPageFirstLightboxIndex(filtered) {
    if (isCollectionMode()) {
      return appRender.paginateList(filtered, getCurrentPage(), state.pageSize).startIdx;
    }
    const phys = filtered.filter(function (a) { return !a.digitalOnly; });
    const pageInfo = appRender.paginateList(phys, getCurrentPage(), state.pageSize);
    return pageInfo.slice.length > 0 ? filtered.indexOf(pageInfo.slice[0]) : 0;
  }

  function syncPageToLightboxItem(filtered, lightboxIdx) {
    if (state.pageSize <= 0) return;
    const item = filtered[lightboxIdx];
    let itemPos = lightboxIdx;
    if (!isCollectionMode()) {
      if (item.digitalOnly) return;
      itemPos = filtered.filter(function (a) { return !a.digitalOnly; }).indexOf(item);
    }
    const targetPage = Math.floor(itemPos / state.pageSize) + 1;
    if (targetPage !== getCurrentPage()) {
      setCurrentPage(targetPage);
      renderAll();
    }
  }

  let toastTimer = null;
  let toastActionHandler = null;
  let toastSeq = 0;

  function hideToast() {
    const el = document.getElementById('toast');
    const actionBtn = document.getElementById('toastActionBtn');
    clearTimeout(toastTimer);
    toastActionHandler = null;
    if (el) el.classList.remove('show', 'has-action');
    if (actionBtn) {
      actionBtn.classList.add('hidden');
      actionBtn.textContent = '';
    }
  }

  function showToast(msg, options) {
    const el = document.getElementById('toast');
    if (!el) return;
    const opts = options && typeof options === 'object' ? options : null;
    const msgEl = document.getElementById('toastMessage');
    const actionBtn = document.getElementById('toastActionBtn');
    toastSeq++;
    if (msgEl) msgEl.textContent = msg;
    if (el.nodeType !== 1) el.textContent = msg;

    const hasAction = Boolean(opts && opts.actionLabel && typeof opts.onAction === 'function');
    toastActionHandler = hasAction ? opts.onAction : null;
    if (actionBtn) {
      actionBtn.textContent = hasAction ? String(opts.actionLabel) : '';
      actionBtn.classList.toggle('hidden', !hasAction);
    }
    el.classList.toggle('has-action', hasAction);
    el.classList.add('show');

    clearTimeout(toastTimer);
    const duration = opts && typeof opts.durationMs === 'number' && opts.durationMs > 0
      ? opts.durationMs
      : (hasAction ? 5500 : 2100);
    toastTimer = setTimeout(hideToast, duration);
  }

  function loadStateFromStorage() {
    storage.purgeLegacyCoverCaches(ACTIVE_STORAGE_CONTEXT);

    const savedView = safeGetItem(VIEW_MODE_KEY);
    if (savedView === 'single' || savedView === 'grid') {
      state.viewMode = savedView;
    }

    if (safeGetItem(NOTE_DISMISSED_KEY) === '1') {
      document.getElementById('digitalNoteBanner').classList.add('hidden');
      document.getElementById('compactCountBar').classList.remove('hidden');
    }

    const rawChecklist = safeGetItem(CHECKLIST_KEY);
    if (rawChecklist) {
      try {
        const parsed = JSON.parse(rawChecklist);
        if (Array.isArray(parsed)) {
          parsed.forEach(function (entry) {
            if (entry && entry.id && entry.checked) {
              state.acquiredMap[entry.id] = true;
            }
          });
        } else if (parsed && typeof parsed === 'object') {
          state.acquiredMap = parsed;
        }
      } catch (e) {}
    }

    const rawCache = safeGetItem(COVER_CACHE_KEY);
    if (rawCache) {
      try {
        const parsedCache = JSON.parse(rawCache);
        if (parsedCache && typeof parsedCache === 'object') {
          state.coverCache = parsedCache;
        }
      } catch (e) {}
    }
  }

  function saveChecklistSync() {
    const rawChecklist = safeGetItem(CHECKLIST_KEY);
    if (rawChecklist) {
      try {
        const parsed = JSON.parse(rawChecklist);
        if (Array.isArray(parsed)) {
          const updated = parsed.map(function (entry) {
            return Object.assign({}, entry, { checked: !!state.acquiredMap[entry.id] });
          });
          safeSetItem(CHECKLIST_KEY, JSON.stringify(updated));
          return;
        }
      } catch (e) {}
    }
    safeSetItem(CHECKLIST_KEY, JSON.stringify(state.acquiredMap));
  }

  function saveCoverCache() {
    if (isCollectionMode()) return;
    safeSetItem(COVER_CACHE_KEY, JSON.stringify(state.coverCache));
  }

  async function upsertLocalOwnedState(savedRecord) {
    if (!savedRecord || !savedRecord.id) return;
    let replaced = false;
    const nextAll = ownedAllReleases.map(function (r) {
      if (r && r.id === savedRecord.id) {
        replaced = true;
        return savedRecord;
      }
      return r;
    });
    if (!replaced) nextAll.push(savedRecord);
    ownedAllReleases = nextAll;
    ownedReleases = nextAll.filter(function (r) {
      return r && (r.deletedAt === null || r.deletedAt === undefined);
    });
    rebuildOwnedStateAndCovers();
    updateBatchGraduateButton();
  }

  async function persistOwnedCoverChange(releaseId) {
    const owned = findOwnedById(releaseId);
    if (!owned || !db || typeof db.putOwnedRelease !== 'function') return;
    const cacheEntry = collectionCoverCache[releaseId];
    let customCovers = null;
    let selectedVariant = null;
    if (cacheEntry && Array.isArray(cacheEntry.variants) && cacheEntry.variants.length > 0) {
      const customVars = [];
      let customSel = 0;
      cacheEntry.variants.forEach(function (v, idx) {
        if (v && v.source === 'custom' && v.url) {
          if (idx === (cacheEntry.selectedIndex || 0)) customSel = customVars.length;
          customVars.push({
            url: v.url,
            label: v.label || 'Custom Jacket',
            catNo: v.catNo || '',
            source: 'custom',
            isRegular: !!v.isRegular
          });
        }
      });
      if (customVars.length > 0) {
        customCovers = { variants: customVars, selectedIndex: customSel };
      }
      const selIdx = Math.max(0, Math.min(cacheEntry.selectedIndex || 0, cacheEntry.variants.length - 1));
      const activeVar = cacheEntry.variants[selIdx];
      if (activeVar && activeVar.url) {
        selectedVariant = { url: activeVar.url, selectedIndex: selIdx, label: activeVar.label || '' };
      }
    }

    const updated = Object.assign({}, owned, {
      clientUpdatedAt: Date.now(),
      dirty: 1
    });
    if (customCovers) updated.customCovers = customCovers;
    else delete updated.customCovers;
    if (selectedVariant) updated.selectedVariant = selectedVariant;
    else delete updated.selectedVariant;

    const stored = await db.putOwnedRelease(updated);
    await upsertLocalOwnedState(stored || updated);
    scheduleCollectionSync();
  }

  async function syncOwnedReleaseTracksChange(item, tracks, trackSource) {
    if (!isCollectionMode() || !item || !db || typeof db.putOwnedRelease !== 'function') return;
    const owned = findOwnedById(item.id);
    if (!owned) return;
    const updated = Object.assign({}, owned, {
      clientUpdatedAt: Date.now(),
      dirty: 1
    });
    if (Array.isArray(tracks) && tracks.length > 0) {
      updated.tracks = tracks;
      updated.trackSource = trackSource || 'manual';
    } else {
      delete updated.tracks;
      delete updated.trackSource;
    }
    const stored = await db.putOwnedRelease(updated);
    await upsertLocalOwnedState(stored || updated);
    scheduleCollectionSync();
  }

  async function undoSoftDeleteOwnedRelease(snapshot, savedCoverEntry) {
    if (!snapshot || !snapshot.id || !db || typeof db.putOwnedRelease !== 'function') return false;
    const ts = Date.now();
    const restored = Object.assign({}, snapshot, {
      deletedAt: null,
      clientUpdatedAt: ts,
      dirty: 1
    });
    const stored = await db.putOwnedRelease(restored);
    if (savedCoverEntry) {
      collectionCoverCache[restored.id] = savedCoverEntry;
    }
    await upsertLocalOwnedState(stored || restored);
    renderCategoryPills();
    renderAll();
    const modal = document.getElementById('lightboxModal');
    if (isCollectionMode() && modal && modal.classList.contains('open')) {
      const visible = getFilteredAlbums();
      const idx = visible.findIndex(function (x) { return x && x.id === restored.id; });
      if (idx >= 0) {
        state.lightboxIndex = idx;
        renderLightbox();
      }
    }
    scheduleCollectionSync();
    showToast('Restored ' + (restored.catNo || restored.title || 'release') + ' to Collection');
    return true;
  }

  async function softDeleteOwnedRelease(releaseId) {
    const owned = findOwnedById(releaseId);
    if (!owned || !db || typeof db.putOwnedRelease !== 'function') return false;
    const savedSnapshot = JSON.parse(JSON.stringify(owned));
    const savedCoverEntry = collectionCoverCache[releaseId]
      ? JSON.parse(JSON.stringify(collectionCoverCache[releaseId]))
      : null;
    const ts = Date.now();
    const tombstone = Object.assign({}, owned, {
      deletedAt: ts,
      clientUpdatedAt: ts,
      dirty: 1
    });
    const stored = await db.putOwnedRelease(tombstone);
    delete collectionCoverCache[releaseId];
    await upsertLocalOwnedState(stored || tombstone);
    renderCategoryPills();
    renderAll();
    const modal = document.getElementById('lightboxModal');
    if (modal && modal.classList.contains('open')) {
      const remaining = getFilteredAlbums();
      if (remaining.length === 0) {
        closeLightbox();
      } else {
        if (state.lightboxIndex >= remaining.length) state.lightboxIndex = remaining.length - 1;
        renderLightbox();
      }
    }
    scheduleCollectionSync();
    showToast('Removed ' + (owned.catNo || owned.title || 'release') + ' from Collection', {
      actionLabel: 'Undo',
      durationMs: 6000,
      onAction: function () {
        return undoSoftDeleteOwnedRelease(savedSnapshot, savedCoverEntry);
      }
    });
    return true;
  }

  const syncCtrl = appSyncMod.createAppSyncController({
    getModules: function () { return { storage: storage, db: db, sync: sync, sheetAdapter: sheetAdapter }; },
    getCatalogSyncContext: function () {
      return {
        activeCatalogUrl: activeCatalogUrl,
        activeStoragePrefix: activeStoragePrefix,
        hasLoadedCatalog: hasLoadedCatalog,
        state: state,
        catalogMeta: CATALOG_META,
        albums: ALBUMS
      };
    },
    isCollectionMode: isCollectionMode,
    getActiveWritableGoogleSheetUrl: getActiveWritableGoogleSheetUrl,
    hydrateOwnedFromDb: hydrateOwnedFromDb,
    isCatalogIndex: isCatalogIndex,
    applyCatalogIndex: applyCatalogIndex,
    showToast: showToast,
    copyText: copyText,
    getSheetSyncSecondTabSupported: function () { return sheetSyncOwnedSecondTabSupported; },
    setSheetSyncSecondTabSupported: function (val) { sheetSyncOwnedSecondTabSupported = Boolean(val); },
    loadSheetSyncBotInfo: loadSheetSyncBotInfo
  });

  function scheduleCloudPush() {
    syncCtrl.scheduleCloudPush();
  }

  function scheduleCollectionSync() {
    syncCtrl.scheduleCollectionSync();
  }

  function getSelectedCacheVariantUrl(entry) {
    if (!entry || !Array.isArray(entry.variants) || entry.variants.length === 0) return '';
    const idx = Math.max(0, Math.min(entry.selectedIndex || 0, entry.variants.length - 1));
    return (entry.variants[idx] && entry.variants[idx].url) || '';
  }

  function getActiveLightboxItem() {
    const filtered = getFilteredAlbums();
    return filtered[state.lightboxIndex] || null;
  }

  function getEffectiveTracksInfo(item) {
    return mediaCtrl.getEffectiveTracksInfo(item);
  }

  function resolveCoverForAlbum(item, targetMode) {
    return mediaCtrl.resolveCoverForAlbum(item, targetMode);
  }

  function getHuntCrossRef(item) {
    if (isCollectionMode() || !collectionMod || !ownedIndex || ownedIndex.activeCount === 0 || !item) {
      return null;
    }
    const eff = getEffectiveTracksInfo(item);
    return collectionMod.crossReferenceHuntItem(item, ownedIndex, eff.tracks, trackResolver);
  }

  function renderLightboxTracksPanel(item, xrefOverride) {
    const tui = mediaCtrl.getTrackUiState();
    appRender.renderLightboxTracksPanel(item, {
      getTrackReleaseKey: mediaCtrl.getTrackReleaseKey,
      getEffectiveTracksInfo: mediaCtrl.getEffectiveTracksInfo,
      trackFetchInFlight: tui.trackFetchInFlight,
      trackFetchAttempted: tui.trackFetchAttempted,
      tracksExpanded: tui.tracksExpanded,
      trackEditorOpen: tui.trackEditorOpen,
      xrefOverride: xrefOverride,
      getHuntCrossRef: getHuntCrossRef,
      escapeHTML: escapeHTML,
      formatDurationMs: trackResolver && typeof trackResolver.formatDurationMs === 'function'
        ? trackResolver.formatDurationMs
        : null
    });
  }

  function getFilteredAlbums() {
    mediaCtrl.clearTrackMatches();
    if (isCollectionMode()) {
      const matchedCol = ownedDisplayItems.filter(function (item) {
        if (collectionCategory !== 'All' && item.category !== collectionCategory) {
          return false;
        }
        if (collectionQuickFilter === 'has-tracks') {
          if (getEffectiveTracksInfo(item).tracks.length === 0) return false;
        } else if (collectionQuickFilter === 'missing-tracks') {
          if (getEffectiveTracksInfo(item).tracks.length > 0) return false;
        } else if (collectionQuickFilter === 'has-notes') {
          if (!((item.notes && item.notes.trim()) || (item.purchaseShop && item.purchaseShop.trim()))) {
            return false;
          }
        }
        if (state.search) {
          const hay = [
            item.artist,
            item.artistJa,
            item.title,
            item.titleJa,
            item.catalog,
            item.catNo,
            item.editionLabel,
            item.barcode,
            item.purchaseShop,
            item.purchasePrice,
            item.purchaseDate,
            item.notes,
            item.category
          ].join(' ').toLowerCase();
          if (hay.indexOf(state.search) === -1) {
            const trackTitleMatch = mediaCtrl.findMatchedTrackTitle(item, state.search);
            if (!trackTitleMatch) return false;
            mediaCtrl.setTrackMatch(item.id, trackTitleMatch);
          }
        }
        return true;
      });
      return typeof appRender.sortItemsForMode === 'function'
        ? appRender.sortItemsForMode(matchedCol, state.collectionSort, 'collection')
        : matchedCol;
    }

    const matchedHunt = ALBUMS.filter(function (item) {
      if (state.category !== 'All' && item.category !== state.category) {
        return false;
      }
      if (state.huntingOnly && state.acquiredMap[item.id]) {
        return false;
      }
      if (state.search) {
        const hay = [
          item.artist,
          item.artistJa,
          item.title,
          item.titleJa,
          item.catalog,
          item.regCatNo,
          item.barcode,
          item.filing,
          item.kana
        ].join(' ').toLowerCase();
        if (hay.indexOf(state.search) === -1) {
          const trackTitleMatch = mediaCtrl.findMatchedTrackTitle(item, state.search);
          if (!trackTitleMatch) {
            return false;
          }
          mediaCtrl.setTrackMatch(item.id, trackTitleMatch);
        }
      }
      return true;
    });
    return typeof appRender.sortItemsForMode === 'function'
      ? appRender.sortItemsForMode(matchedHunt, state.huntSort, 'hunt')
      : matchedHunt;
  }

  function buildCoverInnerHTML(item) {
    return appRender.buildCoverInnerHTML(item, {
      buildJewelCaseDataURI: buildJewelCaseDataURI,
      activeVariant: mediaCtrl.getActiveVariant(item),
      escapeHTML: escapeHTML,
      escapeAttr: escapeAttr
    });
  }

  function buildSingleVariantPillsHTML(item) {
    return appRender.buildSingleVariantPillsHTML(item, {
      activeVariant: mediaCtrl.getActiveVariant(item),
      escapeHTML: escapeHTML
    });
  }

  const mediaCtrl = appMediaMod.createAppMediaController({
    getModules: function () { return { db: db, coverResolver: coverResolver, trackResolver: trackResolver }; },
    getState: function () { return state; },
    isCollectionMode: isCollectionMode,
    getActiveCoverCache: getActiveCoverCache,
    getCollectionCoverCache: function () { return collectionCoverCache; },
    findActiveItemById: findActiveItemById,
    getOwnedReleases: function () { return ownedReleases; },
    hasLoadedCatalog: function () { return hasLoadedCatalog; },
    rebuildOwnedStateAndCovers: rebuildOwnedStateAndCovers,
    saveCoverCache: saveCoverCache,
    persistOwnedCoverChange: persistOwnedCoverChange,
    syncOwnedReleaseTracksChange: syncOwnedReleaseTracksChange,
    scheduleCloudPush: scheduleCloudPush,
    getFilteredAlbums: getFilteredAlbums,
    getActiveLightboxItem: getActiveLightboxItem,
    renderAll: renderAll,
    renderLightbox: renderLightbox,
    renderLightboxTracksPanel: renderLightboxTracksPanel,
    buildCoverInnerHTML: buildCoverInnerHTML,
    buildSingleVariantPillsHTML: buildSingleVariantPillsHTML,
    showToast: showToast
  });

  const collectionModalsCtrl = appCollectionModalsMod.createCollectionModalsController({
    getModules: function () {
      return {
        db: db,
        trackResolver: trackResolver,
        sync: sync,
        sheetAdapter: sheetAdapter,
        collectionMod: collectionMod,
        coverResolver: coverResolver
      };
    },
    normalizeCatalogUrl: normalizeCatalogUrl,
    openModalFocus: modalFocus.openModal,
    closeModalFocus: modalFocus.closeModal,
    getAlbums: function () { return ALBUMS; },
    getState: function () { return state; },
    isCollectionMode: isCollectionMode,
    getCollectionCategory: function () { return collectionCategory; },
    getOwnedReleases: function () { return ownedReleases; },
    getOwnedAllReleases: function () { return ownedAllReleases; },
    getOwnedIndex: function () { return ownedIndex; },
    findOwnedById: findOwnedById,
    getActiveLightboxItem: getActiveLightboxItem,
    getActiveVariant: mediaCtrl.getActiveVariant,
    getEffectiveTracksInfo: getEffectiveTracksInfo,
    getSelectedCacheVariantUrl: getSelectedCacheVariantUrl,
    setManualTracksEntry: mediaCtrl.setManualTracksEntry,
    upsertLocalOwnedState: upsertLocalOwnedState,
    softDeleteOwnedRelease: softDeleteOwnedRelease,
    hydrateOwnedFromDb: hydrateOwnedFromDb,
    renderCategoryPills: renderCategoryPills,
    renderAll: renderAll,
    renderLightbox: renderLightbox,
    copyText: copyText,
    showToast: showToast,
    getActiveWritableGoogleSheetUrl: getActiveWritableGoogleSheetUrl,
    getSheetSyncBotInfo: function () {
      return {
        sheetSyncBotEmail: sheetSyncBotEmail,
        sheetSyncOwnedSecondTabSupported: sheetSyncOwnedSecondTabSupported
      };
    },
    setSheetSyncSecondTabSupported: function (val) { sheetSyncOwnedSecondTabSupported = Boolean(val); },
    renderSheetSyncBotBanner: renderSheetSyncBotBanner,
    loadSheetSyncBotInfo: loadSheetSyncBotInfo,
    syncController: syncCtrl
  });

  function openReleaseFormModal(prefill, headingText) {
    collectionModalsCtrl.openReleaseFormModal(prefill, headingText);
  }

  function openReleaseFormForEdit(releaseId) {
    collectionModalsCtrl.openReleaseFormForEdit(releaseId);
  }

  function toggleAcquired(id) {
    if (state.acquiredMap[id]) {
      delete state.acquiredMap[id];
    } else {
      state.acquiredMap[id] = true;
    }
    saveChecklistSync();
    updateBatchGraduateButton();
    renderAll();
    if (document.getElementById('lightboxModal').classList.contains('open')) {
      renderLightbox();
    }
    scheduleCloudPush();
  }

  function renderCategoryPills() {
    appRender.renderCategoryPills({
      colMode: isCollectionMode(),
      ownedDisplayItems: ownedDisplayItems,
      collectionCategory: collectionCategory,
      onResetCollectionCategory: function () { collectionCategory = 'All'; },
      categories: CATEGORIES,
      albums: ALBUMS,
      activeHuntCategory: state.category,
      escapeHTML: escapeHTML,
      escapeAttr: escapeAttr
    });
  }

  function buildCardHTML(item, lightboxIdx) {
    return appRender.buildCardHTML(item, lightboxIdx, {
      colMode: isCollectionMode(),
      state: state,
      inFlightIds: mediaCtrl.getInFlightIds(),
      trackMatchesByAlbumId: mediaCtrl.getTrackMatchesByAlbumId(),
      getEffectiveTracksInfo: getEffectiveTracksInfo,
      getHuntCrossRef: getHuntCrossRef,
      buildCoverInnerHTML: buildCoverInnerHTML,
      buildSingleVariantPillsHTML: buildSingleVariantPillsHTML,
      escapeHTML: escapeHTML,
      escapeAttr: escapeAttr
    });
  }

  function renderAll() {
    const colMode = isCollectionMode();
    const gridEl = document.getElementById('albumGrid');
    const digSection = document.getElementById('digitalOnlySection');
    const digGrid = document.getElementById('digitalGrid');
    const emptyBox = document.getElementById('emptyState');
    const layoutClass = state.viewMode === 'single' ? 'cd-single-col' : 'cd-grid';

    if (colMode) {
      const totalReleases = ownedDisplayItems.length;
      const totalTracks = ownedDisplayItems.reduce(function (sum, it) {
        return sum + getEffectiveTracksInfo(it).tracks.length;
      }, 0);
      document.getElementById('progressBadge').textContent =
        totalReleases + (totalReleases === 1 ? ' release' : ' releases') + ' · ' +
        totalTracks + (totalTracks === 1 ? ' track' : ' tracks');

      const filtered = getFilteredAlbums();
      const pageInfo = appRender.paginateList(filtered, getCurrentPage(), state.pageSize);
      setCurrentPage(pageInfo.page);
      renderPager(pageInfo);

      const countLabel = 'Showing ' + filtered.length + ' of ' + totalReleases + ' owned releases';
      document.getElementById('visibleCountText').textContent = countLabel;
      document.getElementById('visibleCountTextAlt').textContent = countLabel;

      digGrid.innerHTML = '';
      digSection.classList.add('hidden');

      if (filtered.length === 0) {
        gridEl.innerHTML = '';
        gridEl.classList.add('hidden');
        emptyBox.classList.remove('hidden');
        return;
      }
      emptyBox.classList.add('hidden');
      gridEl.classList.remove('hidden');
      gridEl.className = layoutClass;
      gridEl.innerHTML = pageInfo.slice.map(function (item, idx) {
        return buildCardHTML(item, pageInfo.startIdx + idx);
      }).join('');
      mediaCtrl.attachImageErrorHandlers(document);
      mediaCtrl.observeCards();
      return;
    }

    const physicalAll = ALBUMS.filter(function (a) { return !a.digitalOnly; });
    const acquiredPhysical = physicalAll.filter(function (a) { return !!state.acquiredMap[a.id]; }).length;
    document.getElementById('progressBadge').textContent = acquiredPhysical + ' / ' + physicalAll.length;
    updateBatchGraduateButton();

    const filtered = getFilteredAlbums();
    const physicalFiltered = filtered.filter(function (a) { return !a.digitalOnly; });
    const digitalFiltered = filtered.filter(function (a) { return !!a.digitalOnly; });
    const pageInfo = appRender.paginateList(physicalFiltered, getCurrentPage(), state.pageSize);
    setCurrentPage(pageInfo.page);
    renderPager(pageInfo);

    const countLabel = digitalFiltered.length > 0
      ? 'Showing ' + physicalFiltered.length + ' physical + ' + digitalFiltered.length + ' digital-only'
      : 'Showing ' + physicalFiltered.length + ' of ' + physicalAll.length + ' physical covers';
    document.getElementById('visibleCountText').textContent = countLabel;
    document.getElementById('visibleCountTextAlt').textContent = countLabel;

    if (filtered.length === 0) {
      gridEl.classList.add('hidden');
      digSection.classList.add('hidden');
      emptyBox.classList.remove('hidden');
      return;
    }
    emptyBox.classList.add('hidden');

    if (physicalFiltered.length > 0) {
      gridEl.classList.remove('hidden');
      gridEl.className = layoutClass;
      gridEl.innerHTML = pageInfo.slice.map(function (item) {
        const lbIdx = filtered.indexOf(item);
        return buildCardHTML(item, lbIdx);
      }).join('');
    } else {
      gridEl.innerHTML = '';
      gridEl.classList.add('hidden');
    }

    if (digitalFiltered.length > 0) {
      digSection.classList.remove('hidden');
      document.getElementById('digitalSectionCount').textContent = digitalFiltered.length + ' DIGITAL ' + (digitalFiltered.length === 1 ? 'TRACK' : 'TRACKS');
      digGrid.className = layoutClass;
      digGrid.innerHTML = digitalFiltered.map(function (item) {
        const lbIdx = filtered.findIndex(function (f) { return f.id === item.id; });
        return buildCardHTML(item, lbIdx);
      }).join('');
    } else {
      digGrid.innerHTML = '';
      digSection.classList.add('hidden');
    }

    mediaCtrl.attachImageErrorHandlers(document);
    mediaCtrl.observeCards();
  }

  // Lightbox Functions
  function openLightbox(idx) {
    const filtered = getFilteredAlbums();
    if (filtered.length === 0) return;
    const modal = document.getElementById('lightboxModal');
    const isAlreadyOpen = modal.classList.contains('open');
    const prevIdx = state.lightboxIndex;
    const nextIdx = Math.max(0, Math.min(idx, filtered.length - 1));
    state.lightboxIndex = nextIdx;
    syncPageToLightboxItem(filtered, nextIdx);
    modal.classList.add('open');
    const direction = isAlreadyOpen && nextIdx !== prevIdx
      ? (nextIdx > prevIdx ? 'next' : 'prev')
      : 'flip';
    renderLightbox(direction);
    if (!isAlreadyOpen) {
      modalFocus.openModal(modal, {
        initialFocusEl: document.getElementById('closeLightboxBtn'),
        onEscape: closeLightbox,
        ignoreEscapeInInputs: true
      });
    }
  }

  function closeLightbox() {
    const modal = document.getElementById('lightboxModal');
    if (modal) {
      modal.classList.remove('open');
      modalFocus.closeModal(modal);
    }
  }

  function stepLightbox(delta) {
    const filtered = getFilteredAlbums();
    if (filtered.length === 0) return;
    state.lightboxIndex = (state.lightboxIndex + delta + filtered.length) % filtered.length;
    syncPageToLightboxItem(filtered, state.lightboxIndex);
    renderLightbox(delta >= 0 ? 'next' : 'prev');
  }

  function renderLightbox(direction) {
    appRender.renderLightbox({
      direction: direction,
      filtered: getFilteredAlbums(),
      state: state,
      colMode: isCollectionMode(),
      closeLightbox: closeLightbox,
      enqueueCoverLookup: mediaCtrl.enqueueCoverLookup,
      syncTrackUiForLightboxItem: mediaCtrl.syncTrackUiForLightboxItem,
      getHuntCrossRef: getHuntCrossRef,
      buildCoverInnerHTML: buildCoverInnerHTML,
      attachImageErrorHandlers: mediaCtrl.attachImageErrorHandlers,
      triggerCarouselAnimation: mediaCtrl.triggerCarouselAnimation,
      coverResolver: coverResolver,
      getActiveVariant: mediaCtrl.getActiveVariant,
      buildJewelCaseDataURI: buildJewelCaseDataURI,
      escapeHTML: escapeHTML,
      escapeAttr: escapeAttr,
      renderLightboxTracksPanel: renderLightboxTracksPanel
    });
  }

  function copyText(text, customToast) {
    const toastMsg = customToast || ('Copied: ' + text);
    if (window.navigator && window.navigator.clipboard && typeof window.navigator.clipboard.writeText === 'function') {
      window.navigator.clipboard.writeText(text).then(
        function () { showToast(toastMsg); },
        function () { fallbackCopyText(text, toastMsg); }
      );
      return;
    }
    fallbackCopyText(text, toastMsg);
  }

  function fallbackCopyText(text, toastMsg) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(toastMsg || ('Copied: ' + text));
    } catch (e) {
      showToast('Copy failed');
    }
    document.body.removeChild(ta);
  }

  let triggerOpenScannerModal = null;

  function registerPwaServiceWorker() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!nav || !nav.serviceWorker || typeof nav.serviceWorker.register !== 'function') return;
    const loc = typeof window !== 'undefined' ? window.location : null;
    if (!loc) return;
    let protocol = loc.protocol;
    let hostname = loc.hostname;
    if (!protocol && loc.href) {
      try {
        const parsed = new URL(loc.href);
        protocol = parsed.protocol;
        hostname = parsed.hostname;
      } catch (e) {}
    }
    if (protocol !== 'https:' && hostname !== 'localhost' && hostname !== '127.0.0.1') return;

    const hadController = Boolean(nav.serviceWorker.controller);
    let updateToastShown = false;
    function notifyAppUpdateAvailable() {
      if (!hadController || updateToastShown) return;
      updateToastShown = true;
      showToast('App update ready', {
        actionLabel: 'Reload',
        durationMs: 8000,
        onAction: function () {
          if (window.location && typeof window.location.reload === 'function') {
            window.location.reload();
          }
        }
      });
    }

    if (typeof nav.serviceWorker.addEventListener === 'function') {
      nav.serviceWorker.addEventListener('controllerchange', notifyAppUpdateAvailable);
    }

    Promise.resolve(nav.serviceWorker.register('./sw.js', { scope: './' }))
      .then(function (reg) {
        if (!reg) return;
        if (reg.waiting) notifyAppUpdateAvailable();
        if (typeof reg.addEventListener === 'function') {
          reg.addEventListener('updatefound', function () {
            const worker = reg.installing;
            if (worker && typeof worker.addEventListener === 'function') {
              worker.addEventListener('statechange', function () {
                if (worker.state === 'installed') {
                  notifyAppUpdateAvailable();
                }
              });
            }
          });
        }
      })
      .catch(function () {});
  }

  function extractIncomingShareQuery(searchStr) {
    if (!searchStr) return null;
    const params = new URLSearchParams(String(searchStr));
    const title = String(params.get('share_title') || '').trim();
    const text = String(params.get('share_text') || '').trim();
    const url = String(params.get('share_url') || '').trim();
    const parts = [];
    if (title && text.indexOf(title) === -1) parts.push(title);
    if (text) parts.push(text);
    if (url && text.indexOf(url) === -1 && title.indexOf(url) === -1) parts.push(url);
    const combined = parts.join(' ').replace(/\s+/g, ' ').trim();
    return combined || null;
  }

  function stripShareParamsFromUrl() {
    if (!window.history || typeof window.history.replaceState !== 'function' || !window.location) return;
    try {
      const url = new URL(window.location.href);
      let changed = false;
      ['share_title', 'share_text', 'share_url'].forEach(function (key) {
        if (url.searchParams.has(key)) {
          url.searchParams.delete(key);
          changed = true;
        }
      });
      if (changed) {
        window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      }
    } catch (e) {}
  }

  function bindEvents() {
    async function submitCatalogUrl(rawUrl) {
      try {
        const res = await loadAndApplyCatalogFromUrl(rawUrl);
        if (res && res.type === 'index') {
          showToast('Repository presets loaded (' + res.catalogs.length + ')');
        } else if (!res || !res.toastShown) {
          showToast('Catalog loaded successfully');
        }
      } catch (err) {
        showErrorBanner('App Initialization Error: ' + (err && err.message ? err.message : String(err)));
        showCatalogLoader(true);
      }
    }

    document.addEventListener('click', function (e) {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.getAttribute('data-action');

      if (action === 'load-preset') {
        e.stopPropagation();
        const presetUrl = target.getAttribute('data-preset-url');
        const urlInput = document.getElementById('catalogUrlInput');
        if (urlInput && presetUrl) urlInput.value = presetUrl;
        submitCatalogUrl(presetUrl);
      } else if (action === 'set-cat') {
        e.stopPropagation();
        const chosenCat = target.getAttribute('data-cat') || 'All';
        if (isCollectionMode()) {
          collectionCategory = chosenCat;
        } else {
          state.category = chosenCat;
        }
        setCurrentPage(1);
        renderCategoryPills();
        renderAll();
      } else if (action === 'set-col-filter') {
        e.stopPropagation();
        collectionQuickFilter = target.getAttribute('data-filter') || 'all';
        const row = document.getElementById('collectionQuickFilters');
        if (row && typeof row.querySelectorAll === 'function') {
          row.querySelectorAll('[data-filter]').forEach(function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-filter') === collectionQuickFilter);
          });
        }
        pageByMode.collection = 1;
        renderAll();
      } else if (action === 'page-prev') {
        e.stopPropagation();
        goToPage(getCurrentPage() - 1);
      } else if (action === 'page-next') {
        e.stopPropagation();
        goToPage(getCurrentPage() + 1);
      } else if (action === 'page-set') {
        e.stopPropagation();
        goToPage(parseInt(target.getAttribute('data-page'), 10) || 1);
      } else if (action === 'toggle-acq') {
        e.stopPropagation();
        toggleAcquired(target.getAttribute('data-id'));
      } else if (action === 'edit-owned') {
        e.stopPropagation();
        openReleaseFormForEdit(target.getAttribute('data-id'));
      } else if (action === 'delete-owned') {
        e.stopPropagation();
        softDeleteOwnedRelease(target.getAttribute('data-id'));
      } else if (action === 'cycle-one') {
        e.stopPropagation();
        mediaCtrl.handlePerEntryRefresh(target.getAttribute('data-id'), false);
      } else if (action === 'refetch-one') {
        e.stopPropagation();
        mediaCtrl.handlePerEntryRefresh(target.getAttribute('data-id'), true);
      } else if (action === 'step-var') {
        e.stopPropagation();
        const id = target.getAttribute('data-id');
        const delta = parseInt(target.getAttribute('data-delta'), 10) || 1;
        const entry = getActiveCoverCache()[id];
        if (entry && Array.isArray(entry.variants)) {
          mediaCtrl.selectCoverVariant(id, (entry.selectedIndex || 0) + delta);
        }
      } else if (action === 'select-var') {
        e.stopPropagation();
        const id = target.getAttribute('data-id');
        const idx = parseInt(target.getAttribute('data-idx'), 10) || 0;
        mediaCtrl.selectCoverVariant(id, idx);
      } else if (action === 'del-var') {
        e.stopPropagation();
        const id = target.getAttribute('data-id');
        const idx = parseInt(target.getAttribute('data-idx'), 10) || 0;
        const entry = getActiveCoverCache()[id];
        if (entry && Array.isArray(entry.variants)) {
          entry.variants.splice(idx, 1);
          entry.selectedIndex = Math.max(0, Math.min(entry.selectedIndex || 0, entry.variants.length - 1));
          mediaCtrl.refreshCardDOM(id);
          if (isCollectionMode()) {
            persistOwnedCoverChange(id);
          } else {
            saveCoverCache();
            scheduleCloudPush();
          }
          showToast('Removed cover variant');
        }
      } else if (action === 'copy-cat') {
        e.stopPropagation();
        copyText(target.getAttribute('data-catno') || '');
      } else if (action === 'open-lb') {
        const idx = parseInt(target.getAttribute('data-lb-idx'), 10) || 0;
        openLightbox(idx);
      }
    });

    const modeHuntBtn = document.getElementById('modeHuntBtn');
    if (modeHuntBtn) {
      modeHuntBtn.addEventListener('click', function () {
        setAppMode('hunt');
      });
    }

    const modeCollectionBtn = document.getElementById('modeCollectionBtn');
    if (modeCollectionBtn) {
      modeCollectionBtn.addEventListener('click', function () {
        setAppMode('collection');
      });
    }

    const headerToolsBtn = document.getElementById('headerToolsBtn');
    const headerToolsMenu = document.getElementById('headerToolsMenu');
    function setHeaderToolsOpen(open) {
      headerToolsMenu.classList.toggle('hidden', !open);
      headerToolsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function getVisibleHeaderMenuItems() {
      if (!headerToolsMenu || typeof headerToolsMenu.querySelectorAll !== 'function') return [];
      const raw = headerToolsMenu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]');
      return [].slice.call(raw).filter(appRender.isElementVisibleForFocus);
    }
    if (headerToolsBtn && headerToolsMenu) {
      headerToolsBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setHeaderToolsOpen(headerToolsMenu.classList.contains('hidden'));
      });
      headerToolsBtn.addEventListener('keydown', function (e) {
        if (!e || !headerToolsMenu.classList.contains('hidden')) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          setHeaderToolsOpen(true);
          const items = getVisibleHeaderMenuItems();
          if (items.length === 0) {
            setHeaderToolsOpen(false);
            return;
          }
          const targetItem = e.key === 'ArrowDown' ? items[0] : items[items.length - 1];
          if (targetItem && typeof targetItem.focus === 'function') targetItem.focus();
        }
      });
      headerToolsMenu.addEventListener('click', function () {
        setHeaderToolsOpen(false);
      });
      document.addEventListener('click', function (e) {
        if (headerToolsMenu.classList.contains('hidden')) return;
        const wrap = document.getElementById('headerToolsWrap');
        if (wrap && e.target && typeof wrap.contains === 'function' && wrap.contains(e.target)) return;
        setHeaderToolsOpen(false);
      });
    }

    THEME_PREFS.forEach(function (pref) {
      const themeBtn = document.getElementById(THEME_BTN_MAP[pref]);
      if (themeBtn) {
        themeBtn.addEventListener('click', function () {
          applyTheme(pref, true);
        });
      }
    });
    if (typeof window.matchMedia === 'function') {
      const themeMq = window.matchMedia('(prefers-color-scheme: light)');
      if (themeMq && typeof themeMq.addEventListener === 'function') {
        themeMq.addEventListener('change', function () {
          if (state.themePref === 'system') {
            applyTheme('system', false);
          }
        });
      }
    }

    document.getElementById('viewModeBtn').addEventListener('click', function () {
      state.viewMode = state.viewMode === 'grid' ? 'single' : 'grid';
      if (!isCollectionMode()) safeSetItem(VIEW_MODE_KEY, state.viewMode);
      document.getElementById('viewModeLabel').textContent = state.viewMode === 'single' ? 'Grid View' : '1-Col View';
      renderAll();
      if (!isCollectionMode()) scheduleCloudPush();
    });

    const sortSelect = document.getElementById('sortSelect');
    if (sortSelect) {
      sortSelect.addEventListener('change', function () {
        const nextSort = appRender.normalizeSortMode(sortSelect.value, appMode);
        if (isCollectionMode()) {
          state.collectionSort = nextSort;
          safeSetItem(COLLECTION_SORT_KEY, nextSort);
        } else {
          state.huntSort = nextSort;
          safeSetItem(HUNT_SORT_KEY, nextSort);
        }
        setCurrentPage(1);
        mediaCtrl.clearPendingQueue();
        renderAll();
      });
    }

    const pageSizeSelect = document.getElementById('pageSizeSelect');
    pageSizeSelect.addEventListener('change', function () {
      state.pageSize = appRender.parsePageSize(pageSizeSelect.value);
      safeSetItem(PAGE_SIZE_KEY, state.pageSize === 0 ? 'all' : String(state.pageSize));
      setCurrentPage(1);
      mediaCtrl.clearPendingQueue();
      renderAll();
    });

    document.getElementById('huntingOnlyBtn').addEventListener('click', function () {
      state.huntingOnly = !state.huntingOnly;
      this.classList.toggle('btn-active-filter', state.huntingOnly);
      pageByMode.hunt = 1;
      renderAll();
    });

    document.getElementById('refreshAllBtn').addEventListener('click', function () {
      state.coverCache = {};
      mediaCtrl.resetAllQueues();
      safeRemoveItem(COVER_CACHE_KEY);
      renderAll();
      if (document.getElementById('lightboxModal').classList.contains('open')) {
        renderLightbox();
      }
      showToast('Cache cleared — resolving 通常盤 Regular covers first');
    });

    document.getElementById('openCrateFlipBtn').addEventListener('click', function () {
      openLightbox(getCurrentPageFirstLightboxIndex(getFilteredAlbums()));
    });

    const searchInput = document.getElementById('searchInput');
    const clearBtn = document.getElementById('clearSearchBtn');
    searchInput.addEventListener('input', function () {
      state.search = searchInput.value.trim().toLowerCase();
      clearBtn.classList.toggle('visible', !!state.search);
      pageByMode.hunt = 1;
      pageByMode.collection = 1;
      renderAll();
    });

    clearBtn.addEventListener('click', function () {
      searchInput.value = '';
      state.search = '';
      clearBtn.classList.remove('visible');
      pageByMode.hunt = 1;
      pageByMode.collection = 1;
      renderAll();
    });

    document.getElementById('resetFiltersBtn').addEventListener('click', function () {
      searchInput.value = '';
      state.search = '';
      clearBtn.classList.remove('visible');
      if (isCollectionMode()) {
        collectionCategory = 'All';
        collectionQuickFilter = 'all';
        const row = document.getElementById('collectionQuickFilters');
        if (row) {
          row.querySelectorAll('[data-filter]').forEach(function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-filter') === 'all');
          });
        }
      } else {
        state.category = 'All';
        state.huntingOnly = false;
        document.getElementById('huntingOnlyBtn').classList.remove('btn-active-filter');
      }
      setCurrentPage(1);
      renderCategoryPills();
      renderAll();
    });

    document.getElementById('dismissNoteBtn').addEventListener('click', function () {
      document.getElementById('digitalNoteBanner').classList.add('hidden');
      document.getElementById('compactCountBar').classList.remove('hidden');
      safeSetItem(NOTE_DISMISSED_KEY, '1');
      scheduleCloudPush();
    });

    document.getElementById('restoreNoteBtn').addEventListener('click', function () {
      document.getElementById('digitalNoteBanner').classList.remove('hidden');
      document.getElementById('compactCountBar').classList.add('hidden');
      safeRemoveItem(NOTE_DISMISSED_KEY);
      scheduleCloudPush();
    });

    document.getElementById('closeLightboxBtn').addEventListener('click', closeLightbox);
    document.getElementById('lbPrevBtn').addEventListener('click', function () { stepLightbox(-1); });
    document.getElementById('lbNextBtn').addEventListener('click', function () { stepLightbox(1); });

    document.getElementById('lbCatalogBtn').addEventListener('click', function () {
      const filtered = getFilteredAlbums();
      const item = filtered[state.lightboxIndex];
      if (item) copyText(item.regCatNo || item.catalog);
    });

    document.getElementById('lbAcquireBtn').addEventListener('click', function () {
      const filtered = getFilteredAlbums();
      const item = filtered[state.lightboxIndex];
      if (item) toggleAcquired(item.id);
    });

    document.getElementById('lbRefreshCoverBtn').addEventListener('click', function () {
      const filtered = getFilteredAlbums();
      const item = filtered[state.lightboxIndex];
      if (item) mediaCtrl.handlePerEntryRefresh(item.id, true);
    });

    document.getElementById('lbToggleCustomBtn').addEventListener('click', function () {
      document.getElementById('customCoverDrawer').classList.toggle('open');
    });

    document.getElementById('saveCustomCoverBtn').addEventListener('click', function () {
      const filtered = getFilteredAlbums();
      const item = filtered[state.lightboxIndex];
      const url = document.getElementById('customCoverInput').value.trim();
      const label = document.getElementById('customCoverLabel').value || 'Custom Jacket';
      if (!item || !url) return;

      const cache = getActiveCoverCache();
      if (!cache[item.id] || !Array.isArray(cache[item.id].variants)) {
        cache[item.id] = { variants: [], selectedIndex: 0 };
      }
      const variants = cache[item.id].variants;
      const refCat = item.catNo || item.regCatNo || '';
      variants.push({
        url: url,
        label: label,
        catNo: label.indexOf('通常') !== -1 ? refCat : '',
        source: 'custom',
        isRegular: label.indexOf('通常') !== -1
      });
      cache[item.id].selectedIndex = variants.length - 1;
      mediaCtrl.refreshCardDOM(item.id);
      if (isCollectionMode()) {
        persistOwnedCoverChange(item.id);
      } else {
        saveCoverCache();
        scheduleCloudPush();
      }
      document.getElementById('customCoverInput').value = '';
      showToast('Added cover variant: ' + label);
    });

    mediaCtrl.bindTrackEditorEvents();

    const toastActionBtn = document.getElementById('toastActionBtn');
    if (toastActionBtn) {
      toastActionBtn.addEventListener('click', function () {
        const handler = toastActionHandler;
        const seqAtClick = toastSeq;
        toastActionHandler = null;
        if (typeof handler === 'function') {
          Promise.resolve(handler()).finally(function () {
            if (toastSeq === seqAtClick) hideToast();
          });
        } else {
          hideToast();
        }
      });
    }

    const backupModal = document.getElementById('backupModal');
    const backupTextarea = document.getElementById('backupTextarea');

    function closeBackupModal() {
      backupModal.classList.remove('open');
      modalFocus.closeModal(backupModal);
    }

    document.getElementById('backupBtn').addEventListener('click', function () {
      const rawActive = typeof document !== 'undefined' ? document.activeElement : null;
      const triggerEl = (headerToolsMenu && headerToolsBtn && rawActive && typeof headerToolsMenu.contains === 'function' && headerToolsMenu.contains(rawActive))
        ? headerToolsBtn
        : rawActive;
      backupTextarea.value = JSON.stringify({
        checklist: state.acquiredMap,
        covers: state.coverCache,
        viewMode: state.viewMode
      }, null, 2);
      backupModal.classList.add('open');
      modalFocus.openModal(backupModal, {
        initialFocusEl: backupTextarea,
        triggerEl: triggerEl,
        onEscape: closeBackupModal
      });
    });

    document.getElementById('closeBackupBtn').addEventListener('click', closeBackupModal);

    document.getElementById('copyBackupBtn').addEventListener('click', function () {
      copyText(backupTextarea.value);
    });

    document.getElementById('importBackupBtn').addEventListener('click', function () {
      try {
        const parsed = JSON.parse(backupTextarea.value);
        if (parsed.checklist && typeof parsed.checklist === 'object') {
          state.acquiredMap = parsed.checklist;
          saveChecklistSync();
        }
        if (parsed.covers && typeof parsed.covers === 'object') {
          state.coverCache = parsed.covers;
          saveCoverCache();
        }
        if (parsed.viewMode === 'grid' || parsed.viewMode === 'single') {
          state.viewMode = parsed.viewMode;
          safeSetItem(VIEW_MODE_KEY, state.viewMode);
          document.getElementById('viewModeLabel').textContent = state.viewMode === 'single' ? 'Grid View' : '1-Col View';
        }
        renderAll();
        closeBackupModal();
        scheduleCloudPush();
        showToast('Backup restored successfully');
      } catch (err) {
        showToast('Invalid JSON format');
      }
    });

    document.addEventListener('keydown', function (e) {
      if (headerToolsBtn && headerToolsMenu && !headerToolsMenu.classList.contains('hidden')) {
        if (e.key === 'Escape') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          setHeaderToolsOpen(false);
          if (typeof headerToolsBtn.focus === 'function') headerToolsBtn.focus();
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
          const items = getVisibleHeaderMenuItems();
          if (items.length > 0) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            const idx = items.indexOf(document.activeElement);
            let nextIdx;
            if (e.key === 'ArrowDown' || e.key === 'Home') {
              nextIdx = e.key === 'Home' || idx < 0 ? 0 : (idx + 1) % items.length;
            } else {
              nextIdx = e.key === 'End' || idx <= 0 ? items.length - 1 : idx - 1;
            }
            if (items[nextIdx] && typeof items[nextIdx].focus === 'function') {
              items[nextIdx].focus();
            }
          }
          return;
        }
        if (e.key === 'Tab') {
          setHeaderToolsOpen(false);
        }
      }

      if (modalFocus.handleKeydown(e)) return;

      if (document.getElementById('lightboxModal').classList.contains('open')) {
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
        if (e.key === 'Escape') closeLightbox();
        if (e.key === 'ArrowLeft') stepLightbox(-1);
        if (e.key === 'ArrowRight') stepLightbox(1);
        return;
      }

      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !modalFocus.isAnyModalOpen()) {
        const keyTarget = e.target || (typeof document !== 'undefined' ? document.activeElement : null);
        const tag = keyTarget && keyTarget.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (keyTarget && keyTarget.isContentEditable)) {
          return;
        }
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof searchInput.focus === 'function') searchInput.focus();
        if (typeof searchInput.select === 'function') searchInput.select();
      }
    });

    let touchStartX = 0;
    let touchStartY = 0;
    const coverFrame = document.getElementById('lbCoverFrame');
    if (coverFrame) {
      coverFrame.addEventListener('touchstart', function (e) {
        const touch = e.changedTouches && e.changedTouches[0];
        if (!touch) return;
        touchStartX = touch.screenX;
        touchStartY = typeof touch.screenY === 'number' ? touch.screenY : 0;
      }, { passive: true });
      coverFrame.addEventListener('touchend', function (e) {
        const touch = e.changedTouches && e.changedTouches[0];
        if (!touch) return;
        const dx = touch.screenX - touchStartX;
        const dy = typeof touch.screenY === 'number' ? touch.screenY - touchStartY : 0;
        if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
          stepLightbox(dx < 0 ? 1 : -1);
        }
      }, { passive: true });
    }

    // Catalog Metadata Loader Controls
    const openLoaderBtn = document.getElementById('openCatalogLoaderBtn');
    if (openLoaderBtn) {
      openLoaderBtn.addEventListener('click', function () {
        showCatalogLoader(true);
      });
    }

    const closeLoaderBtn = document.getElementById('closeCatalogLoaderBtn');
    if (closeLoaderBtn) {
      closeLoaderBtn.addEventListener('click', function () {
        if (!hasLoadedCatalog) return;
        clearErrorBanner();
        showCatalogLoader(false);
        renderAll();
      });
    }

    const loadUrlBtn = document.getElementById('loadCatalogUrlBtn');
    const urlInput = document.getElementById('catalogUrlInput');
    if (loadUrlBtn && urlInput) {
      loadUrlBtn.addEventListener('click', function () {
        submitCatalogUrl(urlInput.value);
      });
      urlInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitCatalogUrl(urlInput.value);
        }
      });
    }

    const loadFileBtn = document.getElementById('loadCatalogFileBtn');
    const fileInput = document.getElementById('catalogFileInput');
    if (loadFileBtn && fileInput) {
      loadFileBtn.addEventListener('click', function () {
        fileInput.click();
      });
      fileInput.addEventListener('change', async function (e) {
        const files = (e && e.target && e.target.files) || fileInput.files;
        const file = files && files[0];
        if (!file) return;
        try {
          const text = typeof file.text === 'function'
            ? await file.text()
            : await new Promise(function (resolve, reject) {
                const reader = new FileReader();
                reader.onload = function () { resolve(String(reader.result || '')); };
                reader.onerror = function () { reject(new Error('Failed to read file')); };
                reader.readAsText(file);
              });
          const fileName = file.name || 'local-catalog.json';
          const isCsvFile =
            /\.csv$/i.test(fileName) ||
            (file.type && String(file.type).toLowerCase().indexOf('csv') !== -1);

          function applyLocalCsv(csvText) {
            const sheetParsed = sheetAdapter.parseGoogleSheetCsv(csvText, {});
            applyValidatedCatalog(sheetParsed.catalog, {
              fileName: fileName,
              sheetChecklist: sheetParsed.sheetChecklist
            });
            const dupSuffix =
              Array.isArray(sheetParsed.duplicates) && sheetParsed.duplicates.length > 0
                ? ' · ' + formatDuplicateWarningToast(sheetParsed.duplicates, false)
                : '';
            showToast('Loaded local CSV: ' + fileName + dupSuffix);
          }

          if (isCsvFile && sheetAdapter) {
            applyLocalCsv(text);
          } else {
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch (jsonErr) {
              if (sheetAdapter && /^\s*(?:Got it\?|Aisle|Category|Disk Crate|CD Hunt)/i.test(text.replace(/^\uFEFF/, ''))) {
                applyLocalCsv(text);
                return;
              }
              throw jsonErr;
            }
            const jsonDups =
              sheetAdapter && typeof sheetAdapter.detectCatalogDuplicates === 'function'
                ? sheetAdapter.detectCatalogDuplicates(parsed && parsed.items)
                : [];
            applyValidatedCatalog(parsed, { fileName: fileName });
            const dupSuffix = jsonDups.length > 0 ? ' · ' + formatDuplicateWarningToast(jsonDups, true) : '';
            showToast('Loaded local file: ' + fileName + dupSuffix);
          }
        } catch (err) {
          showErrorBanner('App Initialization Error: ' + (err && err.message ? err.message : String(err)));
          showCatalogLoader(true);
        } finally {
          fileInput.value = '';
        }
      });
    }

    const copyBotBtn = document.getElementById('copySheetBotEmailBtn');
    if (copyBotBtn) {
      copyBotBtn.addEventListener('click', function () {
        if (!sheetSyncBotEmail) return;
        copyText(sheetSyncBotEmail, 'Copied Sheet sync bot email');
      });
    }

    const shareBtn = document.getElementById('copyShareLinkBtn');
    if (shareBtn) {
      shareBtn.addEventListener('click', function () {
        if (!activeCatalogUrl) return;
        copyText(buildShareUrl(activeCatalogUrl));
      });
    }

    syncCtrl.bindAuthAndLifecycleEvents();
    collectionModalsCtrl.bindEvents();

    // ── Phase 3a/3b: Zero-Cost Opt-In Scanner Lazy Loader ──
    let scannerRuntimePromise = null;
    let scannerCssInjected = false;

    function loadScriptDynamically(src) {
      return new Promise(function (resolve, reject) {
        const scriptEl = document.createElement('script');
        scriptEl.src = src;
        scriptEl.async = false;
        scriptEl.onload = function () { resolve(); };
        scriptEl.onerror = function () { reject(new Error('Failed to load script: ' + src)); };
        const host = document.head || document.body;
        if (!host || typeof host.appendChild !== 'function') {
          reject(new Error('DOM container unavailable for dynamic script'));
          return;
        }
        host.appendChild(scriptEl);
      });
    }

    async function loadScannerRuntime() {
      const specs = [
        ['scannerManager', './js/scanner-manager.js'],
        ['scannerDecoders', './js/scanner-decoders.js'],
        ['scannerDom', './js/scanner-dom.js'],
        ['scannerHud', './js/scanner-hud.js'],
        ['scannerCoverFlow', './js/scanner-cover-flow.js'],
        ['scannerUI', './js/scanner-ui.js'],
        ['scannerBridge', './js/scanner-bridge.js']
      ];
      const getNs = function () { return window.DiskCrate || window.CDHunt || {}; };
      const initialNs = getNs();
      if (specs.every(function (s) { return Boolean(initialNs[s[0]]); })) {
        return {
          scannerManager: initialNs.scannerManager,
          scannerDecoders: initialNs.scannerDecoders,
          scannerDom: initialNs.scannerDom,
          scannerHud: initialNs.scannerHud,
          scannerCoverFlow: initialNs.scannerCoverFlow,
          scannerUI: initialNs.scannerUI,
          scannerBridge: initialNs.scannerBridge
        };
      }
      if (!scannerRuntimePromise) {
        scannerRuntimePromise = (async function () {
          if (!scannerCssInjected && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            scannerCssInjected = true;
            try {
              const linkEl = document.createElement('link');
              linkEl.rel = 'stylesheet';
              linkEl.href = './css/scanner.css';
              const cssHost = document.head || document.body;
              if (cssHost && typeof cssHost.appendChild === 'function') {
                cssHost.appendChild(linkEl);
              }
            } catch (e) {}
          }
          for (let i = 0; i < specs.length; i++) {
            if (!getNs()[specs[i][0]]) {
              await loadScriptDynamically(specs[i][1]);
            }
          }
          const finalNs = getNs();
          if (!finalNs.scannerManager || !finalNs.scannerUI || !finalNs.scannerBridge) {
            throw new Error('Scanner runtime modules failed to register');
          }
          return {
            scannerManager: finalNs.scannerManager,
            scannerDecoders: finalNs.scannerDecoders || null,
            scannerDom: finalNs.scannerDom || null,
            scannerHud: finalNs.scannerHud || null,
            scannerCoverFlow: finalNs.scannerCoverFlow || null,
            scannerUI: finalNs.scannerUI,
            scannerBridge: finalNs.scannerBridge
          };
        })().catch(function (err) {
          scannerRuntimePromise = null;
          throw err;
        });
      }
      return scannerRuntimePromise;
    }

    function createScannerBridgeHost() {
      return {
        getAlbums: function () { return ALBUMS; },
        getOwnedReleases: function () { return ownedReleases; },
        getOwnedAllReleases: function () { return ownedAllReleases; },
        getOwnedDisplayItems: function () { return ownedDisplayItems; },
        getState: function () { return state; },
        getCollectionCoverCache: function () { return collectionCoverCache; },
        getAppMode: function () { return appMode; },
        isCollectionMode: isCollectionMode,
        setAppMode: setAppMode,
        findOwnedById: findOwnedById,
        toggleAcquired: toggleAcquired,
        getEffectiveTracksInfo: getEffectiveTracksInfo,
        resolveCoverForAlbum: resolveCoverForAlbum,
        upsertLocalOwnedState: upsertLocalOwnedState,
        readHuntAdditions: readHuntAdditions,
        saveHuntAdditions: saveHuntAdditions,
        ensureCategoryPresent: ensureCategoryPresent,
        renderCategoryPills: renderCategoryPills,
        renderAll: renderAll,
        scheduleCloudPush: scheduleCloudPush,
        scheduleCollectionSync: scheduleCollectionSync,
        getActiveWritableGoogleSheetUrl: getActiveWritableGoogleSheetUrl,
        getSyncContext: function () { return { sync: sync, syncSession: syncCtrl.getSyncSession(), syncApiUrl: syncCtrl.getSyncApiUrl() }; },
        getModules: function () { return { collectionMod: collectionMod, trackResolver: trackResolver, db: db, storage: storage }; },
        getConfig: function () { return ((window.DiskCrate || window.CDHunt || {}).config) || {}; },
        getLocation: function () {
          return {
            search: window.location && window.location.search,
            href: window.location && window.location.href
          };
        },
        getSelectedCacheVariantUrl: getSelectedCacheVariantUrl,
        modalFocus: modalFocus,
        showToast: showToast,
        openReleaseFormModal: openReleaseFormModal,
        jumpToItem: function (targetMode, targetId) {
          if (targetMode === 'owned') {
            if (!isCollectionMode()) setAppMode('collection');
            collectionCategory = 'All';
            collectionQuickFilter = 'all';
          } else {
            if (isCollectionMode()) setAppMode('hunt');
            state.category = 'All';
            state.huntingOnly = false;
          }
          state.search = '';
          const si = document.getElementById('searchInput');
          if (si) si.value = '';
          pageByMode.hunt = 1;
          pageByMode.collection = 1;
          renderCategoryPills();
          renderAll();
          const visible = getFilteredAlbums();
          const idx = visible.findIndex(function (x) { return x && x.id === targetId; });
          openLightbox(idx >= 0 ? idx : 0);
        }
      };
    }

    let scannerBridge = null;

    async function openScannerModal(extraOpts) {
      const triggerEl = typeof document !== 'undefined' ? document.activeElement : null;
      try {
        const runtime = await loadScannerRuntime();
        if (!scannerBridge) {
          scannerBridge = runtime.scannerBridge.createScannerBridge(createScannerBridgeHost());
        }
        await runtime.scannerUI.open(
          scannerBridge.buildOpenOptions(runtime, Object.assign({ triggerEl: triggerEl }, extraOpts || {}))
        );
      } catch (err) {
        showToast('Unable to open scanner: ' + (err && err.message ? err.message : 'Load error'));
      }
    }

    triggerOpenScannerModal = openScannerModal;

    const openScannerBtn = document.getElementById('openScannerBtn');
    if (openScannerBtn) {
      openScannerBtn.addEventListener('click', function () {
        return openScannerModal();
      });
    }
  }

  async function initApp() {
    mediaCtrl.setupIntersectionObserver();
    bindEvents();
    state.pageSize = appRender.parsePageSize(safeGetItem(PAGE_SIZE_KEY));
    state.huntSort = typeof appRender.normalizeSortMode === 'function'
      ? appRender.normalizeSortMode(safeGetItem(HUNT_SORT_KEY), 'hunt')
      : 'default';
    state.collectionSort = typeof appRender.normalizeSortMode === 'function'
      ? appRender.normalizeSortMode(safeGetItem(COLLECTION_SORT_KEY), 'collection')
      : 'default';
    if (typeof appRender.renderSortControl === 'function') {
      appRender.renderSortControl(appMode, getCurrentSort());
    }
    applyTheme(safeGetItem(THEME_KEY), false);
    registerPwaServiceWorker();

    const incomingShare = extractIncomingShareQuery(window.location && window.location.search);
    if (incomingShare) {
      stripShareParamsFromUrl();
    }

    syncCtrl.initAuthSession();

    try {
      const params = new URLSearchParams(window.location.search || '');
      const initialMode = params.get('mode') === 'collection' ? 'collection' : 'hunt';
      if (initialMode === 'collection') {
        appMode = 'collection';
        updateModeUI();
      }

      await mediaCtrl.hydrateTracksFromDb();
      await hydrateOwnedFromDb();

      const startupSync = await syncCtrl.pullAndSyncOnStartup();
      const syncSession = syncCtrl.getSyncSession();

      const queryUrl = params.get('catalog');
      const savedUrl = typeof storage.getActiveCatalogUrl === 'function' ? storage.getActiveCatalogUrl() : null;
      const initialUrl = queryUrl || savedUrl;

      syncCtrl.setSuppressSyncPush(true);
      try {
        if (initialUrl) {
          await loadAndApplyCatalogFromUrl(initialUrl);
        } else if (window.CD_HUNT_CATALOG) {
          applyValidatedCatalog(window.CD_HUNT_CATALOG, {});
        } else if (initialMode !== 'collection') {
          const loadedUserRepo = syncSession ? await syncCtrl.tryLoadUserMetadataRepo(syncSession.user.login) : false;
          if (!loadedUserRepo) {
            showCatalogLoader(true);
          }
        }
        if (initialMode === 'collection') {
          setAppMode('collection', { skipQuerySync: true });
        }
      } finally {
        syncCtrl.setSuppressSyncPush(false);
      }

      if (startupSync.needsCloudBackfill && syncSession) {
        scheduleCloudPush();
      }

      if (incomingShare && typeof triggerOpenScannerModal === 'function') {
        await triggerOpenScannerModal({ initialLensQuery: incomingShare });
      }
    } catch (err) {
      showErrorBanner('App Initialization Error: ' + (err && err.message ? err.message : String(err)));
      showCatalogLoader(true);
      console.error(err);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();
