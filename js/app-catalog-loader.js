/**
 * @fileoverview Remote/local catalog loader, repository index preset picker,
 * offline JSON/CSV cache fallback, share URL sync, and Sheet sync bot banner
 * (`window.DiskCrate.appCatalogLoader`).
 */
(function (root) {
  'use strict';

  const METADATA_RAW_BASE_URL = 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/';
  const METADATA_INDEX_URL = METADATA_RAW_BASE_URL + 'index.json';

  function createAppCatalogLoaderController(host) {
    let activeCatalogUrl = null;
    let activeCatalogLabel = null;
    let presetsPromise = null;
    let presetsLoaded = false;
    let activeMetadataBaseUrl = METADATA_RAW_BASE_URL;
    let customRepoLoaded = false;
    let sheetSyncBotEmail = null;
    let sheetSyncOwnedSecondTabSupported = null;
    let sheetSyncStatusChecked = false;

    function getMods() {
      return host.getModules();
    }

    function getHostState() {
      return host.getState();
    }

    function escapeHTML(val) {
      const cr = getMods().coverResolver;
      return cr && typeof cr.escapeHTML === 'function' ? cr.escapeHTML(val) : String(val == null ? '' : val);
    }

    function escapeAttr(val) {
      const cr = getMods().coverResolver;
      return cr && typeof cr.escapeAttr === 'function' ? cr.escapeAttr(val) : String(val == null ? '' : val);
    }

    function getNormalizedUrl(rawUrl) {
      const mods = getMods();
      const norm = mods.normalizeCatalogUrl;
      return typeof norm === 'function' ? norm(rawUrl) : String(rawUrl || '').trim();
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

    function recordAppliedCatalogSource(opts) {
      const options = opts || {};
      const storage = getMods().storage;
      if (options.sourceUrl) {
        activeCatalogUrl = options.sourceUrl;
        activeCatalogLabel = 'Active catalog URL: ' + options.sourceUrl;
        if (storage && typeof storage.setActiveCatalogUrl === 'function') {
          storage.setActiveCatalogUrl(options.sourceUrl);
        }
        syncQueryParamUrl(options.sourceUrl);
      } else if (options.fileName) {
        activeCatalogUrl = null;
        activeCatalogLabel = 'Active local file: ' + options.fileName;
        if (storage && typeof storage.clearActiveCatalogUrl === 'function') {
          storage.clearActiveCatalogUrl();
        }
        syncQueryParamUrl(null);
      } else {
        activeCatalogUrl = null;
        activeCatalogLabel = null;
      }
    }

    function getActiveWritableGoogleSheetUrl() {
      const meta = getHostState().catalogMeta;
      const candidate = (meta && meta.googleSheetUrl) || activeCatalogUrl || '';
      return typeof candidate === 'string' && candidate.indexOf('/spreadsheets/d/') !== -1 ? candidate.trim() : '';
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
          ? getNormalizedUrl(entry.url)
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
      const syncCtrl = getMods().syncCtrl;
      const apiUrl = syncCtrl ? syncCtrl.getSyncApiUrl() : '';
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
          if (syncCtrl) syncCtrl.renderOwnedSheetAutoSyncHint();
        }
      } catch (err) {
        // Ignore offline / mock failures silently
      }
    }

    function showCatalogLoader(visible) {
      const loader = document.getElementById('catalogLoaderScreen');
      if (!loader) return;

      const hostState = getHostState();
      const storage = getMods().storage;
      const noteBanner = document.getElementById('digitalNoteBanner');
      const compactBar = document.getElementById('compactCountBar');
      const gridEl = document.getElementById('albumGrid');
      const digSection = document.getElementById('digitalOnlySection');
      const emptyBox = document.getElementById('emptyState');
      const closeBtn = document.getElementById('closeCatalogLoaderBtn');
      const shareBtn = document.getElementById('copyShareLinkBtn');
      const urlInput = document.getElementById('catalogUrlInput');
      const infoEl = document.getElementById('activeCatalogInfo');

      if (visible && !hostState.isCollectionMode) {
        loader.classList.remove('hidden');
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.add('hidden');
        if (gridEl) gridEl.classList.add('hidden');
        if (digSection) digSection.classList.add('hidden');
        if (emptyBox) emptyBox.classList.add('hidden');
        const statsBar = document.getElementById('collectionStatsBar');
        if (statsBar) statsBar.classList.add('hidden');
        document.getElementById('pagerTopBar').classList.add('hidden');
        document.getElementById('pagerBottomBar').classList.add('hidden');
        if (closeBtn) closeBtn.classList.toggle('hidden', !hostState.hasLoadedCatalog);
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
        return;
      }

      loader.classList.add('hidden');
      if (hostState.isCollectionMode) {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.add('hidden');
        if (digSection) digSection.classList.add('hidden');
        return;
      }
      const albums = Array.isArray(hostState.albums) ? hostState.albums : [];
      const hasDigital = albums.some(function (a) { return !!a.digitalOnly; });
      if (!hasDigital) {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.add('hidden');
      } else if (storage.safeGetItem(hostState.noteDismissedKey) === '1') {
        if (noteBanner) noteBanner.classList.add('hidden');
        if (compactBar) compactBar.classList.remove('hidden');
      } else {
        if (noteBanner) noteBanner.classList.remove('hidden');
        if (compactBar) compactBar.classList.add('hidden');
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
      host.clearErrorBanner();
      showCatalogLoader(true);
      const urlInput = document.getElementById('catalogUrlInput');
      if (urlInput) urlInput.value = normalizedUrl;
      renderCatalogPresets(data.catalogs, baseUrl);
      return { type: 'index', url: normalizedUrl, catalogs: data.catalogs };
    }

    function getSheetCacheKey(normalizedUrl) {
      const storage = getMods().storage;
      return storage.deriveStoragePrefix({ sourceUrl: normalizedUrl }) + '_sheet_csv_v1';
    }

    function getJsonCacheKey(normalizedUrl) {
      const storage = getMods().storage;
      return storage.deriveStoragePrefix({ sourceUrl: normalizedUrl }) + '_catalog_json_v1';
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

    function notifyCatalogLoadResult(opts) {
      const options = opts || {};
      const duplicates = Array.isArray(options.duplicates) ? options.duplicates : [];
      const dupMsg = duplicates.length > 0
        ? formatDuplicateWarningToast(duplicates, Boolean(options.warningOnly))
        : '';
      const baseToast = options.baseToast ? String(options.baseToast) : '';
      if (baseToast && dupMsg) {
        host.showToast(baseToast + ' · ' + dupMsg);
        return true;
      }
      if (baseToast) {
        host.showToast(baseToast);
        return true;
      }
      if (dupMsg) {
        host.showToast(dupMsg);
        return true;
      }
      return false;
    }

    async function loadAndApplyCatalogFromUrl(rawUrl) {
      const mods = getMods();
      const storage = mods.storage;
      const sheetAdapter = mods.sheetAdapter;
      const normalizedUrl = getNormalizedUrl(rawUrl);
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
          storage.safeSetItem(cacheKey, csvText);
        } catch (err) {
          const cachedCsv = storage.safeGetItem(cacheKey);
          if (!cachedCsv) throw err;
          csvText = cachedCsv;
          loadedFromOfflineCache = true;
        }

        const sheetParsed = sheetAdapter.parseGoogleSheetCsv(csvText, {
          sourceUrl: normalizedUrl
        });
        host.applyValidatedCatalog(sheetParsed.catalog, {
          sourceUrl: normalizedUrl,
          sheetChecklist: sheetParsed.sheetChecklist
        });

        const toastShown = notifyCatalogLoadResult({
          baseToast: loadedFromOfflineCache ? 'Loaded cached Google Sheet (offline)' : '',
          duplicates: sheetParsed.duplicates,
          warningOnly: false
        });
        return {
          type: 'catalog',
          url: normalizedUrl,
          cached: loadedFromOfflineCache,
          toastShown: toastShown
        };
      }

      const jsonCacheKey = getJsonCacheKey(normalizedUrl);
      let data = null;
      let loadedJsonFromOfflineCache = false;
      try {
        const res = await fetch(normalizedUrl);
        if (!res.ok) {
          throw new Error('Failed to load catalog from ' + normalizedUrl + ' (HTTP ' + res.status + ')');
        }
        data = await res.json();
      } catch (err) {
        const cachedRaw = storage.safeGetItem(jsonCacheKey);
        if (!cachedRaw) throw err;
        try {
          data = JSON.parse(cachedRaw);
          loadedJsonFromOfflineCache = true;
        } catch (parseErr) {
          throw err;
        }
      }

      if (isCatalogIndex(data)) {
        return applyCatalogIndex(data, normalizedUrl, 'Loaded repository index: ');
      }

      if (data && data.meta && data.meta.googleSheetUrl && sheetAdapter) {
        const sheetCsvUrl = getNormalizedUrl(data.meta.googleSheetUrl);
        if (sheetCsvUrl && sheetAdapter.isGoogleSheetCsvUrl(sheetCsvUrl)) {
          const sheetCacheKey = getSheetCacheKey(sheetCsvUrl);
          let sheetCsvText = null;
          let loadedOverlayFromCache = false;
          try {
            const sheetRes = await fetch(sheetCsvUrl);
            if (sheetRes.ok) {
              sheetCsvText = await sheetRes.text();
              storage.safeSetItem(sheetCacheKey, sheetCsvText);
            }
          } catch (err) {
            // Non-fatal offline fallback: check cached Sheet CSV or base JSON
          }
          if (sheetCsvText === null) {
            const cachedOverlay = storage.safeGetItem(sheetCacheKey);
            if (cachedOverlay) {
              sheetCsvText = cachedOverlay;
              loadedOverlayFromCache = true;
            }
          }
          if (sheetCsvText !== null) {
            const sheetParsed = sheetAdapter.parseGoogleSheetCsv(sheetCsvText, {
              sourceUrl: data.meta.googleSheetUrl
            });
            const merged = sheetAdapter.mergeCatalogWithSheet(data, sheetParsed);
            host.applyValidatedCatalog(merged.catalog, {
              sourceUrl: normalizedUrl,
              sheetChecklist: merged.sheetChecklist
            });
            if (!loadedJsonFromOfflineCache) {
              storage.safeSetItem(jsonCacheKey, JSON.stringify(data));
            }
            const isCached = Boolean(loadedJsonFromOfflineCache || loadedOverlayFromCache);
            const toastShown = notifyCatalogLoadResult({
              baseToast: isCached ? 'Loaded cached catalog (offline)' : '',
              duplicates: merged.duplicates,
              warningOnly: false
            });
            return {
              type: 'catalog',
              url: normalizedUrl,
              cached: isCached,
              toastShown: toastShown
            };
          }
        }
      }

      const jsonDups =
        sheetAdapter && typeof sheetAdapter.detectCatalogDuplicates === 'function'
          ? sheetAdapter.detectCatalogDuplicates(data && data.items)
          : [];
      host.applyValidatedCatalog(data, { sourceUrl: normalizedUrl });
      if (!loadedJsonFromOfflineCache) {
        storage.safeSetItem(jsonCacheKey, JSON.stringify(data));
      }
      const toastShown = notifyCatalogLoadResult({
        baseToast: loadedJsonFromOfflineCache ? 'Loaded cached catalog (offline)' : '',
        duplicates: jsonDups,
        warningOnly: true
      });
      return {
        type: 'catalog',
        url: normalizedUrl,
        cached: loadedJsonFromOfflineCache,
        toastShown: toastShown
      };
    }

    async function submitCatalogUrl(rawUrl) {
      try {
        const res = await loadAndApplyCatalogFromUrl(rawUrl);
        if (res && res.type === 'index') {
          host.showToast('Repository presets loaded (' + res.catalogs.length + ')');
        } else if (!res || !res.toastShown) {
          host.showToast('Catalog loaded successfully');
        }
      } catch (err) {
        host.showErrorBanner('App Initialization Error: ' + (err && err.message ? err.message : String(err)));
        showCatalogLoader(true);
      }
    }

    async function handleLocalCatalogFile(file) {
      const sheetAdapter = getMods().sheetAdapter;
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
        host.applyValidatedCatalog(sheetParsed.catalog, {
          fileName: fileName,
          sheetChecklist: sheetParsed.sheetChecklist
        });
        notifyCatalogLoadResult({
          baseToast: 'Loaded local CSV: ' + fileName,
          duplicates: sheetParsed.duplicates,
          warningOnly: false
        });
      }

      if (isCsvFile && sheetAdapter) {
        applyLocalCsv(text);
        return;
      }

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
      host.applyValidatedCatalog(parsed, { fileName: fileName });
      notifyCatalogLoadResult({
        baseToast: 'Loaded local file: ' + fileName,
        duplicates: jsonDups,
        warningOnly: true
      });
    }

    function bindEvents() {
      const openLoaderBtn = document.getElementById('openCatalogLoaderBtn');
      if (openLoaderBtn) {
        openLoaderBtn.addEventListener('click', function () {
          showCatalogLoader(true);
        });
      }

      const closeLoaderBtn = document.getElementById('closeCatalogLoaderBtn');
      if (closeLoaderBtn) {
        closeLoaderBtn.addEventListener('click', function () {
          if (!getHostState().hasLoadedCatalog) return;
          host.clearErrorBanner();
          showCatalogLoader(false);
          host.renderAll();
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
            await handleLocalCatalogFile(file);
          } catch (err) {
            host.showErrorBanner('App Initialization Error: ' + (err && err.message ? err.message : String(err)));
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
          host.copyText(sheetSyncBotEmail, 'Copied Sheet sync bot email');
        });
      }

      const shareBtn = document.getElementById('copyShareLinkBtn');
      if (shareBtn) {
        shareBtn.addEventListener('click', function () {
          if (!activeCatalogUrl) return;
          host.copyText(buildShareUrl(activeCatalogUrl));
        });
      }
    }

    return {
      getActiveCatalogUrl: function () { return activeCatalogUrl; },
      recordAppliedCatalogSource: recordAppliedCatalogSource,
      getActiveWritableGoogleSheetUrl: getActiveWritableGoogleSheetUrl,
      getSheetSyncBotInfo: function () {
        return {
          sheetSyncBotEmail: sheetSyncBotEmail,
          sheetSyncOwnedSecondTabSupported: sheetSyncOwnedSecondTabSupported
        };
      },
      getSheetSyncSecondTabSupported: function () { return sheetSyncOwnedSecondTabSupported; },
      setSheetSyncSecondTabSupported: function (val) { sheetSyncOwnedSecondTabSupported = Boolean(val); },
      renderCatalogPresets: renderCatalogPresets,
      loadCatalogPresets: loadCatalogPresets,
      renderSheetSyncBotBanner: renderSheetSyncBotBanner,
      loadSheetSyncBotInfo: loadSheetSyncBotInfo,
      showCatalogLoader: showCatalogLoader,
      isCatalogIndex: isCatalogIndex,
      applyCatalogIndex: applyCatalogIndex,
      getSheetCacheKey: getSheetCacheKey,
      getJsonCacheKey: getJsonCacheKey,
      formatDuplicateWarningToast: formatDuplicateWarningToast,
      syncQueryParamUrl: syncQueryParamUrl,
      buildShareUrl: buildShareUrl,
      loadAndApplyCatalogFromUrl: loadAndApplyCatalogFromUrl,
      submitCatalogUrl: submitCatalogUrl,
      bindEvents: bindEvents
    };
  }

  const exported = {
    createAppCatalogLoaderController: createAppCatalogLoaderController,
    METADATA_RAW_BASE_URL: METADATA_RAW_BASE_URL,
    METADATA_INDEX_URL: METADATA_INDEX_URL
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appCatalogLoader = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
