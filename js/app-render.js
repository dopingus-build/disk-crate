/**
 * @fileoverview Core Disk Crate HTML/DOM rendering and pagination helpers
 * (`window.DiskCrate.appRender`). Pure markup builders and DOM renderers shared
 * across Hunt and Owned Collection views, lightbox, and track panels.
 */
(function (root) {
  'use strict';

  const DEFAULT_PAGE_SIZE = 30;
  const PAGE_SIZE_OPTIONS = [20, 30, 60, 120, 0];
  const HUNT_SORT_OPTIONS = {
    default: 'Catalog Order',
    priority: 'Priority (High → Low)',
    'artist-asc': 'Artist (A–Z)',
    'title-asc': 'Title (A–Z)',
    'catno-asc': 'Catalog # (A–Z)'
  };
  const COLLECTION_SORT_OPTIONS = {
    default: 'Default Order',
    recent: 'Recently Added',
    'artist-asc': 'Artist (A–Z)',
    'title-asc': 'Title (A–Z)',
    'catno-asc': 'Catalog # (A–Z)',
    'purchase-date-desc': 'Purchase Date',
    'price-asc': 'Price (Low → High)'
  };

  function normalizeSortMode(raw, mode) {
    const val = String(raw || '').trim();
    const table = mode === 'collection' ? COLLECTION_SORT_OPTIONS : HUNT_SORT_OPTIONS;
    return Object.prototype.hasOwnProperty.call(table, val) ? val : 'default';
  }

  function parseSortablePrice(rawPrice) {
    const cleaned = String(rawPrice || '').replace(/,/g, '');
    const m = cleaned.match(/\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : Infinity;
  }

  function compareSortText(aVal, bVal) {
    const sa = String(aVal || '').trim().toLowerCase();
    const sb = String(bVal || '').trim().toLowerCase();
    if (sa && !sb) return -1;
    if (!sa && sb) return 1;
    return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' });
  }

  function getSortPriorityRank(raw) {
    const p = String(raw || '').trim().toLowerCase();
    if (p === 'high') return 0;
    if (p === 'medium') return 1;
    if (p === 'low') return 2;
    return 3;
  }

  function sortItemsForMode(items, sortMode, mode) {
    if (!Array.isArray(items)) return [];
    const norm = normalizeSortMode(sortMode, mode);
    if (norm === 'default' || items.length < 2) return items.slice();
    return items.slice().sort(function (a, b) {
      if (!a || !b) return (a ? 0 : 1) - (b ? 0 : 1);
      const aArtist = a.artist || a.artistJa || '';
      const bArtist = b.artist || b.artistJa || '';
      const aTitle = a.title || a.titleJa || '';
      const bTitle = b.title || b.titleJa || '';
      const aCat = a.regCatNo || a.catNo || '';
      const bCat = b.regCatNo || b.catNo || '';

      if (norm === 'priority') {
        const pr = getSortPriorityRank(a.priority) - getSortPriorityRank(b.priority);
        if (pr !== 0) return pr;
        return compareSortText(aArtist, bArtist) || compareSortText(aTitle, bTitle);
      }
      if (norm === 'artist-asc') {
        return compareSortText(aArtist, bArtist) || compareSortText(aTitle, bTitle) || compareSortText(aCat, bCat);
      }
      if (norm === 'title-asc') {
        return compareSortText(aTitle, bTitle) || compareSortText(aArtist, bArtist);
      }
      if (norm === 'catno-asc') {
        return compareSortText(aCat, bCat) || compareSortText(aArtist, bArtist) || compareSortText(aTitle, bTitle);
      }
      if (norm === 'recent') {
        const ra = a.createdAt || a.clientUpdatedAt || 0;
        const rb = b.createdAt || b.clientUpdatedAt || 0;
        if (rb !== ra) return rb - ra;
        return compareSortText(aArtist, bArtist) || compareSortText(aTitle, bTitle);
      }
      if (norm === 'purchase-date-desc') {
        const da = String(a.purchaseDate || '').trim();
        const db = String(b.purchaseDate || '').trim();
        if (da && !db) return -1;
        if (!da && db) return 1;
        if (da !== db) return db.localeCompare(da);
        return ((b.createdAt || 0) - (a.createdAt || 0)) || compareSortText(aArtist, bArtist);
      }
      const pa = parseSortablePrice(a.purchasePrice || a.price);
      const pb = parseSortablePrice(b.purchasePrice || b.price);
      if (pa !== pb) return pa - pb;
      return compareSortText(aArtist, bArtist) || compareSortText(aTitle, bTitle);
    });
  }

  function renderSortControl(mode, activeSort) {
    const sel = document.getElementById('sortSelect');
    if (!sel) return;
    const table = mode === 'collection' ? COLLECTION_SORT_OPTIONS : HUNT_SORT_OPTIONS;
    const norm = normalizeSortMode(activeSort, mode);
    sel.innerHTML = Object.keys(table).map(function (key) {
      return '<option value="' + key + '">' + table[key] + '</option>';
    }).join('');
    sel.value = norm;
  }

  function getCategoryColorIndex(catKey, index) {
    const s = String(catKey || '');
    let hash = 0;
    for (let i = 0; i < s.length; i++) {
      hash = ((hash << 5) - hash) + s.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash + (index || 0)) % 6;
  }

  function getCategoryColor(catKey, index) {
    const palette = ['#f59e0b', '#f43f5e', '#10b981', '#38bdf8', '#a855f7', '#22d3ee'];
    return palette[getCategoryColorIndex(catKey, index)];
  }

  function deriveCategories(items) {
    const cats = [{ key: 'All', label: 'All Releases', dot: '#a1a1aa', dotTone: 'all' }];
    const seen = new Set(['All']);
    let idx = 0;
    items.forEach(function (item) {
      if (item && item.category && !seen.has(item.category)) {
        seen.add(item.category);
        cats.push({
          key: item.category,
          label: item.category,
          dot: item.accent || getCategoryColor(item.category, idx),
          dotTone: String(getCategoryColorIndex(item.category, idx))
        });
        idx++;
      }
    });
    return cats;
  }

  function parsePageSize(raw) {
    if (raw === 'all') return 0;
    const n = parseInt(raw, 10);
    return PAGE_SIZE_OPTIONS.indexOf(n) !== -1 ? n : DEFAULT_PAGE_SIZE;
  }

  function paginateList(items, rawPage, pageSize) {
    const totalItems = items.length;
    const isUnpaged = pageSize <= 0;
    const perPage = isUnpaged ? Math.max(1, totalItems) : pageSize;
    const totalPages = totalItems === 0 || isUnpaged ? 1 : Math.ceil(totalItems / perPage);
    const page = Math.max(1, Math.min(rawPage, totalPages));
    const startIdx = totalItems === 0 ? 0 : (page - 1) * perPage;
    const endIdx = isUnpaged ? totalItems : Math.min(totalItems, startIdx + perPage);
    return {
      totalItems: totalItems,
      totalPages: totalPages,
      page: page,
      perPage: perPage,
      startIdx: startIdx,
      endIdx: endIdx,
      slice: items.slice(startIdx, endIdx)
    };
  }

  function buildPageSequence(currentPage, totalPages) {
    if (totalPages <= 7) {
      const all = [];
      for (let i = 1; i <= totalPages; i++) all.push(i);
      return all;
    }
    const pages = [1];
    const winStart = Math.max(2, currentPage - 1);
    const winEnd = Math.min(totalPages - 1, currentPage + 1);
    if (winStart > 2) pages.push('...');
    for (let p = winStart; p <= winEnd; p++) pages.push(p);
    if (winEnd < totalPages - 1) pages.push('...');
    pages.push(totalPages);
    return pages;
  }

  function renderPager(pageInfo, pageSize) {
    const topBar = document.getElementById('pagerTopBar');
    const bottomBar = document.getElementById('pagerBottomBar');
    const topRange = document.getElementById('pagerTopRange');
    const topNav = document.getElementById('pagerTopNav');
    const topPrevBtn = document.getElementById('pagerTopPrevBtn');
    const topNextBtn = document.getElementById('pagerTopNextBtn');
    const topPageText = document.getElementById('pagerTopPageText');
    const bottomPrevBtn = document.getElementById('pagerBottomPrevBtn');
    const bottomNextBtn = document.getElementById('pagerBottomNextBtn');
    const bottomNumbers = document.getElementById('pagerBottomNumbers');
    const pageSizeSelect = document.getElementById('pageSizeSelect');

    pageSizeSelect.value = pageSize === 0 ? 'all' : String(pageSize);

    if (pageInfo.totalItems === 0) {
      topBar.classList.add('hidden');
      bottomBar.classList.add('hidden');
      bottomNumbers.innerHTML = '';
      return;
    }

    topBar.classList.remove('hidden');
    topRange.textContent = (pageInfo.startIdx + 1) + '–' + pageInfo.endIdx + ' of ' + pageInfo.totalItems;

    const multiPage = pageInfo.totalPages > 1;
    topNav.classList.toggle('hidden', !multiPage);
    bottomBar.classList.toggle('hidden', !multiPage);
    topPageText.textContent = pageInfo.page + ' / ' + pageInfo.totalPages;

    const atStart = pageInfo.page <= 1;
    const atEnd = pageInfo.page >= pageInfo.totalPages;
    topPrevBtn.disabled = atStart;
    bottomPrevBtn.disabled = atStart;
    topNextBtn.disabled = atEnd;
    bottomNextBtn.disabled = atEnd;

    if (!multiPage) {
      bottomNumbers.innerHTML = '';
      return;
    }

    bottomNumbers.innerHTML = buildPageSequence(pageInfo.page, pageInfo.totalPages).map(function (entry) {
      if (entry === '...') {
        return '<span class="pager-ellipsis" aria-hidden="true">…</span>';
      }
      const isCur = entry === pageInfo.page;
      return (
        '<button type="button" class="btn pager-num-btn' + (isCur ? ' active' : '') + '" data-action="page-set" data-page="' + entry + '"' +
        (isCur ? ' aria-current="page"' : '') + '>' + entry + '</button>'
      );
    }).join('');
  }

  function getPriorityToneClass(priority) {
    if (!priority) return '';
    const text = String(priority);
    if (/high|must|★★★|\bp1\b|\b1\b/i.test(text)) return 'priority-high';
    if (/low|bargain|★\b|\bp3\b|\b3\b/i.test(text)) return 'priority-low';
    return 'priority-med';
  }

  function buildPriorityBadgeHTML(priority, escapeHTML) {
    if (!priority) return '';
    return '<span class="priority-badge ' + getPriorityToneClass(priority) + '">Priority: ' + escapeHTML(priority) + '</span>';
  }

  function buildHuntOwnedBadgesHTML(xref, escapeHTML) {
    if (!xref) return '';
    const badges = [];
    if (xref.status === 'exact') {
      badges.push('<span class="owned-badge owned-exact">✓ Owned</span>');
    } else if (xref.status === 'other_edition') {
      const first = xref.matchedReleases && xref.matchedReleases[0];
      const suffix = first && first.catNo ? ' (' + escapeHTML(first.catNo) + ')' : '';
      badges.push('<span class="owned-badge owned-other">Other Ed. Owned' + suffix + '</span>');
    }
    if (xref.trackOverlap && (xref.trackOverlap.exactCount > 0 || xref.trackOverlap.variantCount > 0)) {
      const ownedCount = xref.trackOverlap.exactCount + xref.trackOverlap.variantCount;
      badges.push(
        '<span class="owned-badge owned-tracks">Tracks Owned: ' + ownedCount + '/' + xref.trackOverlap.total + '</span>'
      );
    }
    if (badges.length === 0) return '';
    return '<div class="owned-badges-row">' + badges.join('') + '</div>';
  }

  function getTrackSourceDisplay(info) {
    if (!info || !info.trackSource || !Array.isArray(info.tracks) || info.tracks.length === 0) {
      return null;
    }
    if (info.trackSource === 'manual') {
      return { text: 'Custom', cls: 'source-manual' };
    }
    if (info.trackSource === 'catalog') {
      return {
        text: info.sourceDetail && info.sourceDetail !== 'Catalog' ? 'Catalog · ' + info.sourceDetail : 'Catalog',
        cls: 'source-catalog'
      };
    }
    if (info.trackSource === 'itunes') {
      return { text: 'iTunes · Digital', cls: 'source-itunes' };
    }
    return {
      text: info.sourceDetail ? 'MusicBrainz · ' + info.sourceDetail : 'MusicBrainz',
      cls: 'source-musicbrainz'
    };
  }

  function buildTrackListRowsHTML(tracks, xref, opts) {
    const escapeHTML = opts.escapeHTML;
    const formatDurationMs = opts.formatDurationMs;
    const discIds = new Set();
    let hasNonCd = false;
    tracks.forEach(function (t) {
      discIds.add(t.disc || 1);
      if (t.mediaType && t.mediaType !== 'CD') hasNonCd = true;
    });
    const showDiscHeaders = discIds.size > 1 || hasNonCd;

    const overlapByKey = new Map();
    if (xref && xref.trackOverlap && Array.isArray(xref.trackOverlap.matches)) {
      xref.trackOverlap.matches.forEach(function (m) {
        if (!m || !m.targetTrack || m.matchType === 'none' || !m.ownedRelease) return;
        const k = (m.targetTrack.disc || 1) + ':' + (m.targetTrack.number || 0) + ':' + m.targetTrack.title;
        overlapByKey.set(k, m);
      });
    }

    let html = '';
    let activeDisc = null;
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const disc = t.disc || 1;
      const mediaType = t.mediaType || 'CD';
      if (showDiscHeaders && disc !== activeDisc) {
        activeDisc = disc;
        html += '<div class="track-disc-header">Disc ' + disc + ' · ' + escapeHTML(mediaType) + '</div>';
      }
      const numStr = String(t.number || (i + 1)).padStart(2, '0');
      const durStr = typeof formatDurationMs === 'function' ? formatDurationMs(t.durationMs) : '';
      const notesPill = t.notes
        ? '<span class="track-variant-pill">' + escapeHTML(t.notes) + '</span>'
        : '';
      const overlapKey = disc + ':' + (t.number || 0) + ':' + t.title;
      const overlapMatch = overlapByKey.get(overlapKey);
      let overlapTag = '';
      if (overlapMatch) {
        const ownedCat = escapeHTML(overlapMatch.ownedRelease.catNo || overlapMatch.ownedRelease.title || 'Owned');
        overlapTag = overlapMatch.matchType === 'exact'
          ? '<span class="track-overlap-tag">Owned · ' + ownedCat + '</span>'
          : '<span class="track-overlap-tag variant-only">Variant Owned · ' + ownedCat + '</span>';
      }
      const jaHTML = t.titleJa && t.titleJa !== t.title
        ? '<div class="track-title-ja">' + escapeHTML(t.titleJa) + '</div>'
        : '';
      const artistHTML = t.artist
        ? '<div class="track-artist">' + escapeHTML(t.artist) + '</div>'
        : '';
      html +=
        '<div class="track-row">' +
          '<span class="track-num">' + numStr + '</span>' +
          '<div class="track-main">' +
            '<div class="track-title-line"><span>' + escapeHTML(t.title) + '</span>' + notesPill + overlapTag + '</div>' +
            jaHTML +
            artistHTML +
          '</div>' +
          (durStr ? '<span class="track-dur">' + escapeHTML(durStr) + '</span>' : '') +
        '</div>';
    }
    return html;
  }

  function renderLightboxTracksPanel(item, opts) {
    const panel = document.getElementById('lbTracksPanel');
    if (!panel || !item) return;

    const key = opts.getTrackReleaseKey(item);
    const info = opts.getEffectiveTracksInfo(item);
    const tracks = Array.isArray(info.tracks) ? info.tracks : [];
    const isFetching = !!(key && opts.trackFetchInFlight.has(key));

    const toggleBtn = document.getElementById('lbTracksToggleBtn');
    const headingEl = document.getElementById('lbTracksHeading');
    const sourceBadgeEl = document.getElementById('lbTrackSourceBadge');
    const chevronEl = document.getElementById('lbTracksChevron');
    const bodyEl = document.getElementById('lbTracksBody');
    const disclaimerEl = document.getElementById('lbTrackDisclaimer');
    const fetchBtn = document.getElementById('lbFetchTracksBtn');
    const switchBtn = document.getElementById('lbSwitchTrackSourceBtn');
    const resetBtn = document.getElementById('lbResetTracksBtn');
    const listEl = document.getElementById('lbTracksList');
    const editorDrawer = document.getElementById('lbTrackEditorDrawer');

    if (headingEl) {
      if (tracks.length > 0) {
        const discs = new Set(tracks.map(function (t) { return t.disc || 1; }));
        headingEl.textContent = 'Track List (' + tracks.length + (tracks.length === 1 ? ' track' : ' tracks') +
          (discs.size > 1 ? ' · ' + discs.size + ' discs' : '') + ')';
      } else {
        headingEl.textContent = isFetching ? 'Track List (Fetching...)' : 'Track List';
      }
    }

    const srcDisp = getTrackSourceDisplay(info);
    if (sourceBadgeEl) {
      if (srcDisp) {
        sourceBadgeEl.textContent = srcDisp.text;
        sourceBadgeEl.className = 'track-source-pill ' + srcDisp.cls;
      } else {
        sourceBadgeEl.textContent = '';
        sourceBadgeEl.className = 'track-source-pill hidden';
      }
    }

    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', opts.tracksExpanded ? 'true' : 'false');
    if (chevronEl) chevronEl.textContent = opts.tracksExpanded ? '▾' : '▸';
    if (bodyEl) bodyEl.classList.toggle('hidden', !opts.tracksExpanded);

    if (disclaimerEl) {
      if (tracks.length > 0 && info.trackSource === 'itunes') {
        disclaimerEl.textContent = 'iTunes · Digital — may differ from physical CD editions (bonus tracks / Disc 2 omitted).';
        disclaimerEl.classList.remove('hidden');
      } else {
        disclaimerEl.textContent = '';
        disclaimerEl.classList.add('hidden');
      }
    }

    if (fetchBtn) {
      fetchBtn.disabled = isFetching;
      fetchBtn.textContent = isFetching ? 'Fetching...' : (tracks.length > 0 ? '↻ Refetch Tracks' : '↻ Fetch Tracks');
    }
    if (switchBtn) {
      switchBtn.disabled = isFetching;
      const targetSource = info.trackSource === 'itunes' ? 'musicbrainz' : 'itunes';
      switchBtn.textContent = targetSource === 'musicbrainz' ? 'Try MusicBrainz' : 'Try iTunes';
      switchBtn.setAttribute('data-target-source', targetSource);
    }
    if (resetBtn) {
      resetBtn.classList.toggle('hidden', !info.isOverride);
    }

    if (listEl) {
      if (isFetching && tracks.length === 0) {
        listEl.innerHTML = '<div class="lb-tracks-empty">Looking up track list...</div>';
      } else if (tracks.length === 0) {
        listEl.innerHTML = opts.trackFetchAttempted.has(key)
          ? '<div class="lb-tracks-empty">No track list found automatically. Try switching source or paste tracks manually.</div>'
          : '<div class="lb-tracks-empty">No tracks loaded yet. Click Fetch Tracks or Edit / Paste.</div>';
      } else {
        const xref = opts.xrefOverride !== undefined ? opts.xrefOverride : opts.getHuntCrossRef(item);
        listEl.innerHTML = buildTrackListRowsHTML(tracks, xref, {
          escapeHTML: opts.escapeHTML,
          formatDurationMs: opts.formatDurationMs
        });
      }
    }

    if (editorDrawer) {
      editorDrawer.classList.toggle('hidden', !opts.trackEditorOpen);
    }
  }

  function buildCoverInnerHTML(item, opts) {
    const escapeHTML = opts.escapeHTML;
    const escapeAttr = opts.escapeAttr;
    const fallbackURI = opts.buildJewelCaseDataURI(item);
    const active = opts.activeVariant;

    if (!active) {
      return '<img src="' + fallbackURI + '" alt="' + escapeAttr(item.title) + '" class="cover-img" />';
    }

    const variant = active.variant;
    const overlay = active.total > 1
      ? '<div class="edition-pill-overlay" data-stop-prop="1">' +
          '<button type="button" class="edition-step-btn" data-action="step-var" data-id="' + item.id + '" data-delta="-1" aria-label="Previous edition">&lsaquo;</button>' +
          '<span class="edition-count-mono">' + (active.index + 1) + '/' + active.total + '</span>' +
          '<span class="edition-label-truncate">' + escapeHTML(variant.label) + '</span>' +
          '<button type="button" class="edition-step-btn" data-action="step-var" data-id="' + item.id + '" data-delta="1" aria-label="Next edition">&rsaquo;</button>' +
        '</div>'
      : '<div class="edition-pill-overlay"><span class="edition-label-truncate">' + escapeHTML(variant.label) + '</span></div>';

    return (
      '<img src="' + fallbackURI + '" alt="" class="cover-img" />' +
      '<img src="' + escapeAttr(variant.url) + '" alt="' + escapeAttr(item.title) + '" loading="lazy" data-fallback-id="' + item.id + '" class="cover-img" />' +
      overlay
    );
  }

  function buildSingleVariantPillsHTML(item, opts) {
    const active = opts.activeVariant;
    const escapeHTML = opts.escapeHTML;
    if (!active || active.variants.length === 0) return '';
    return active.variants.map(function (v, idx) {
      const isSel = idx === active.index;
      return (
        '<button type="button" class="variant-pill ' + (isSel ? 'active' : '') + '" data-action="select-var" data-id="' + item.id + '" data-idx="' + idx + '">' +
        escapeHTML(v.label) + (v.catNo ? ' (' + escapeHTML(v.catNo) + ')' : '') +
        '</button>'
      );
    }).join('');
  }

  function renderCategoryPills(opts) {
    const container = document.getElementById('categoryPills');
    const escapeHTML = opts.escapeHTML;
    const escapeAttr = opts.escapeAttr;
    if (opts.colMode) {
      const colCats = deriveCategories(opts.ownedDisplayItems);
      let activeColCat = opts.collectionCategory;
      if (colCats.every(function (c) { return c.key !== activeColCat; })) {
        activeColCat = 'All';
        opts.onResetCollectionCategory();
      }
      container.innerHTML = colCats.map(function (cat) {
        const count = cat.key === 'All'
          ? opts.ownedDisplayItems.length
          : opts.ownedDisplayItems.filter(function (a) { return a.category === cat.key; }).length;
        const active = activeColCat === cat.key;
        const tone = cat.dotTone || (cat.key === 'All' ? 'all' : String(getCategoryColorIndex(cat.key, 0)));
        return (
          '<button type="button" class="pill ' + (active ? 'active' : '') + '" data-action="set-cat" data-cat="' + escapeAttr(cat.key) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
          '<span class="pill-dot pill-dot--' + escapeAttr(tone) + '"></span>' +
          '<span>' + escapeHTML(cat.label) + '</span>' +
          '<span class="pill-count">' + count + '</span>' +
          '</button>'
        );
      }).join('');
      return;
    }

    container.innerHTML = opts.categories.map(function (cat, idx) {
      const count = cat.key === 'All'
        ? opts.albums.length
        : opts.albums.filter(function (a) { return a.category === cat.key; }).length;
      const active = opts.activeHuntCategory === cat.key;
      const tone = cat.dotTone || (cat.key === 'All' ? 'all' : String(getCategoryColorIndex(cat.key, idx)));
      return (
        '<button type="button" class="pill ' + (active ? 'active' : '') + '" data-action="set-cat" data-cat="' + escapeAttr(cat.key) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
        '<span class="pill-dot pill-dot--' + escapeAttr(tone) + '"></span>' +
        '<span>' + escapeHTML(cat.label) + '</span>' +
        '<span class="pill-count">' + count + '</span>' +
        '</button>'
      );
    }).join('');
  }

  function buildCardHTML(item, lightboxIdx, opts) {
    const colMode = opts.colMode;
    const state = opts.state;
    const escapeHTML = opts.escapeHTML;
    const escapeAttr = opts.escapeAttr;
    const isAcquired = !colMode && !!state.acquiredMap[item.id];
    const isDigital = !colMode && !!item.digitalOnly;
    const spinningClass = opts.inFlightIds.has(item.id) ? 'spinning' : '';
    const cardClasses = 'cd-card' + (isAcquired ? ' acquired' : '') + (isDigital ? ' digital' : '');

    const matchedTrackTitle = state.search && opts.trackMatchesByAlbumId[item.id] ? opts.trackMatchesByAlbumId[item.id] : '';
    const trackChipHTML = matchedTrackTitle
      ? '<div class="track-match-chip" title="' + escapeAttr('Track match: ' + matchedTrackTitle) + '">♪ ' + escapeHTML(matchedTrackTitle) + '</div>'
      : '';

    if (colMode) {
      const effTracks = opts.getEffectiveTracksInfo(item).tracks;
      const trackBadgeHTML = effTracks.length > 0
        ? '<span class="owned-badge owned-tracks">' + effTracks.length + (effTracks.length === 1 ? ' track' : ' tracks') + '</span>'
        : '<span class="owned-badge owned-other">No tracks</span>';
      const topLeftBadge = escapeHTML(item.editionLabel || item.category || 'Owned');

      if (state.viewMode === 'single') {
        const metaLines = [];
        if (item.purchaseShop) metaLines.push('<strong>Shop:</strong> ' + escapeHTML(item.purchaseShop));
        if (item.purchaseDate) metaLines.push('<strong>Date:</strong> ' + escapeHTML(item.purchaseDate));
        if (item.barcode) metaLines.push('<strong>Barcode:</strong> ' + escapeHTML(item.barcode));
        if (item.notes) metaLines.push('<strong>Notes:</strong> ' + escapeHTML(item.notes));
        if (metaLines.length === 0) metaLines.push('<strong>Category:</strong> ' + escapeHTML(item.category));

        return (
          '<article class="' + cardClasses + '" data-album-id="' + item.id + '" data-action="open-lb" data-lb-idx="' + lightboxIdx + '">' +
            '<div class="cover-box">' +
              '<div id="art-slot-' + item.id + '" class="art-slot">' + opts.buildCoverInnerHTML(item) + '</div>' +
              '<span class="badge-kana">' + topLeftBadge + '</span>' +
            '</div>' +
            '<div class="single-meta">' +
              '<div id="single-variants-' + item.id + '" class="variant-pills-row">' + opts.buildSingleVariantPillsHTML(item) + '</div>' +
              '<div class="single-top-row">' +
                '<div>' +
                  '<div class="single-artist">' + escapeHTML(item.artist) + '</div>' +
                  '<div class="single-artist-ja">' + escapeHTML(item.artistJa) + '</div>' +
                '</div>' +
                '<div class="single-badges-right">' +
                  trackBadgeHTML +
                  (item.purchasePrice ? '<span class="price-badge">' + escapeHTML(item.purchasePrice) + '</span>' : '') +
                '</div>' +
              '</div>' +
              '<div>' +
                '<h2 class="single-title">' + escapeHTML(item.title) + '</h2>' +
                '<p class="single-title-ja">' + escapeHTML(item.titleJa) + '</p>' +
                trackChipHTML +
              '</div>' +
              '<div class="badges-wrap">' +
                '<button type="button" class="chip-btn chip-mono" data-action="copy-cat" data-catno="' + escapeAttr(item.catNo || item.catalog) + '" title="Copy catalog number">' +
                  '<span>📋 ' + escapeHTML(item.catalog) + '</span>' +
                '</button>' +
                '<button type="button" class="chip-btn chip-btn-warn" data-action="refetch-one" data-id="' + item.id + '">' +
                  '<span id="refresh-icon-' + item.id + '" class="refresh-icon ' + spinningClass + '">↻</span>' +
                  '<span>Re-fetch Covers</span>' +
                '</button>' +
                '<button type="button" class="chip-btn" data-action="edit-owned" data-id="' + item.id + '">Edit</button>' +
                '<button type="button" class="chip-btn chip-btn-danger" data-action="delete-owned" data-id="' + item.id + '">Delete</button>' +
              '</div>' +
              '<div class="filing-box">' + metaLines.join(' · ') + '</div>' +
            '</div>' +
          '</article>'
        );
      }

      return (
        '<article class="' + cardClasses + '" data-album-id="' + item.id + '" data-action="open-lb" data-lb-idx="' + lightboxIdx + '" tabindex="0">' +
          '<div class="cover-box">' +
            '<div id="art-slot-' + item.id + '" class="art-slot">' + opts.buildCoverInnerHTML(item) + '</div>' +
            '<span class="badge-kana">' + escapeHTML(item.category) + '</span>' +
            (item.purchasePrice ? '<span class="badge-price-top">' + escapeHTML(item.purchasePrice) + '</span>' : '') +
            '<button type="button" class="refresh-cover-btn" data-action="cycle-one" data-id="' + item.id + '" title="Switch edition cover or fetch cover" aria-label="Refresh cover">' +
              '<span id="refresh-icon-' + item.id + '" class="refresh-icon refresh-icon--grid ' + spinningClass + '">↻</span>' +
            '</button>' +
          '</div>' +
          '<div class="grid-meta">' +
            '<div class="grid-artist">' + escapeHTML(item.artist) + '</div>' +
            '<div class="grid-title">' + escapeHTML(item.title) + '</div>' +
            '<div class="grid-cat">' + escapeHTML(item.catNo) + '</div>' +
            '<div class="owned-badges-row">' + trackBadgeHTML + '</div>' +
            trackChipHTML +
          '</div>' +
        '</article>'
      );
    }

    const xref = opts.getHuntCrossRef(item);
    const ownedBadgesHTML = buildHuntOwnedBadgesHTML(xref, escapeHTML);

    if (state.viewMode === 'single') {
      const shopsHTML = item.recommendedShops
        ? '<div class="shops-row"><strong>Recommended Shops:</strong> ' + escapeHTML(item.recommendedShops) + '</div>'
        : '';
      return (
        '<article class="' + cardClasses + '" data-album-id="' + item.id + '" data-action="open-lb" data-lb-idx="' + lightboxIdx + '" tabindex="0">' +
          '<div class="cover-box">' +
            '<div id="art-slot-' + item.id + '" class="art-slot">' + opts.buildCoverInnerHTML(item) + '</div>' +
            '<span class="badge-kana">' + escapeHTML(item.kana) + '</span>' +
            '<button type="button" class="check-btn ' + (isAcquired ? 'checked' : '') + '" data-action="toggle-acq" data-id="' + item.id + '" aria-pressed="' + (isAcquired ? 'true' : 'false') + '" aria-label="Toggle acquired">' +
              '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8"><path d="M5 13l4 4L19 7" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
            '</button>' +
          '</div>' +
          '<div class="single-meta">' +
            '<div id="single-variants-' + item.id + '" class="variant-pills-row">' + opts.buildSingleVariantPillsHTML(item) + '</div>' +
            '<div class="single-top-row">' +
              '<div>' +
                '<div class="single-artist">' + escapeHTML(item.artist) + '</div>' +
                '<div class="single-artist-ja">' + escapeHTML(item.artistJa) + '</div>' +
              '</div>' +
              '<div class="single-badges-right">' +
                buildPriorityBadgeHTML(item.priority, escapeHTML) +
                '<span class="price-badge">' + escapeHTML(item.price) + '</span>' +
              '</div>' +
            '</div>' +
            '<div>' +
              '<h2 class="single-title">' + escapeHTML(item.title) + '</h2>' +
              '<p class="single-title-ja">' + escapeHTML(item.titleJa) + '</p>' +
              ownedBadgesHTML +
              trackChipHTML +
            '</div>' +
            '<div class="badges-wrap">' +
              '<button type="button" class="chip-btn chip-mono" data-action="copy-cat" data-catno="' + escapeAttr(item.regCatNo || item.catalog) + '" title="Copy catalog number">' +
                '<span>📋 ' + escapeHTML(item.catalog) + '</span>' +
              '</button>' +
              '<button type="button" class="chip-btn chip-btn-warn" data-action="refetch-one" data-id="' + item.id + '">' +
                '<span id="refresh-icon-' + item.id + '" class="refresh-icon ' + spinningClass + '">↻</span>' +
                '<span>Re-fetch Covers</span>' +
              '</button>' +
            '</div>' +
            '<div class="filing-box">' +
              '<div><strong>' + (isDigital ? 'Note:' : 'どこで探す:') + '</strong> ' + escapeHTML(item.filing) + '</div>' +
              shopsHTML +
            '</div>' +
            '<button type="button" class="acquire-full-btn ' + (isAcquired ? 'is-acquired' : '') + '" data-action="toggle-acq" data-id="' + item.id + '">' +
              (isDigital
                ? (isAcquired ? '✓ Saved / Streamed' : '+ Mark Saved (Digital)')
                : (isAcquired ? '✓ In Crate (Acquired)' : '+ Mark Acquired')) +
            '</button>' +
          '</div>' +
        '</article>'
      );
    }

    return (
      '<article class="' + cardClasses + '" data-album-id="' + item.id + '" data-action="open-lb" data-lb-idx="' + lightboxIdx + '" tabindex="0">' +
        '<div class="cover-box">' +
          '<div id="art-slot-' + item.id + '" class="art-slot">' + opts.buildCoverInnerHTML(item) + '</div>' +
          '<span class="badge-kana">' + escapeHTML(item.kana) + '</span>' +
          '<span class="badge-price-top">' + escapeHTML((item.price || '—').split('(')[0].trim()) + '</span>' +
          '<button type="button" class="check-btn ' + (isAcquired ? 'checked' : '') + '" data-action="toggle-acq" data-id="' + item.id + '" aria-pressed="' + (isAcquired ? 'true' : 'false') + '" aria-label="Toggle acquired">' +
            '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8"><path d="M5 13l4 4L19 7" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
          '</button>' +
          '<button type="button" class="refresh-cover-btn" data-action="cycle-one" data-id="' + item.id + '" title="Switch edition cover or fetch cover" aria-label="Refresh cover">' +
            '<span id="refresh-icon-' + item.id + '" class="refresh-icon refresh-icon--grid ' + spinningClass + '">↻</span>' +
          '</button>' +
        '</div>' +
        '<div class="grid-meta">' +
          '<div class="grid-artist">' + escapeHTML(item.artist) + '</div>' +
          '<div class="grid-title">' + escapeHTML(item.title) + '</div>' +
          '<div class="grid-cat">' + escapeHTML(item.regCatNo || item.catalog) + '</div>' +
          ownedBadgesHTML +
          trackChipHTML +
        '</div>' +
      '</article>'
    );
  }

  function renderLightbox(opts) {
    const filtered = opts.filtered;
    const state = opts.state;
    const escapeHTML = opts.escapeHTML;
    const escapeAttr = opts.escapeAttr;
    if (filtered.length === 0) {
      opts.closeLightbox();
      return;
    }
    if (state.lightboxIndex >= filtered.length) state.lightboxIndex = 0;
    const item = filtered[state.lightboxIndex];
    opts.enqueueCoverLookup(item.id, true);
    opts.syncTrackUiForLightboxItem(item);

    document.getElementById('lbCounter').textContent = (state.lightboxIndex + 1) + ' / ' + filtered.length;
    document.getElementById('lbCategoryBadge').textContent = item.category;
    const priorityBadge = document.getElementById('lbPriorityBadge');
    if (priorityBadge) {
      if (item.priority) {
        priorityBadge.textContent = 'Priority: ' + item.priority;
        priorityBadge.className = 'priority-badge ' + getPriorityToneClass(item.priority);
      } else {
        priorityBadge.textContent = '';
        priorityBadge.className = 'priority-badge hidden';
      }
    }
    document.getElementById('lbArtist').textContent = item.artist;
    document.getElementById('lbArtistJa').textContent = item.artistJa;
    document.getElementById('lbTitle').textContent = item.title;
    document.getElementById('lbTitleJa').textContent = item.titleJa;
    document.getElementById('lbCatalogText').textContent = '📋 ' + item.catalog;
    document.getElementById('lbPrice').textContent = item.price;

    const colMode = opts.colMode;
    const filingLabelEl = document.getElementById('lbFilingLabel');
    if (filingLabelEl) {
      filingLabelEl.textContent = colMode ? 'Collection Info:' : (item.digitalOnly ? 'Note:' : 'どこで探す (Shelf):');
    }
    if (colMode) {
      const infoParts = [];
      if (item.purchaseShop) infoParts.push('Shop: ' + item.purchaseShop);
      if (item.purchaseDate) infoParts.push('Date: ' + item.purchaseDate);
      if (item.barcode) infoParts.push('Barcode: ' + item.barcode);
      if (item.notes) infoParts.push('Notes: ' + item.notes);
      document.getElementById('lbFiling').textContent = infoParts.length > 0 ? infoParts.join(' · ') : 'In Owned Collection';
    } else {
      document.getElementById('lbFiling').textContent = item.filing;
    }

    const shopsRow = document.getElementById('lbShopsRow');
    const shopsEl = document.getElementById('lbShops');
    if (shopsRow && shopsEl) {
      if (!colMode && item.recommendedShops) {
        shopsEl.textContent = item.recommendedShops;
        shopsRow.classList.remove('hidden');
      } else {
        shopsEl.textContent = '';
        shopsRow.classList.add('hidden');
      }
    }

    const xref = !colMode ? opts.getHuntCrossRef(item) : null;
    const crossRefBox = document.getElementById('lbOwnedCrossRefBox');
    if (crossRefBox) {
      const hasOverlap = !!(xref && xref.trackOverlap && (xref.trackOverlap.exactCount > 0 || xref.trackOverlap.variantCount > 0));
      if (!colMode && xref && (xref.status !== 'none' || hasOverlap)) {
        const lines = [];
        if (xref.status === 'exact') {
          const labels = (xref.matchedReleases || []).map(function (r) {
            return escapeHTML(r.catNo + (r.editionLabel ? ' (' + r.editionLabel + ')' : ''));
          }).join(', ');
          lines.push('<div><strong>✓ Exact Edition Already Owned:</strong> ' + labels + '</div>');
        } else if (xref.status === 'other_edition') {
          const labels = (xref.matchedReleases || []).map(function (r) {
            return escapeHTML(r.catNo + (r.editionLabel ? ' (' + r.editionLabel + ')' : ''));
          }).join(', ');
          lines.push('<div><strong>Other Edition Owned:</strong> ' + labels + '</div>');
        }
        if (hasOverlap) {
          const ov = xref.trackOverlap;
          const sourcesMap = new Map();
          ov.matches.forEach(function (m) {
            if (m && m.matchType !== 'none' && m.ownedRelease) {
              sourcesMap.set(m.ownedRelease.id, m.ownedRelease.catNo + ' (' + m.ownedRelease.title + ')');
            }
          });
          const summaryParts = [];
          if (ov.exactCount > 0) summaryParts.push(ov.exactCount + ' exact');
          if (ov.variantCount > 0) summaryParts.push(ov.variantCount + ' variant');
          lines.push(
            '<div><strong>Track Overlap:</strong> ' + summaryParts.join(', ') + ' of ' + ov.total + ' tracks · Found on: ' +
            escapeHTML(Array.from(sourcesMap.values()).join(', ')) + '</div>'
          );
        }
        crossRefBox.innerHTML = lines.join('');
        crossRefBox.className = 'lb-crossref-box' +
          (xref.status === 'other_edition' ? ' crossref-other' : xref.status === 'none' ? ' crossref-tracks' : '');
      } else {
        crossRefBox.innerHTML = '';
        crossRefBox.className = 'lb-crossref-box hidden';
      }
    }

    const artBox = document.getElementById('lbArtBox');
    artBox.innerHTML = opts.buildCoverInnerHTML(item);
    opts.attachImageErrorHandlers(artBox);
    if (opts.direction) {
      opts.triggerCarouselAnimation(artBox, opts.direction);
    }

    const coverResolver = opts.coverResolver;
    const qText = typeof coverResolver.buildJacketSearchQuery === 'function'
      ? coverResolver.buildJacketSearchQuery(item)
      : [item.regCatNo || '', item.artist || '', item.titleJa || item.title || '', item.digitalOnly ? 'ジャケット' : '通常盤 CD'].filter(Boolean).join(' ').trim();
    document.getElementById('lbGoogleSearchLink').href = 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(qText);

    const isAcquired = !colMode && !!state.acquiredMap[item.id];
    const acqBtn = document.getElementById('lbAcquireBtn');
    acqBtn.classList.toggle('hidden', colMode);
    if (!colMode) {
      acqBtn.textContent = item.digitalOnly
        ? (isAcquired ? '✓ Saved / Streamed' : '+ Mark Saved (Digital)')
        : (isAcquired ? '✓ In Crate (Acquired)' : '+ Mark Acquired');
    }

    const graduateBtn = document.getElementById('lbGraduateBtn');
    if (graduateBtn) {
      graduateBtn.classList.toggle('hidden', colMode || !!item.digitalOnly);
    }
    const editReleaseBtn = document.getElementById('lbEditReleaseBtn');
    if (editReleaseBtn) {
      editReleaseBtn.classList.toggle('hidden', !colMode);
    }
    const deleteReleaseBtn = document.getElementById('lbDeleteReleaseBtn');
    if (deleteReleaseBtn) {
      deleteReleaseBtn.classList.toggle('hidden', !colMode);
    }

    const activeInfo = opts.getActiveVariant(item);
    const variantsPanel = document.getElementById('lbVariantsPanel');
    const variantsList = document.getElementById('lbVariantsList');
    if (activeInfo && activeInfo.variants.length > 0) {
      variantsPanel.classList.remove('hidden');
      document.getElementById('lbVariantsHeading').textContent = 'Saved Edition Covers (' + activeInfo.variants.length + ')';
      document.getElementById('lbActiveVariantBadge').textContent = activeInfo.variant.label;
      variantsList.innerHTML = activeInfo.variants.map(function (v, vIdx) {
        const isSel = vIdx === activeInfo.index;
        return (
          '<div class="lb-var-chip ' + (isSel ? 'active' : '') + '" data-action="select-var" data-id="' + item.id + '" data-idx="' + vIdx + '">' +
            '<img src="' + escapeAttr(v.url) + '" alt="" class="lb-var-thumb" />' +
            '<div>' +
              '<div class="lb-var-title">' + escapeHTML(v.label) + '</div>' +
              '<div class="lb-var-sub">' + escapeHTML(v.catNo || v.source) + '</div>' +
            '</div>' +
            '<button type="button" class="lb-var-del" data-action="del-var" data-id="' + item.id + '" data-idx="' + vIdx + '" aria-label="Remove variant">×</button>' +
          '</div>'
        );
      }).join('');
    } else {
      variantsPanel.classList.add('hidden');
    }

    const strip = document.getElementById('lbFilmstrip');
    strip.innerHTML = filtered.map(function (fItem, i) {
      const active = i === state.lightboxIndex;
      const actVar = opts.getActiveVariant(fItem);
      const thumbSrc = actVar ? actVar.variant.url : opts.buildJewelCaseDataURI(fItem);
      return (
        '<button type="button" class="film-thumb ' + (active ? 'active' : '') + '" data-action="open-lb" data-lb-idx="' + i + '">' +
          '<img src="' + escapeAttr(thumbSrc) + '" alt="" class="lb-film-img" />' +
        '</button>'
      );
    }).join('');

    opts.renderLightboxTracksPanel(item, xref);
  }

  const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
    'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function isElementVisibleForFocus(el) {
    if (!el || el.disabled) return false;
    let cur = el;
    while (cur) {
      if (cur.classList && typeof cur.classList.contains === 'function' && cur.classList.contains('hidden')) {
        return false;
      }
      if (typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && cur.nodeType === 1) {
        const cs = window.getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
          return false;
        }
      }
      cur = cur.parentElement || null;
    }
    return true;
  }

  function getFocusableElements(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    const list = container.querySelectorAll(FOCUSABLE_SELECTOR);
    return [].slice.call(list).filter(isElementVisibleForFocus);
  }

  function createModalFocusManager() {
    const stack = [];

    function focusSafely(el) {
      if (el && typeof el.focus === 'function') {
        el.focus();
      }
    }

    function openModal(modalEl, opts) {
      if (!modalEl) return;
      const options = opts || {};
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].modal === modalEl) stack.splice(i, 1);
      }
      const docActive = typeof document !== 'undefined' ? document.activeElement : null;
      const entry = {
        modal: modalEl,
        triggerEl: options.triggerEl !== undefined ? options.triggerEl : docActive,
        onEscape: typeof options.onEscape === 'function' ? options.onEscape : null,
        ignoreEscapeInInputs: Boolean(options.ignoreEscapeInInputs)
      };
      stack.push(entry);

      const initial = options.initialFocusEl;
      if (initial && isElementVisibleForFocus(initial)) {
        focusSafely(initial);
        return;
      }
      const focusables = getFocusableElements(modalEl);
      if (focusables.length > 0) {
        focusSafely(focusables[0]);
        return;
      }
      if (typeof modalEl.getAttribute === 'function' && typeof modalEl.setAttribute === 'function' && !modalEl.getAttribute('tabindex')) {
        modalEl.setAttribute('tabindex', '-1');
      }
      focusSafely(modalEl);
    }

    function closeModal(modalEl, opts) {
      if (!modalEl) return;
      let removed = null;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].modal === modalEl) {
          removed = stack.splice(i, 1)[0];
          break;
        }
      }
      const shouldRestore = !opts || opts.restoreFocus !== false;
      if (shouldRestore && removed && removed.triggerEl && isElementVisibleForFocus(removed.triggerEl)) {
        focusSafely(removed.triggerEl);
      }
    }

    function getActiveEntry() {
      for (let i = stack.length - 1; i >= 0; i--) {
        const entry = stack[i];
        if (entry.modal && entry.modal.classList && entry.modal.classList.contains('open')) {
          return entry;
        }
      }
      return null;
    }

    function handleKeydown(e) {
      const top = getActiveEntry();
      if (!top || !e) return false;
      if (e.key === 'Escape') {
        const tag = e.target && e.target.tagName;
        if (top.ignoreEscapeInInputs && (tag === 'INPUT' || tag === 'TEXTAREA')) {
          return false;
        }
        if (top.onEscape) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          top.onEscape();
          return true;
        }
        return false;
      }
      if (e.key !== 'Tab') return false;

      const focusables = getFocusableElements(top.modal);
      if (focusables.length === 0) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        focusSafely(top.modal);
        return true;
      }
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const idx = focusables.indexOf(active);
      if (e.shiftKey) {
        if (idx <= 0) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusSafely(focusables[focusables.length - 1]);
          return true;
        }
      } else if (idx === -1 || idx === focusables.length - 1) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        focusSafely(focusables[0]);
        return true;
      }
      return false;
    }

    return {
      openModal: openModal,
      closeModal: closeModal,
      handleKeydown: handleKeydown,
      getActiveModal: function () {
        const top = getActiveEntry();
        return top ? top.modal : null;
      },
      isAnyModalOpen: function () {
        return getActiveEntry() !== null;
      }
    };
  }

  const sharedModalFocus = createModalFocusManager();

  function renderCollectionStats(opts) {
    const bar = typeof document !== 'undefined' ? document.getElementById('collectionStatsBar') : null;
    if (!bar) return;
    if (
      !opts ||
      !opts.colMode ||
      !Array.isArray(opts.ownedReleases) ||
      opts.ownedReleases.length === 0 ||
      !opts.collectionMod ||
      typeof opts.collectionMod.computeCollectionStats !== 'function'
    ) {
      bar.innerHTML = '';
      bar.classList.add('hidden');
      return;
    }

    const esc = typeof opts.escapeHTML === 'function'
      ? opts.escapeHTML
      : function (s) {
          return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };
    const stats = opts.collectionMod.computeCollectionStats(opts.ownedReleases);
    const chips = [
      '<span class="collection-stat-chip"><strong>Tracks:</strong> ' +
        stats.withTracksCount + '/' + stats.totalReleases + ' (' + stats.trackCoveragePct + '%)</span>'
    ];
    if (stats.spendByCurrency.length > 0) {
      chips.push(
        '<span class="collection-stat-chip"><strong>Spend:</strong> ' +
        stats.spendByCurrency.map(function (s) { return esc(s.formatted); }).join(' · ') +
        '</span>'
      );
    }
    if (stats.topCategory) {
      chips.push(
        '<span class="collection-stat-chip"><strong>Top Category:</strong> ' +
        esc(stats.topCategory.name) + ' (' + stats.topCategory.count + ')</span>'
      );
    }
    if (stats.topShop) {
      chips.push(
        '<span class="collection-stat-chip"><strong>Top Shop:</strong> ' +
        esc(stats.topShop.name) + ' (' + stats.topShop.count + ')</span>'
      );
    }
    bar.innerHTML = chips.join('');
    bar.classList.remove('hidden');
  }

  function downloadTextFile(filename, mimeType, textContent) {
    try {
      if (typeof Blob === 'function' && typeof window !== 'undefined' && window.URL && typeof window.URL.createObjectURL === 'function') {
        const blob = new Blob([textContent], { type: mimeType });
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        if (typeof window.URL.revokeObjectURL === 'function') window.URL.revokeObjectURL(url);
        return true;
      }
    } catch (err) {}
    return false;
  }

  function readUploadedTextFile(file) {
    if (!file) return Promise.reject(new Error('No file selected'));
    if (typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('Failed to read file')); };
      reader.readAsText(file);
    });
  }

  const exported = {
    DEFAULT_PAGE_SIZE: DEFAULT_PAGE_SIZE,
    PAGE_SIZE_OPTIONS: PAGE_SIZE_OPTIONS,
    HUNT_SORT_OPTIONS: HUNT_SORT_OPTIONS,
    COLLECTION_SORT_OPTIONS: COLLECTION_SORT_OPTIONS,
    FOCUSABLE_SELECTOR: FOCUSABLE_SELECTOR,
    isElementVisibleForFocus: isElementVisibleForFocus,
    getFocusableElements: getFocusableElements,
    createModalFocusManager: createModalFocusManager,
    sharedModalFocus: sharedModalFocus,
    normalizeSortMode: normalizeSortMode,
    parseSortablePrice: parseSortablePrice,
    sortItemsForMode: sortItemsForMode,
    renderSortControl: renderSortControl,
    getCategoryColorIndex: getCategoryColorIndex,
    getCategoryColor: getCategoryColor,
    deriveCategories: deriveCategories,
    parsePageSize: parsePageSize,
    paginateList: paginateList,
    buildPageSequence: buildPageSequence,
    renderPager: renderPager,
    getPriorityToneClass: getPriorityToneClass,
    buildPriorityBadgeHTML: buildPriorityBadgeHTML,
    buildHuntOwnedBadgesHTML: buildHuntOwnedBadgesHTML,
    getTrackSourceDisplay: getTrackSourceDisplay,
    buildTrackListRowsHTML: buildTrackListRowsHTML,
    renderLightboxTracksPanel: renderLightboxTracksPanel,
    buildCoverInnerHTML: buildCoverInnerHTML,
    buildSingleVariantPillsHTML: buildSingleVariantPillsHTML,
    renderCategoryPills: renderCategoryPills,
    buildCardHTML: buildCardHTML,
    renderLightbox: renderLightbox,
    renderCollectionStats: renderCollectionStats,
    downloadTextFile: downloadTextFile,
    readUploadedTextFile: readUploadedTextFile
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appRender = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
