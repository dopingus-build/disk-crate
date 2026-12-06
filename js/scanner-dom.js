/**
 * @fileoverview Pure DOM/HTML markup builders and Spine debug renderer for the
 * opt-in Camera Scanner (`window.DiskCrate.scannerDom`). Zero side effects on load.
 */
(function (root) {
  'use strict';

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildScannerModalHtml() {
    return (
      '<div class="scanner-dialog">' +
        '<div class="scanner-header">' +
          '<div class="scanner-title-group">' +
            '<h2 id="scannerModalHeading" class="scanner-title">Disk Crate</h2>' +
            '<span id="scannerLivePill" class="scanner-live-pill idle">Idle</span>' +
          '</div>' +
          '<div class="scanner-btn-group">' +
            '<button id="scannerBatchToggleBtn" type="button" class="btn">Batch: Off</button>' +
            '<button id="scannerViewManagerBtn" type="button" class="btn">⚙ Engine</button>' +
            '<button id="closeScannerModalBtn" type="button" class="btn" aria-label="Close scanner">✕</button>' +
          '</div>' +
        '</div>' +

        '<!-- Opt-In Download Confirmation Gate -->' +
        '<section id="scannerGatePanel" class="scanner-panel">' +
          '<div class="scanner-gate-card">' +
            '<strong class="scanner-gate-heading">Download Opt-In WASM Scanner Runtime?</strong>' +
            '<p class="scanner-gate-desc">' +
              'Disk Crate loads 0 bytes of scanner runtime on startup. Confirm below to download and SHA-256 verify the local runtime pack into isolated Cache Storage so scanning works offline.' +
            '</p>' +
            '<div class="scanner-gate-meta">' +
              '<span id="scannerGateSizeText">Estimated download: checking manifest...</span>' +
              '<span>· Zero effect on Hunt or Owned databases · 1-click Wipe anytime</span>' +
            '</div>' +
            '<div id="scannerGateError" class="scanner-error-banner hidden"></div>' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerConfirmDownloadBtn" type="button" class="btn btn-primary">Download &amp; Enable Scanner</button>' +
              '<button id="scannerOpenManagerBtn" type="button" class="btn">Manage Packs</button>' +
              '<button id="scannerCancelGateBtn" type="button" class="btn">Cancel</button>' +
            '</div>' +
          '</div>' +
        '</section>' +

        '<!-- Continuous Live Viewfinder -->' +
        '<section id="scannerViewfinderPanel" class="scanner-panel hidden">' +
          '<div id="scannerCoverCollapsedBar" class="scanner-cover-collapsed-bar hidden">' +
            '<span class="scanner-cover-collapsed-label">Cover captured · camera paused</span>' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerRetakeCoverBtn" type="button" class="btn btn-primary">Retake Cover</button>' +
              '<button id="scannerCollapsedToBarcodeBtn" type="button" class="btn">Barcode</button>' +
              '<button id="scannerCollapsedToSpineBtn" type="button" class="btn">Spine</button>' +
            '</div>' +
          '</div>' +
          '<div id="scannerViewfinderWrap" class="scanner-viewfinder-wrap">' +
            '<video id="scannerVideo" autoplay playsinline muted></video>' +
            '<div class="scanner-mode-switch" role="tablist" aria-label="Scan mode">' +
              '<button id="scannerModeBarcodeBtn" type="button" class="scanner-mode-tab active">Barcode</button>' +
              '<button id="scannerModeSpineBtn" type="button" class="scanner-mode-tab">Spine</button>' +
              '<button id="scannerModeCoverBtn" type="button" class="scanner-mode-tab">Cover</button>' +
            '</div>' +
            '<div id="scannerReticle" class="scanner-reticle">' +
              '<span id="scannerReticleLabel" class="scanner-reticle-label">Align Barcode</span>' +
            '</div>' +
            '<div id="scannerLightHint" class="scanner-vf-pill scanner-vf-pill--top-left hidden"></div>' +
            '<div class="scanner-vf-controls">' +
              '<button id="scannerZoomBtn" type="button" class="scanner-vf-btn" title="Cycle Zoom (1× / 2× / 3×)" aria-label="Cycle camera zoom">1×</button>' +
              '<button id="scannerSpineOrientBtn" type="button" class="scanner-vf-btn hidden" title="Auto-rotate text (0° / ±90°)" aria-label="Auto-rotate text (0° / ±90°)">⟳</button>' +
              '<button id="scannerTorchBtn" type="button" class="scanner-vf-btn hidden" title="Toggle Flashlight" aria-label="Toggle flashlight">⚡</button>' +
              '<button id="scannerSwitchCamBtn" type="button" class="scanner-vf-btn" title="Switch Camera" aria-label="Switch camera">🔄</button>' +
              '<button id="scannerSoundToggleBtn" type="button" class="scanner-vf-btn" title="Sound Off" aria-label="Sound Off">🔇</button>' +
            '</div>' +
            '<button id="scannerCodePill" type="button" class="scanner-vf-pill scanner-vf-pill--code hidden" title="Tap to edit detected code"></button>' +
            '<div id="scannerSpineOptInOverlay" class="scanner-spine-optin hidden">' +
              '<div id="scannerSpineOptInText">Download offline Spine OCR pack?</div>' +
              '<div class="scanner-btn-group">' +
                '<button id="scannerEnableSpineOcrBtn" type="button" class="btn btn-primary">Download Spine OCR</button>' +
                '<button id="scannerCancelSpineOcrBtn" type="button" class="btn">Back to Barcode</button>' +
              '</div>' +
            '</div>' +
            '<div id="scannerCoverOptInOverlay" class="scanner-spine-optin hidden">' +
              '<div id="scannerCoverOptInText">Download offline Front-Cover Matcher pack?</div>' +
              '<div class="scanner-btn-group">' +
                '<button id="scannerEnableCoverBtn" type="button" class="btn btn-primary">Download Cover Matcher</button>' +
                '<button id="scannerCancelCoverBtn" type="button" class="btn">Back to Barcode</button>' +
              '</div>' +
            '</div>' +
            '<div id="scannerPauseOverlay" class="scanner-spine-optin hidden">' +
              '<div id="scannerPauseText">Camera paused while away</div>' +
              '<div class="scanner-btn-group">' +
                '<button id="scannerResumeCamBtn" type="button" class="btn btn-primary">Resume Camera</button>' +
              '</div>' +
            '</div>' +
            '<canvas id="scannerCanvas" class="scanner-canvas-hidden"></canvas>' +
          '</div>' +
          '<div id="scannerZoomBar" class="scanner-zoom-bar">' +
            '<button id="scannerZoomOutBtn" type="button" class="btn scanner-zoom-step-btn" aria-label="Zoom out">−</button>' +
            '<input id="scannerZoomSlider" class="scanner-zoom-slider" type="range" min="1" max="3" step="0.1" value="1" aria-label="Camera zoom" />' +
            '<button id="scannerZoomInBtn" type="button" class="btn scanner-zoom-step-btn" aria-label="Zoom in">+</button>' +
            '<span id="scannerZoomValue" class="scanner-zoom-val">1×</span>' +
          '</div>' +
          '<div id="scannerSpineLiveBar" class="scanner-spine-live-bar hidden">' +
            '<span id="scannerSpineLiveText" class="scanner-spine-live-text">Spine OCR ready</span>' +
            '<button id="scannerDebugToggleBtn" type="button" class="btn scanner-debug-toggle-btn" aria-expanded="false">Debug ▾</button>' +
          '</div>' +
          '<div id="scannerCoverActionBar" class="scanner-cover-bar hidden">' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerSnapCoverBtn" type="button" class="btn btn-primary">Scan Cover</button>' +
              '<button id="scannerSyncCoverIndexBtn" type="button" class="btn">Sync Index</button>' +
            '</div>' +
            '<span id="scannerCoverIndexSummary" class="scanner-spine-live-text">0 indexed</span>' +
          '</div>' +
          '<div id="scannerCamErrorRow" class="scanner-cam-error-row hidden">' +
            '<div id="scannerCamError" class="scanner-error-banner hidden"></div>' +
            '<button id="scannerStartCamBtn" type="button" class="btn">Retry Cam</button>' +
          '</div>' +
        '</section>' +

        '<!-- Front-Cover Visual Match Results & Google Lens Fallback -->' +
        '<div id="scannerCoverResultsBox" class="scanner-cover-results hidden">' +
          '<div class="scanner-cover-snap-row">' +
            '<img id="scannerCoverSnapImg" class="scanner-cover-snap-img" src="" alt="Captured cover" />' +
            '<div class="scanner-cover-summary-wrap">' +
              '<div id="scannerCoverMatchSummary" class="scanner-cover-summary"></div>' +
              '<div class="scanner-btn-group scanner-cover-actions">' +
                '<button id="scannerCoverAddPhotoBtn" type="button" class="btn">+ Add with This Photo</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div id="scannerCoverCandList" class="scanner-cover-cand-list"></div>' +
          '<div class="scanner-lens-box">' +
            '<div class="scanner-lens-row">' +
              '<button id="scannerShareLensBtn" type="button" class="btn">Share to Google Lens</button>' +
              '<input id="scannerLensInput" class="drawer-input" type="text" placeholder="Paste Google Lens link, title, or catalog #" aria-label="Paste Google Lens link, title, or catalog number" />' +
              '<button id="scannerLensLookupBtn" type="button" class="btn btn-primary">Resolve</button>' +
            '</div>' +
            '<div id="scannerLensHint" class="scanner-lens-hint hidden"></div>' +
          '</div>' +
        '</div>' +

        '<!-- Editable Code / Manual Lookup Bar -->' +
        '<div class="scanner-manual-box">' +
          '<div class="scanner-manual-row">' +
            '<input id="scannerManualInput" class="drawer-input" type="text" placeholder="Barcode or catalog # (e.g. KSCL-737)" aria-label="Manual barcode or catalog number" />' +
            '<button id="scannerManualSubmitBtn" type="button" class="btn">Lookup</button>' +
            '<button id="scannerResumeScanBtn" type="button" class="btn btn-primary hidden">Resume</button>' +
          '</div>' +
        '</div>' +

        '<!-- Immediate Shop-First Result Spotlight -->' +
        '<div id="scannerManualResult" class="scanner-result-spotlight hidden"></div>' +

        '<!-- Spine OCR Diagnostics (placed below Spotlight card so matches stay visible) -->' +
        '<div id="scannerDebugPanel" class="scanner-debug-panel hidden">' +
          '<canvas id="scannerDebugCanvas" class="scanner-debug-canvas"></canvas>' +
          '<pre id="scannerDebugText" class="scanner-debug-pre">Waiting for Spine OCR frames...</pre>' +
        '</div>' +

        '<!-- Engine Manager -->' +
        '<section id="scannerManagerPanel" class="scanner-panel hidden">' +
          '<div id="scannerCapsText" class="preset-sub"></div>' +
          '<div id="scannerCacheFootprint" class="count-mono scanner-cache-footprint">Offline Scanner Cache: 0 B</div>' +
          '<div class="scanner-diag-box">' +
            '<div class="scanner-hud-bar">' +
              '<span id="scannerHudStatus" class="scanner-hud-status">Initializing WASM Worker...</span>' +
              '<span id="scannerFrameCounter" class="count-mono">0 frames</span>' +
            '</div>' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerGuideToggleBtn" type="button" class="btn">Guide: Barcode / Spine</button>' +
            '</div>' +
          '</div>' +
          '<div id="scannerManagerPacksList" class="scanner-pack-list"></div>' +
          '<div class="scanner-controls-row">' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerPreDownloadAllBtn" type="button" class="btn btn-primary">Pre-Download Available</button>' +
              '<button id="scannerBackToScanBtn" type="button" class="btn">← Back to Scanner</button>' +
            '</div>' +
            '<button id="scannerWipeBtn" type="button" class="btn btn-danger">Wipe Scanner Engine &amp; Cache</button>' +
          '</div>' +
        '</section>' +

        '<!-- Phase 3b Batch Queue Tray -->' +
        '<section id="scannerBatchTray" class="scanner-batch-tray hidden">' +
          '<div class="scanner-batch-header">' +
            '<strong id="scannerBatchSummary" class="scanner-batch-summary">0 queued</strong>' +
            '<div class="scanner-btn-group">' +
              '<button id="scannerBatchDefaultsToggleBtn" type="button" class="btn">Options ▾</button>' +
              '<button id="scannerClearBatchBtn" type="button" class="btn">Clear</button>' +
              '<button id="scannerCommitBatchBtn" type="button" class="btn btn-primary" disabled>Add All (0)</button>' +
            '</div>' +
          '</div>' +
          '<div id="scannerBatchDefaultsRow" class="scanner-batch-defaults hidden">' +
            '<input id="scannerBatchShop" class="drawer-input" type="text" placeholder="Shop (optional)" />' +
            '<input id="scannerBatchDate" class="drawer-input" type="text" placeholder="Date YYYY-MM-DD" />' +
            '<input id="scannerBatchCategory" class="drawer-input" type="text" placeholder="Category (optional)" />' +
          '</div>' +
          '<div id="scannerBatchList" class="scanner-batch-list"></div>' +
        '</section>' +
      '</div>'
    );
  }

  function resolveThumbInfo(targetMode, itemId, cand, itemRecord, opts) {
    if (opts && opts.skipCoverHydrate) {
      return { url: opts.resolvedCoverUrl ? String(opts.resolvedCoverUrl) : '', isGuessedMbid: false };
    }
    if (targetMode && itemId && opts && typeof opts.getLocalCoverUrl === 'function') {
      const localUrl = opts.getLocalCoverUrl(targetMode, itemId);
      if (localUrl) return { url: localUrl, isGuessedMbid: false };
    }
    if (cand && cand.coverUrl) {
      return { url: String(cand.coverUrl), isGuessedMbid: false };
    }
    if (cand && cand.mbid) {
      return {
        url: 'https://coverartarchive.org/release/' + encodeURIComponent(String(cand.mbid)) + '/front-500',
        isGuessedMbid: Boolean(targetMode && itemId)
      };
    }
    if (itemRecord && itemRecord.mbid) {
      return {
        url: 'https://coverartarchive.org/release/' + encodeURIComponent(String(itemRecord.mbid)) + '/front-500',
        isGuessedMbid: Boolean(targetMode && itemId)
      };
    }
    return { url: '', isGuessedMbid: false };
  }

  function buildLoadingThumbInnerHtml() {
    return (
      '<span class="scanner-spin-ring"></span>' +
      '<svg class="scanner-spin-disc" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">' +
        '<circle cx="12" cy="12" r="9" />' +
        '<circle cx="12" cy="12" r="2.6" />' +
        '<path d="M12 3a9 9 0 0 1 6.36 2.64" stroke-linecap="round" />' +
      '</svg>'
    );
  }

  function buildThumbHtml(thumbUrl, altText, thumbOpts) {
    const opts = thumbOpts || {};
    if (thumbUrl) {
      const fbAttrs = opts.fallbackMode && opts.fallbackId
        ? ' data-cover-fallback-mode="' + escHtml(opts.fallbackMode) + '" data-cover-fallback-id="' + escHtml(opts.fallbackId) + '"'
        : '';
      return (
        '<div class="scanner-thumb" data-scanner-thumb="1">' +
          '<img src="' + escHtml(thumbUrl) + '" alt="' + escHtml(altText || 'Cover art') + '" loading="lazy"' + fbAttrs + ' />' +
        '</div>'
      );
    }
    if (opts.pendingCover) {
      return '<div class="scanner-thumb scanner-thumb--loading" data-scanner-thumb="1" aria-hidden="true">' + buildLoadingThumbInnerHtml() + '</div>';
    }
    return '<div class="scanner-thumb" data-scanner-thumb="1" aria-hidden="true"><span>💿</span></div>';
  }

  function buildLoadingThumbHtml() {
    return '<div class="scanner-thumb scanner-thumb--loading" aria-hidden="true">' + buildLoadingThumbInnerHtml() + '</div>';
  }

  function buildMatchCardHtml(norm, match, viaLabel, cand, opts) {
    const options = opts || {};
    const clearBtnHtml = '<button type="button" class="btn scanner-clear-btn" data-scanner-clear="1" aria-label="Scan next">Scan Next</button>';
    const editCodeBtnHtml = '<button type="button" class="btn scanner-clear-btn" data-scanner-edit-code="' + escHtml(norm.code) + '" aria-label="Edit code">Edit</button>';
    const topActionsHtml = '<div class="scanner-hero-actions-top">' + editCodeBtnHtml + clearBtnHtml + '</div>';
    const queueBtnHtml = options.hasBatchQueue
      ? '<button type="button" class="btn" data-scanner-queue="' + escHtml(norm.code) + '">+ Queue</button>'
      : '';
    const viaNote = viaLabel && viaLabel !== norm.code
      ? ' · via ' + escHtml(viaLabel)
      : '';

    if (match.status === 'owned' && match.owned) {
      const ownedThumbInfo = resolveThumbInfo('owned', match.owned.id, cand, match.owned, options);
      const ownedThumb = buildThumbHtml(
        ownedThumbInfo.url,
        match.owned.artist + ' — ' + match.owned.title,
        {
          pendingCover: !ownedThumbInfo.url && Boolean(options.canHydrateCover),
          fallbackMode: ownedThumbInfo.isGuessedMbid ? 'owned' : '',
          fallbackId: ownedThumbInfo.isGuessedMbid ? match.owned.id : ''
        }
      );
      return (
        '<div class="scanner-hero-card scanner-hero-card--owned">' +
          '<div class="scanner-hero-top">' +
            ownedThumb +
            '<div class="scanner-hero-body">' +
              '<div class="scanner-hero-head">' +
                '<span class="tag-sky tag-owned">Already Owned</span>' +
              '</div>' +
              '<strong>' + escHtml(match.owned.artist + ' — ' + match.owned.title) + '</strong>' +
              '<div class="preset-sub">' + escHtml(match.owned.catNo) + viaNote + '</div>' +
            '</div>' +
            topActionsHtml +
          '</div>' +
          '<div class="scanner-match-actions">' +
            '<button type="button" class="btn btn-primary" data-scanner-jump="owned" data-target-id="' + escHtml(match.owned.id) + '">View in Collection</button>' +
          '</div>' +
        '</div>'
      );
    }

    if (match.status === 'hunt' && match.hunt) {
      const huntThumbInfo = resolveThumbInfo('hunt', match.hunt.id, cand, match.hunt, options);
      const huntThumb = buildThumbHtml(
        huntThumbInfo.url,
        match.hunt.artist + ' — ' + match.hunt.title,
        {
          pendingCover: !huntThumbInfo.url && Boolean(options.canHydrateCover),
          fallbackMode: huntThumbInfo.isGuessedMbid ? 'hunt' : '',
          fallbackId: huntThumbInfo.isGuessedMbid ? match.hunt.id : ''
        }
      );
      const acquireBtn = match.acquired
        ? ''
        : '<button type="button" class="btn" data-scanner-acquire="' + escHtml(match.hunt.id) + '">✓ Mark Acquired</button>';
      const candAttr = options.candIdx !== null && options.candIdx !== undefined
        ? ' data-cand-idx="' + escHtml(options.candIdx) + '"'
        : '';
      const foundAddBtn = '<button type="button" class="btn btn-primary" data-scanner-found-add="' + escHtml(match.hunt.id) + '"' + candAttr + '>Found &amp; Add</button>';
      return (
        '<div class="scanner-hero-card scanner-hero-card--hunt">' +
          '<div class="scanner-hero-top">' +
            huntThumb +
            '<div class="scanner-hero-body">' +
              '<div class="scanner-hero-head">' +
                '<span class="tag-sky">' + (match.acquired ? 'On Hunt List · Acquired ✓' : 'On Hunt List') + '</span>' +
              '</div>' +
              '<strong>' + escHtml(match.hunt.artist + ' — ' + match.hunt.title) + '</strong>' +
              '<div class="preset-sub">' + escHtml([match.hunt.regCatNo || match.hunt.catalog, match.hunt.price, match.hunt.filing].filter(Boolean).join(' · ')) + viaNote + '</div>' +
            '</div>' +
            topActionsHtml +
          '</div>' +
          '<div class="scanner-match-actions">' +
            acquireBtn +
            foundAddBtn +
            queueBtnHtml +
            '<button type="button" class="btn" data-scanner-jump="hunt" data-target-id="' + escHtml(match.hunt.id) + '">Open ↗</button>' +
          '</div>' +
        '</div>'
      );
    }

    if (options.loadingOnline) {
      return (
        '<div class="scanner-hero-card scanner-hero-card--loading">' +
          '<div class="scanner-hero-top">' +
            buildLoadingThumbHtml() +
            '<div class="scanner-hero-body">' +
              '<div class="scanner-hero-head">' +
                '<span class="scanner-stage-badge scanner-stage-badge--loading"><span class="scanner-spinner-sm" aria-hidden="true"></span>Looking up…</span>' +
              '</div>' +
              '<strong>Checking <code>' + escHtml(norm.code) + '</code></strong>' +
              '<div class="preset-sub">Searching MusicBrainz &amp; iTunes…</div>' +
            '</div>' +
            topActionsHtml +
          '</div>' +
          '<div class="scanner-match-actions">' +
            queueBtnHtml +
            '<button type="button" class="btn" data-scanner-add="' + escHtml(norm.code) + '">Manual Add</button>' +
          '</div>' +
        '</div>'
      );
    }

    if (cand) {
      const idx = options.candIdx || 0;
      const candThumbInfo = resolveThumbInfo('', '', cand, null, options);
      const candThumb = buildThumbHtml(
        candThumbInfo.url,
        (cand.artist || 'Unknown Artist') + ' — ' + (cand.title || norm.code)
      );
      const trCount = Array.isArray(cand.tracks) ? cand.tracks.length : 0;
      const trackBadge = trCount > 0
        ? '<span class="scanner-stage-badge">' + escHtml(trCount + ' tracks') + '</span>'
        : '';
      const queueCandBtn = options.hasBatchQueue
        ? '<button type="button" class="btn" data-scanner-queue-cand="' + idx + '">+ Queue</button>'
        : '';
      return (
        '<div class="scanner-hero-card scanner-hero-card--new">' +
          '<div class="scanner-hero-top">' +
            candThumb +
            '<div class="scanner-hero-body">' +
              '<div class="scanner-hero-head">' +
                '<span class="tag-sky tag-success">New Release</span>' +
                trackBadge +
              '</div>' +
              '<strong>' + escHtml((cand.artist || 'Unknown Artist') + ' — ' + (cand.title || norm.code)) + '</strong>' +
              '<div class="preset-sub">' + escHtml([cand.catNo, cand.editionLabel, cand.barcode || norm.code].filter(Boolean).join(' · ')) + '</div>' +
            '</div>' +
            topActionsHtml +
          '</div>' +
          '<div class="scanner-match-actions">' +
            '<button type="button" class="btn btn-primary" data-scanner-quick-add="' + idx + '">+ Collection</button>' +
            '<button type="button" class="btn" data-scanner-edit-cand="' + idx + '">Edit &amp; Add</button>' +
            '<button type="button" class="btn" data-scanner-add-hunt="' + idx + '">+ Hunt</button>' +
            queueCandBtn +
          '</div>' +
        '</div>'
      );
    }

    const offlineNote = options.offline
      ? 'Offline — enter metadata manually or save code to Hunt.'
      : 'No local or online match for ' + escHtml(norm.code) + '.';
    return (
      '<div class="scanner-hero-card scanner-hero-card--new">' +
        '<div class="scanner-hero-top">' +
          buildThumbHtml('', norm.code) +
          '<div class="scanner-hero-body">' +
            '<div class="scanner-hero-head">' +
              '<span class="scanner-stage-badge planned">' + (options.offline ? 'Offline' : 'Not Found') + '</span>' +
            '</div>' +
            '<strong>Code <code>' + escHtml(norm.code) + '</code></strong>' +
            '<div class="preset-sub">' + offlineNote + '</div>' +
          '</div>' +
          topActionsHtml +
        '</div>' +
        '<div class="scanner-match-actions">' +
          queueBtnHtml +
          '<button type="button" class="btn" data-scanner-add-hunt-code="' + escHtml(norm.code) + '">+ Hunt</button>' +
          '<button type="button" class="btn btn-primary" data-scanner-add="' + escHtml(norm.code) + '">+ Collection</button>' +
        '</div>' +
      '</div>'
    );
  }

  function buildOnlineCandidatesHtml(candMatches, code, hasBatchQueue) {
    return candMatches.map(function (entry, idx) {
      const c = entry.cand;
      const localCheck = entry.localCheck;
      let statusBadge = '';
      let extraBtns = '';

      if (localCheck && localCheck.status === 'owned' && localCheck.owned) {
        statusBadge = '<span class="tag-sky tag-owned">Already Owned (' + escHtml(localCheck.owned.catNo) + ')</span> ';
      } else if (localCheck && localCheck.status === 'hunt' && localCheck.hunt) {
        statusBadge = '<span class="tag-sky">On Hunt List (' + escHtml(localCheck.hunt.regCatNo || localCheck.hunt.id) + ')</span> ';
        if (!localCheck.acquired) {
          extraBtns += '<button type="button" class="btn" data-scanner-acquire="' + escHtml(localCheck.hunt.id) + '">✓ Mark Acquired</button>';
        }
        extraBtns += '<button type="button" class="btn btn-primary" data-scanner-found-add="' + escHtml(localCheck.hunt.id) + '" data-cand-idx="' + idx + '">Found &amp; Add</button>';
        extraBtns += '<button type="button" class="btn" data-scanner-jump="hunt" data-target-id="' + escHtml(localCheck.hunt.id) + '">Open ↗</button>';
      } else {
        extraBtns += '<button type="button" class="btn" data-scanner-quick-add="' + idx + '">+ Collection</button>';
        extraBtns += '<button type="button" class="btn" data-scanner-add-hunt="' + idx + '">+ Hunt</button>';
      }

      const trList = Array.isArray(c.tracks) ? c.tracks : [];
      const preview = trList.length > 0
        ? '<div class="scanner-hud-tracks">' +
            escHtml(trList.length + ' tracks: ' + trList.slice(0, 3).map(function (t) { return t.title; }).join(' / ') + (trList.length > 3 ? ' …' : '')) +
          '</div>'
        : '';
      const queueBtn = hasBatchQueue
        ? '<button type="button" class="btn" data-scanner-queue-cand="' + idx + '">+ Queue</button>'
        : '';

      return (
        '<div class="scanner-match-card scanner-cand-card">' +
          '<div class="scanner-match-info">' +
            '<div>' + statusBadge + '<strong>' + escHtml((c.artist || 'Unknown Artist') + ' — ' + (c.title || code)) + '</strong></div>' +
            '<div class="preset-sub">' + escHtml([c.catNo, c.editionLabel, c.barcode].filter(Boolean).join(' · ') || 'No catalog #') + '</div>' +
            preview +
          '</div>' +
          '<div class="scanner-match-actions">' +
            extraBtns +
            queueBtn +
            '<button type="button" class="btn btn-primary" data-scanner-edit-cand="' + idx + '">Edit &amp; Add</button>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  function buildCoverCandidatesHtml(matches) {
    return matches.map(function (m, idx) {
      const badge = m.scope === 'owned'
        ? '<span class="tag-sky tag-owned">Owned</span>'
        : '<span class="tag-sky">Hunt</span>';
      const thumbHtml = m.coverUrl
        ? '<img class="scanner-cover-cand-thumb" src="' + escHtml(m.coverUrl) + '" alt="" />'
        : '<span class="scanner-cover-cand-thumb" aria-hidden="true">💿</span>';
      const sub = [m.catNo, m.variantLabel, Math.round(m.score * 100) + '% (' + m.matchedCrop + ')'].filter(Boolean).join(' · ');
      return (
        '<button type="button" class="scanner-cover-cand-btn' + (idx === 0 ? ' active' : '') + '" data-cover-cand-idx="' + idx + '">' +
          thumbHtml +
          '<div class="scanner-cover-cand-meta">' +
            '<div>' + badge + ' <strong>' + escHtml((m.artist ? m.artist + ' — ' : '') + (m.title || m.itemId)) + '</strong></div>' +
            '<div class="preset-sub">' + escHtml(sub) + '</div>' +
          '</div>' +
        '</button>'
      );
    }).join('');
  }

  function buildBatchListHtml(entries) {
    return entries.map(function (entry) {
      let badgeHtml = '<span class="scanner-stage-badge">Ready</span>';
      let titleHtml = escHtml(entry.code);
      let subHtml = escHtml(entry.format || entry.codeType || 'SCAN');
      let extraHtml = '';

      if (entry.localStatus === 'owned' && entry.ownedItem) {
        badgeHtml = '<span class="tag-sky tag-owned">Already Owned</span>';
        titleHtml = escHtml(entry.ownedItem.artist + ' — ' + entry.ownedItem.title);
        subHtml = escHtml([entry.ownedItem.catNo, entry.code].filter(Boolean).join(' · '));
        extraHtml =
          '<label class="scanner-batch-dup-label">' +
            '<input type="checkbox" data-batch-dup="' + escHtml(entry.key) + '"' + (entry.includeOwnedDuplicate ? ' checked' : '') + ' /> Include duplicate' +
          '</label>';
      } else if (entry.localStatus === 'hunt' && entry.huntItem) {
        badgeHtml = '<span class="tag-sky">On Hunt List</span>';
        titleHtml = escHtml(entry.huntItem.artist + ' — ' + entry.huntItem.title);
        subHtml = escHtml([entry.huntItem.regCatNo || entry.huntItem.catalog, entry.code].filter(Boolean).join(' · '));
      } else if (entry.lookupStatus === 'loading') {
        badgeHtml = '<span class="scanner-stage-badge scanner-stage-badge--loading"><span class="scanner-spinner-sm" aria-hidden="true"></span>Resolving…</span>';
      } else if (entry.candidates && entry.candidates.length > 0) {
        const cand = entry.candidates[entry.selectedCandidateIndex] || entry.candidates[0];
        const trLen = Array.isArray(cand.tracks) ? cand.tracks.length : 0;
        badgeHtml = '<span class="tag-sky tag-success">' + escHtml(trLen > 0 ? trLen + ' tracks' : 'Resolved') + '</span>';
        titleHtml = escHtml((cand.artist || 'Unknown Artist') + ' — ' + (cand.title || entry.code));
        subHtml = escHtml([cand.catNo, cand.editionLabel, entry.code].filter(Boolean).join(' · '));
      } else {
        badgeHtml = '<span class="scanner-stage-badge planned">Code Only</span>';
      }

      return (
        '<div class="scanner-batch-row" data-batch-key="' + escHtml(entry.key) + '">' +
          '<div class="scanner-batch-info">' +
            '<div class="scanner-pack-title">' + badgeHtml + ' <span>' + titleHtml + '</span></div>' +
            '<div class="preset-sub">' + subHtml + '</div>' +
            extraHtml +
          '</div>' +
          '<button type="button" class="btn" data-batch-remove="' + escHtml(entry.key) + '" aria-label="Remove queued scan">✕</button>' +
        '</div>'
      );
    }).join('');
  }

  function buildManagerPacksHtml(packs, fmt) {
    return packs.map(function (p) {
      const stateBadge = p.installed
        ? '<span class="tag-sky tag-success">Verified · ' + escHtml(fmt(p.cachedBytes)) + '</span>'
        : p.available
          ? '<span class="scanner-stage-badge">' + escHtml(fmt(p.totalBytes)) + '</span>'
          : '<span class="scanner-stage-badge planned">Stage ' + escHtml(p.stage) + ' Planned</span>';

      const dlBytes = p.effectiveBytes !== undefined ? p.effectiveBytes : p.totalBytes;
      const actionBtn = !p.available
        ? '<button type="button" class="btn" disabled>Coming in ' + escHtml(p.stage) + '</button>'
        : p.installed
          ? '<button type="button" class="btn" data-scanner-del="' + escHtml(p.id) + '">Remove</button>'
          : '<button type="button" class="btn btn-primary" data-scanner-dl="' + escHtml(p.id) + '">Download (' + escHtml(fmt(dlBytes)) + ')</button>';

      return (
        '<div class="scanner-pack-item" data-pack-id="' + escHtml(p.id) + '">' +
          '<div class="scanner-pack-info">' +
            '<div class="scanner-pack-title">' +
              '<span>' + escHtml(p.title) + '</span>' +
              stateBadge +
            '</div>' +
            '<div class="scanner-pack-desc">' + escHtml(p.description) + '</div>' +
          '</div>' +
          '<div class="scanner-pack-actions">' + actionBtn + '</div>' +
        '</div>'
      );
    }).join('');
  }

  function renderSpineDebugPanel(dbgCanvas, pre, state, ocrBoxes, cands, cons, dbg, luma) {
    if (dbgCanvas && state.debugImg) {
      dbgCanvas.width = state.debugImg.width;
      dbgCanvas.height = state.debugImg.height;
      const dctx = dbgCanvas.getContext('2d');
      if (dctx && typeof dctx.putImageData === 'function') {
        const id = dctx.createImageData(state.debugImg.width, state.debugImg.height);
        id.data.set(state.debugImg.data);
        dctx.putImageData(id, 0, 0);
        dctx.strokeStyle = '#22c55e';
        dctx.lineWidth = 2;
        ocrBoxes.forEach(function (b) {
          dctx.strokeRect(b.box.x, b.box.y, b.box.w, b.box.h);
        });
        dctx.font = 'bold 10px monospace';
        ocrBoxes.forEach(function (b) {
          const rect = b.box;
          const lw = Math.max(30, b.text.length * 6 + 6);
          const ly = rect.y >= 13 ? rect.y - 12 : rect.y + 1;
          dctx.fillStyle = 'rgba(0,0,0,0.78)';
          dctx.fillRect(rect.x, ly, lw, 12);
          dctx.fillStyle = '#4ade80';
          dctx.fillText(b.text, rect.x + 3, ly + 9);
        });
      }
    }
    if (!pre) return;
    const meta = state.cropMeta || { vw: 0, vh: 0, visW: 0, visH: 0, srcW: 0, srcH: 0, frameW: 0, frameH: 0, angle: 0, zoom: state.currentZoom, zoomMode: 'dig' };
    const lines = [
      'ocr:' + (state.workerOcrReady ? 'ready' : 'off') + ' orient:' + state.spineOrientation + ' rot:' + meta.angle + '° zoom:' + meta.zoom + 'x(' + meta.zoomMode + ') luma:' + luma + ' ms:' + dbg.ms,
      'crop vid:' + meta.vw + 'x' + meta.vh + ' vis:' + meta.visW + 'x' + meta.visH + ' src:' + meta.srcW + 'x' + meta.srcH + ' strip:' + meta.frameW + 'x' + meta.frameH + ' det:' + dbg.detW + 'x' + dbg.detH,
      'detMax:' + dbg.detMaxProb + ' rawBoxes:' + dbg.rawBoxCount + ' recBoxes:' + dbg.recBoxCount,
      'OCR: ' + (ocrBoxes.length
        ? ocrBoxes.map(function (b) {
            const r = b.box;
            return '"' + b.text + '"(' + b.score + ')[' + r.x + ',' + r.y + ',' + r.w + 'x' + r.h + ']';
          }).join(' | ')
        : 'none'),
      'Cands: ' + (cands.length
        ? cands.map(function (c) { return c.code + '[' + c.tier + ' ' + c.score + ' ' + c.stitched + ']'; }).join(', ')
        : 'none'),
      'Consensus: ' + (cons && cons.confirmed
        ? 'Confirmed ' + cons.confirmed.code + ' (' + cons.confirmed.reason + ')'
        : cons && cons.tentative
          ? 'Tentative ' + cons.tentative.code + ' (' + cons.tentative.hits + ')'
          : 'waiting')
    ];
    pre.textContent = lines.join('\n');
  }

  const exported = {
    escHtml: escHtml,
    buildScannerModalHtml: buildScannerModalHtml,
    resolveThumbInfo: resolveThumbInfo,
    buildLoadingThumbInnerHtml: buildLoadingThumbInnerHtml,
    buildThumbHtml: buildThumbHtml,
    buildLoadingThumbHtml: buildLoadingThumbHtml,
    buildMatchCardHtml: buildMatchCardHtml,
    buildOnlineCandidatesHtml: buildOnlineCandidatesHtml,
    buildCoverCandidatesHtml: buildCoverCandidatesHtml,
    buildBatchListHtml: buildBatchListHtml,
    buildManagerPacksHtml: buildManagerPacksHtml,
    renderSpineDebugPanel: renderSpineDebugPanel
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerDom = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
