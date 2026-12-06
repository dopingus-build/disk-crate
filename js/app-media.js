/**
 * @fileoverview Cover resolution queue, IntersectionObserver lazy loader, variant
 * carousel, track cache/override hydration, and Lightbox track editor controller
 * (`window.DiskCrate.appMedia`).
 */
(function (root) {
  'use strict';

  function createAppMediaController(host) {
    let trackCacheByKey = {};
    let manualTracksByKey = {};
    const trackFetchInFlight = new Set();
    const trackFetchAttempted = new Set();
    let activeTrackItemId = null;
    let tracksExpanded = false;
    let trackEditorOpen = false;
    let trackMatchesByAlbumId = {};

    const pendingQueue = [];
    const queuedIds = new Set();
    const inFlightIds = new Set();
    let activeWorkers = 0;
    const MAX_WORKERS = 3;
    let cardObserver = null;

    function getMods() {
      return host.getModules();
    }

    function getTrackReleaseKey(item) {
      if (!item) return '';
      const trackResolver = getMods().trackResolver;
      if (trackResolver && typeof trackResolver.deriveTrackReleaseKey === 'function') {
        return trackResolver.deriveTrackReleaseKey(item);
      }
      return String(item.mbid || item.regCatNo || item.id || '').trim();
    }

    function getEffectiveTracksInfo(item) {
      if (!item) {
        return { tracks: [], trackSource: null, sourceDetail: '', isOverride: false, hasCatalogTracks: false, mbid: '' };
      }
      const key = getTrackReleaseKey(item);
      const manualRecord = key ? manualTracksByKey[key] : null;
      const cacheRecord = key ? trackCacheByKey[key] : null;
      const trackResolver = getMods().trackResolver;
      if (trackResolver && typeof trackResolver.resolveEffectiveTracks === 'function') {
        return trackResolver.resolveEffectiveTracks(item, { manualRecord: manualRecord, cacheRecord: cacheRecord });
      }
      const tracks = Array.isArray(item.tracks) ? item.tracks : [];
      return {
        tracks: tracks,
        trackSource: tracks.length > 0 ? (item.trackSource || 'catalog') : null,
        sourceDetail: item.regCatNo || 'Catalog',
        isOverride: false,
        hasCatalogTracks: tracks.length > 0,
        mbid: item.mbid || ''
      };
    }

    async function hydrateTracksFromDb() {
      const db = getMods().db;
      if (!db) return;
      try {
        const [cachedRows, manualRows] = await Promise.all([
          typeof db.getAllTrackCache === 'function' ? db.getAllTrackCache() : [],
          typeof db.getAllManualTracks === 'function' ? db.getAllManualTracks() : []
        ]);
        const nextCache = {};
        (Array.isArray(cachedRows) ? cachedRows : []).forEach(function (row) {
          if (row && row.releaseKey) nextCache[row.releaseKey] = row;
        });
        const nextManual = {};
        (Array.isArray(manualRows) ? manualRows : []).forEach(function (row) {
          if (row && row.releaseKey) nextManual[row.releaseKey] = row;
        });
        trackCacheByKey = nextCache;
        manualTracksByKey = nextManual;
        const ownedReleases = host.getOwnedReleases();
        if (ownedReleases.length > 0) {
          host.rebuildOwnedStateAndCovers();
        }
        if (host.hasLoadedCatalog() || host.isCollectionMode()) {
          if (host.getState().search || ownedReleases.length > 0) host.renderAll();
          const modal = document.getElementById('lightboxModal');
          if (modal && modal.classList.contains('open')) {
            host.renderLightbox();
          }
        }
      } catch (err) {
        // Ignore IndexedDB hydration errors safely
      }
    }

    async function fetchTracksForAlbum(item, sourceMode, force) {
      const mods = getMods();
      const trackResolver = mods.trackResolver;
      const db = mods.db;
      if (!item || !trackResolver) return;
      const key = getTrackReleaseKey(item);
      if (!key) return;
      const mode = sourceMode || 'auto';

      if (!force && mode === 'auto') {
        const current = getEffectiveTracksInfo(item);
        if (current.tracks.length > 0 || trackFetchAttempted.has(key) || trackFetchInFlight.has(key)) {
          return;
        }
      }

      if (trackFetchInFlight.has(key)) return;
      if (force && manualTracksByKey[key]) {
        host.showToast('Reset Override first to auto-fetch tracks');
        return;
      }

      const state = host.getState();
      trackFetchInFlight.add(key);
      const filteredBefore = host.getFilteredAlbums();
      const activeBefore = filteredBefore[state.lightboxIndex];
      if (activeBefore && activeBefore.id === item.id) {
        host.renderLightboxTracksPanel(activeBefore);
      }

      try {
        const res = await trackResolver.fetchTracksForItem(item, { source: mode });
        trackFetchAttempted.add(key);
        if (res && Array.isArray(res.tracks) && res.tracks.length > 0) {
          const resolvedSource = res.trackSource || (mode === 'itunes' ? 'itunes' : 'musicbrainz');
          const record = {
            releaseKey: key,
            catNo: item.regCatNo || item.catNo || '',
            mbid: res.mbid || '',
            trackSource: resolvedSource,
            sourceDetail: res.sourceDetail || '',
            fetchedAt: Date.now(),
            tracks: res.tracks
          };
          trackCacheByKey[key] = record;
          if (db && typeof db.putTrackCache === 'function') {
            await db.putTrackCache(record);
          }
          if (host.isCollectionMode()) {
            await host.syncOwnedReleaseTracksChange(item, res.tracks, resolvedSource);
            host.renderAll();
          } else {
            host.rebuildOwnedStateAndCovers();
            if (state.search) host.renderAll();
          }
          host.showToast('Loaded ' + res.tracks.length + ' tracks (' + (resolvedSource === 'itunes' ? 'iTunes' : 'MusicBrainz') + ')');
        } else {
          host.showToast('No track list found');
        }
      } catch (err) {
        trackFetchAttempted.add(key);
        host.showToast('Failed to load tracks');
      } finally {
        trackFetchInFlight.delete(key);
        const modal = document.getElementById('lightboxModal');
        if (modal && modal.classList.contains('open')) {
          const currentFiltered = host.getFilteredAlbums();
          const currentItem = currentFiltered[state.lightboxIndex];
          if (currentItem && currentItem.id === item.id) {
            host.renderLightboxTracksPanel(currentItem);
          }
        }
      }
    }

    function findMatchedTrackTitle(item, searchRaw) {
      if (!searchRaw) return '';
      const info = getEffectiveTracksInfo(item);
      const tracks = info && Array.isArray(info.tracks) ? info.tracks : [];
      if (tracks.length === 0) return '';

      const mods = getMods();
      const coverResolver = mods.coverResolver;
      const trackResolver = mods.trackResolver;
      const normForMatch = trackResolver && typeof coverResolver.normalizeForMatch === 'function'
        ? coverResolver.normalizeForMatch
        : (coverResolver.normalizeForMatch || null);
      const normQuery = normForMatch ? normForMatch(searchRaw) : '';

      for (let i = 0; i < tracks.length; i++) {
        const tr = tracks[i];
        const fields = [tr.title, tr.titleJa, tr.artist, tr.notes].filter(Boolean).join(' ');
        if (fields.toLowerCase().indexOf(searchRaw) !== -1) {
          return tr.title || tr.titleJa || '';
        }
        if (normForMatch && normQuery && normForMatch(fields).indexOf(normQuery) !== -1) {
          return tr.title || tr.titleJa || '';
        }
      }
      return '';
    }

    function getActiveVariant(item) {
      const cache = host.getActiveCoverCache();
      const entry = cache[item.id];
      if (entry && Array.isArray(entry.variants) && entry.variants.length > 0) {
        const idx = Math.max(0, Math.min(entry.selectedIndex || 0, entry.variants.length - 1));
        return {
          variant: entry.variants[idx],
          index: idx,
          total: entry.variants.length,
          variants: entry.variants
        };
      }
      return null;
    }

    async function resolveCoverForAlbum(item, targetMode) {
      const coverResolver = getMods().coverResolver;
      const useOwnedCache = targetMode ? targetMode === 'owned' : host.isCollectionMode();
      const cache = useOwnedCache ? host.getCollectionCoverCache() : host.getState().coverCache;
      const mbVariants = await coverResolver.tryMusicBrainzCovers(item);
      const itunesVariants = await coverResolver.tryItunesCovers(item);
      const existingCustom = ((cache[item.id] && cache[item.id].variants) || []).filter(function (v) {
        return v.source === 'custom';
      });

      const merged = [];
      const seen = new Set();
      mbVariants.concat(itunesVariants, existingCustom).forEach(function (v) {
        if (v && v.url && !seen.has(v.url)) {
          seen.add(v.url);
          merged.push(v);
        }
      });

      merged.sort(function (a, b) {
        return (b.isRegular ? 1 : 0) - (a.isRegular ? 1 : 0);
      });

      cache[item.id] = {
        variants: merged,
        selectedIndex: 0
      };
      if (!useOwnedCache) {
        host.saveCoverCache();
      }
      if (useOwnedCache === host.isCollectionMode()) {
        refreshCardDOM(item.id);
      }
      return merged;
    }

    function setupIntersectionObserver() {
      if (typeof window !== 'undefined' && 'IntersectionObserver' in window) {
        cardObserver = new IntersectionObserver(function (entries) {
          entries.forEach(function (entry) {
            if (entry.isIntersecting) {
              const id = entry.target.getAttribute('data-album-id');
              if (id) enqueueCoverLookup(id, false);
              cardObserver.unobserve(entry.target);
            }
          });
        }, { rootMargin: '250px 0px' });
      }
    }

    function observeCards() {
      const cache = host.getActiveCoverCache();
      const cards = document.querySelectorAll('[data-album-id]');
      cards.forEach(function (card) {
        const id = card.getAttribute('data-album-id');
        if (!id || cache[id]) return;
        if (cardObserver) {
          cardObserver.observe(card);
        } else {
          enqueueCoverLookup(id, false);
        }
      });
    }

    function enqueueCoverLookup(id, highPriority) {
      const cache = host.getActiveCoverCache();
      if (!id || cache[id] || inFlightIds.has(id) || queuedIds.has(id)) return;
      queuedIds.add(id);
      if (highPriority) {
        pendingQueue.unshift(id);
      } else {
        pendingQueue.push(id);
      }
      pumpLookupQueue();
    }

    function pumpLookupQueue() {
      const cache = host.getActiveCoverCache();
      while (activeWorkers < MAX_WORKERS && pendingQueue.length > 0) {
        const id = pendingQueue.shift();
        queuedIds.delete(id);
        if (!id || cache[id] || inFlightIds.has(id)) continue;

        const item = host.findActiveItemById(id);
        if (!item) continue;

        activeWorkers++;
        inFlightIds.add(id);
        setSpinner(id, true);

        resolveCoverForAlbum(item)
          .catch(function () {})
          .finally(function () {
            activeWorkers--;
            inFlightIds.delete(id);
            setSpinner(id, false);
            pumpLookupQueue();
          });
      }
    }

    function setSpinner(id, active) {
      const icon = document.getElementById('refresh-icon-' + id);
      if (icon) {
        if (active) icon.classList.add('spinning');
        else icon.classList.remove('spinning');
      }
    }

    function triggerCarouselAnimation(el, direction) {
      if (!el || !el.classList) return;
      const animClass = direction === 'next'
        ? 'carousel-anim-next'
        : direction === 'prev'
          ? 'carousel-anim-prev'
          : 'carousel-anim-flip';
      el.classList.remove('carousel-anim-next', 'carousel-anim-prev', 'carousel-anim-flip');
      void el.offsetWidth;
      el.classList.add(animClass);
    }

    function selectCoverVariant(id, index, directionOverride) {
      const cache = host.getActiveCoverCache();
      const entry = cache[id];
      if (!entry || !Array.isArray(entry.variants) || entry.variants.length === 0) return;
      const len = entry.variants.length;
      const prevIdx = entry.selectedIndex || 0;
      const direction = directionOverride || (index > prevIdx ? 'next' : index < prevIdx ? 'prev' : 'flip');
      entry.selectedIndex = ((index % len) + len) % len;
      refreshCardDOM(id, direction);
      if (host.isCollectionMode()) {
        host.persistOwnedCoverChange(id);
      } else {
        host.saveCoverCache();
        host.scheduleCloudPush();
      }
    }

    async function handlePerEntryRefresh(id, forceRefetch) {
      const item = host.findActiveItemById(id);
      if (!item || inFlightIds.has(id)) return;

      const existing = host.getActiveCoverCache()[id];
      if (!forceRefetch && existing && Array.isArray(existing.variants) && existing.variants.length > 1) {
        const nextIdx = ((existing.selectedIndex || 0) + 1) % existing.variants.length;
        selectCoverVariant(id, nextIdx, 'next');
        host.showToast('Edition ' + (nextIdx + 1) + '/' + existing.variants.length + ': ' + existing.variants[nextIdx].label);
        return;
      }

      const qIdx = pendingQueue.indexOf(id);
      if (qIdx !== -1) pendingQueue.splice(qIdx, 1);
      queuedIds.delete(id);

      inFlightIds.add(id);
      setSpinner(id, true);

      try {
        const variants = await resolveCoverForAlbum(item);
        if (variants.length > 0) {
          host.showToast('Loaded ' + variants.length + ' cover(s) (' + variants[0].label + ')');
        } else {
          host.showToast('Using bespoke Jewel Case SVG');
        }
      } finally {
        inFlightIds.delete(id);
        setSpinner(id, false);
        pumpLookupQueue();
      }
    }

    function refreshCardDOM(id, direction) {
      const item = host.findActiveItemById(id);
      if (!item) return;
      const slot = document.getElementById('art-slot-' + id);
      if (slot) {
        slot.innerHTML = host.buildCoverInnerHTML(item);
        attachImageErrorHandlers(slot);
        if (direction) {
          triggerCarouselAnimation(slot, direction);
        }
      }
      const pillsBox = document.getElementById('single-variants-' + id);
      if (pillsBox) {
        pillsBox.innerHTML = host.buildSingleVariantPillsHTML(item);
      }
      const modal = document.getElementById('lightboxModal');
      if (modal.classList.contains('open')) {
        const filtered = host.getFilteredAlbums();
        if (filtered[host.getState().lightboxIndex] && filtered[host.getState().lightboxIndex].id === id) {
          host.renderLightbox(direction);
        }
      }
    }

    function attachImageErrorHandlers(rootEl) {
      const cache = host.getActiveCoverCache();
      const imgs = (rootEl || document).querySelectorAll('img[data-fallback-id]');
      imgs.forEach(function (img) {
        img.onerror = function () {
          const id = img.getAttribute('data-fallback-id');
          const entry = cache[id];
          if (entry && Array.isArray(entry.variants) && entry.variants.length > 0) {
            const idx = Math.max(0, Math.min(entry.selectedIndex || 0, entry.variants.length - 1));
            entry.variants.splice(idx, 1);
            entry.selectedIndex = 0;
            host.saveCoverCache();
            refreshCardDOM(id);
          }
        };
      });
    }

    function bindTrackEditorEvents() {
      function updateTrackEditorPreview() {
        const previewEl = document.getElementById('lbTrackEditorPreview');
        const inputEl = document.getElementById('lbTrackEditorInput');
        if (!previewEl || !inputEl) return;
        const trackResolver = getMods().trackResolver;
        const parsed = trackResolver && typeof trackResolver.parseTracklistText === 'function'
          ? trackResolver.parseTracklistText(inputEl.value)
          : [];
        const discCount = new Set(parsed.map(function (t) { return t.disc || 1; })).size;
        previewEl.textContent = parsed.length + (parsed.length === 1 ? ' track' : ' tracks') +
          (discCount > 1 ? ' · ' + discCount + ' discs' : '');
      }

      const tracksToggleBtn = document.getElementById('lbTracksToggleBtn');
      if (tracksToggleBtn) {
        tracksToggleBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (!item) return;
          tracksExpanded = !tracksExpanded;
          host.renderLightboxTracksPanel(item);
          if (tracksExpanded) {
            const info = getEffectiveTracksInfo(item);
            const key = getTrackReleaseKey(item);
            if (info.tracks.length === 0 && !trackFetchAttempted.has(key) && !trackFetchInFlight.has(key)) {
              fetchTracksForAlbum(item, 'auto', false);
            }
          }
        });
      }

      const fetchTracksBtn = document.getElementById('lbFetchTracksBtn');
      if (fetchTracksBtn) {
        fetchTracksBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (!item) return;
          tracksExpanded = true;
          fetchTracksForAlbum(item, 'auto', true);
        });
      }

      const switchTrackSourceBtn = document.getElementById('lbSwitchTrackSourceBtn');
      if (switchTrackSourceBtn) {
        switchTrackSourceBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (!item) return;
          tracksExpanded = true;
          const targetSrc = switchTrackSourceBtn.getAttribute('data-target-source') || 'itunes';
          fetchTracksForAlbum(item, targetSrc, true);
        });
      }

      const editTracksBtn = document.getElementById('lbEditTracksBtn');
      if (editTracksBtn) {
        editTracksBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (!item) return;
          const trackResolver = getMods().trackResolver;
          tracksExpanded = true;
          trackEditorOpen = !trackEditorOpen;
          if (trackEditorOpen) {
            const inputEl = document.getElementById('lbTrackEditorInput');
            if (inputEl) {
              const info = getEffectiveTracksInfo(item);
              inputEl.value = trackResolver && typeof trackResolver.formatTracklistForEdit === 'function'
                ? trackResolver.formatTracklistForEdit(info.tracks)
                : '';
            }
            updateTrackEditorPreview();
          }
          host.renderLightboxTracksPanel(item);
        });
      }

      const trackEditorInput = document.getElementById('lbTrackEditorInput');
      if (trackEditorInput) {
        trackEditorInput.addEventListener('input', updateTrackEditorPreview);
      }

      const cancelManualTracksBtn = document.getElementById('cancelManualTracksBtn');
      if (cancelManualTracksBtn) {
        cancelManualTracksBtn.addEventListener('click', function () {
          trackEditorOpen = false;
          const item = host.getActiveLightboxItem();
          if (item) host.renderLightboxTracksPanel(item);
        });
      }

      const saveManualTracksBtn = document.getElementById('saveManualTracksBtn');
      if (saveManualTracksBtn) {
        saveManualTracksBtn.addEventListener('click', async function () {
          const item = host.getActiveLightboxItem();
          const inputEl = document.getElementById('lbTrackEditorInput');
          const mods = getMods();
          const trackResolver = mods.trackResolver;
          const db = mods.db;
          if (!item || !inputEl || !trackResolver) return;
          const parsed = trackResolver.parseTracklistText(inputEl.value);
          if (parsed.length === 0) {
            host.showToast('Enter at least 1 track before saving');
            return;
          }
          const key = getTrackReleaseKey(item);
          if (!key) return;
          const record = {
            releaseKey: key,
            trackSource: 'manual',
            sourceDetail: 'Custom',
            updatedAt: Date.now(),
            tracks: parsed
          };
          manualTracksByKey[key] = record;
          if (db && typeof db.putManualTracks === 'function') {
            await db.putManualTracks(record);
          }
          trackEditorOpen = false;
          tracksExpanded = true;
          if (host.isCollectionMode()) {
            await host.syncOwnedReleaseTracksChange(item, parsed, 'manual');
            const refreshed = host.getActiveLightboxItem() || item;
            host.renderLightboxTracksPanel(refreshed);
            host.renderAll();
          } else {
            host.rebuildOwnedStateAndCovers();
            host.renderLightboxTracksPanel(item);
            if (host.getState().search) host.renderAll();
          }
          host.showToast('Saved ' + parsed.length + ' tracks (Custom)');
        });
      }

      const resetTracksBtn = document.getElementById('lbResetTracksBtn');
      if (resetTracksBtn) {
        resetTracksBtn.addEventListener('click', async function () {
          const item = host.getActiveLightboxItem();
          if (!item) return;
          const key = getTrackReleaseKey(item);
          if (!key) return;
          const db = getMods().db;
          const hadManual = !!manualTracksByKey[key];
          delete manualTracksByKey[key];
          if (db && typeof db.deleteManualTracks === 'function') {
            await db.deleteManualTracks(key);
          }
          trackEditorOpen = false;
          if (host.isCollectionMode()) {
            const fallbackCache = key ? trackCacheByKey[key] : null;
            await host.syncOwnedReleaseTracksChange(
              item,
              fallbackCache && Array.isArray(fallbackCache.tracks) ? fallbackCache.tracks : [],
              fallbackCache && fallbackCache.trackSource ? fallbackCache.trackSource : null
            );
            const refreshed = host.getActiveLightboxItem() || item;
            const nextInfo = getEffectiveTracksInfo(refreshed);
            host.renderLightboxTracksPanel(refreshed);
            host.renderAll();
            if (hadManual) {
              host.showToast(nextInfo.tracks.length > 0 ? 'Restored underlying track list' : 'Cleared custom track list');
            }
            return;
          }
          host.rebuildOwnedStateAndCovers();
          const nextInfo = getEffectiveTracksInfo(item);
          host.renderLightboxTracksPanel(item);
          if (host.getState().search) host.renderAll();
          if (hadManual) {
            host.showToast(nextInfo.tracks.length > 0 ? 'Restored underlying track list' : 'Cleared custom track list');
          }
        });
      }
    }

    return {
      getTrackReleaseKey: getTrackReleaseKey,
      getEffectiveTracksInfo: getEffectiveTracksInfo,
      hydrateTracksFromDb: hydrateTracksFromDb,
      fetchTracksForAlbum: fetchTracksForAlbum,
      findMatchedTrackTitle: findMatchedTrackTitle,
      setManualTracksEntry: function (key, rec) { manualTracksByKey[key] = rec; },
      getTrackUiState: function () {
        return {
          trackFetchInFlight: trackFetchInFlight,
          trackFetchAttempted: trackFetchAttempted,
          tracksExpanded: tracksExpanded,
          trackEditorOpen: trackEditorOpen
        };
      },
      syncTrackUiForLightboxItem: function (item) {
        if (activeTrackItemId !== item.id) {
          activeTrackItemId = item.id;
          trackEditorOpen = false;
          const initialTrackInfo = getEffectiveTracksInfo(item);
          tracksExpanded = !!(initialTrackInfo && initialTrackInfo.tracks && initialTrackInfo.tracks.length > 0);
        }
      },
      resetLightboxTrackUi: function () {
        activeTrackItemId = null;
        tracksExpanded = false;
        trackEditorOpen = false;
      },
      clearTrackMatches: function () { trackMatchesByAlbumId = {}; },
      setTrackMatch: function (id, title) { trackMatchesByAlbumId[id] = title; },
      getTrackMatchesByAlbumId: function () { return trackMatchesByAlbumId; },
      getActiveVariant: getActiveVariant,
      resolveCoverForAlbum: resolveCoverForAlbum,
      setupIntersectionObserver: setupIntersectionObserver,
      observeCards: observeCards,
      enqueueCoverLookup: enqueueCoverLookup,
      pumpLookupQueue: pumpLookupQueue,
      setSpinner: setSpinner,
      triggerCarouselAnimation: triggerCarouselAnimation,
      selectCoverVariant: selectCoverVariant,
      handlePerEntryRefresh: handlePerEntryRefresh,
      refreshCardDOM: refreshCardDOM,
      attachImageErrorHandlers: attachImageErrorHandlers,
      clearPendingQueue: function () {
        pendingQueue.length = 0;
        queuedIds.clear();
      },
      resetAllQueues: function () {
        pendingQueue.length = 0;
        queuedIds.clear();
        inFlightIds.clear();
      },
      getInFlightIds: function () { return inFlightIds; },
      bindTrackEditorEvents: bindTrackEditorEvents
    };
  }

  const exported = {
    createAppMediaController: createAppMediaController
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appMedia = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
