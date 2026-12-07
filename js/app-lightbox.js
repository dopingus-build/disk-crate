/**
 * @fileoverview Crate Flip Lightbox controller and custom jacket cover saver
 * (`window.DiskCrate.appLightbox`).
 */
(function (root) {
  'use strict';

  function createAppLightboxController(host) {
    function getMods() {
      return host.getModules();
    }

    function getHostState() {
      return host.getState();
    }

    function getModalFocus() {
      const appRender = getMods().appRender;
      return (appRender && appRender.sharedModalFocus) || (appRender && appRender.createModalFocusManager());
    }

    function openLightbox(idx) {
      const hs = getHostState();
      const filtered = hs.getFilteredAlbums();
      if (!Array.isArray(filtered) || filtered.length === 0) return;
      const modal = document.getElementById('lightboxModal');
      if (!modal) return;
      const isAlreadyOpen = modal.classList.contains('open');
      const prevIdx = hs.state.lightboxIndex;
      const nextIdx = Math.max(0, Math.min(idx, filtered.length - 1));
      host.setLightboxIndex(nextIdx);
      hs.syncPageToLightboxItem(filtered, nextIdx);
      modal.classList.add('open');
      const direction = isAlreadyOpen && nextIdx !== prevIdx
        ? (nextIdx > prevIdx ? 'next' : 'prev')
        : 'flip';
      renderLightbox(direction);
      const modalFocus = getModalFocus();
      if (!isAlreadyOpen && modalFocus) {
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
        const modalFocus = getModalFocus();
        if (modalFocus) modalFocus.closeModal(modal);
      }
    }

    function stepLightbox(delta) {
      const hs = getHostState();
      const filtered = hs.getFilteredAlbums();
      if (!Array.isArray(filtered) || filtered.length === 0) return;
      const nextIdx = (hs.state.lightboxIndex + delta + filtered.length) % filtered.length;
      host.setLightboxIndex(nextIdx);
      hs.syncPageToLightboxItem(filtered, nextIdx);
      renderLightbox(delta >= 0 ? 'next' : 'prev');
    }

    function renderLightbox(direction) {
      const mods = getMods();
      const hs = getHostState();
      const appRender = mods.appRender;
      const mediaCtrl = mods.mediaCtrl;
      const coverResolver = mods.coverResolver;
      if (!appRender || typeof appRender.renderLightbox !== 'function') return;
      appRender.renderLightbox({
        direction: direction,
        filtered: hs.getFilteredAlbums(),
        state: hs.state,
        colMode: hs.isCollectionMode(),
        closeLightbox: closeLightbox,
        enqueueCoverLookup: mediaCtrl.enqueueCoverLookup,
        syncTrackUiForLightboxItem: mediaCtrl.syncTrackUiForLightboxItem,
        getHuntCrossRef: host.getHuntCrossRef,
        buildCoverInnerHTML: host.buildCoverInnerHTML,
        attachImageErrorHandlers: mediaCtrl.attachImageErrorHandlers,
        triggerCarouselAnimation: mediaCtrl.triggerCarouselAnimation,
        coverResolver: coverResolver,
        getActiveVariant: mediaCtrl.getActiveVariant,
        buildJewelCaseDataURI: coverResolver.buildJewelCaseDataURI,
        escapeHTML: coverResolver.escapeHTML,
        escapeAttr: coverResolver.escapeAttr,
        renderLightboxTracksPanel: host.renderLightboxTracksPanel
      });
    }

    function saveCustomCover() {
      const hs = getHostState();
      const filtered = hs.getFilteredAlbums();
      const item = Array.isArray(filtered) ? filtered[hs.state.lightboxIndex] : null;
      const urlInput = document.getElementById('customCoverInput');
      const labelInput = document.getElementById('customCoverLabel');
      const url = urlInput ? urlInput.value.trim() : '';
      const label = (labelInput && labelInput.value) || 'Custom Jacket';
      if (!item || !url) return;

      const cache = hs.getActiveCoverCache();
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
      getMods().mediaCtrl.refreshCardDOM(item.id);
      if (hs.isCollectionMode()) {
        host.persistOwnedCoverChange(item.id);
      } else {
        host.saveCoverCache();
        host.scheduleCloudPush();
      }
      if (urlInput) urlInput.value = '';
      host.showToast('Added cover variant: ' + label);
    }

    function bindEvents() {
      const closeBtn = document.getElementById('closeLightboxBtn');
      if (closeBtn) closeBtn.addEventListener('click', closeLightbox);

      const modal = document.getElementById('lightboxModal');
      if (modal) {
        modal.addEventListener('click', function (e) {
          if (e && e.target === modal) closeLightbox();
        });
      }

      const prevBtn = document.getElementById('lbPrevBtn');
      if (prevBtn) prevBtn.addEventListener('click', function () { stepLightbox(-1); });

      const nextBtn = document.getElementById('lbNextBtn');
      if (nextBtn) nextBtn.addEventListener('click', function () { stepLightbox(1); });

      const catBtn = document.getElementById('lbCatalogBtn');
      if (catBtn) {
        catBtn.addEventListener('click', function () {
          const hs = getHostState();
          const filtered = hs.getFilteredAlbums();
          const item = filtered[hs.state.lightboxIndex];
          if (item) host.copyText(item.regCatNo || item.catalog);
        });
      }

      const acqBtn = document.getElementById('lbAcquireBtn');
      if (acqBtn) {
        acqBtn.addEventListener('click', function () {
          const hs = getHostState();
          const filtered = hs.getFilteredAlbums();
          const item = filtered[hs.state.lightboxIndex];
          if (item) host.toggleAcquired(item.id);
        });
      }

      const refreshBtn = document.getElementById('lbRefreshCoverBtn');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', function () {
          const hs = getHostState();
          const filtered = hs.getFilteredAlbums();
          const item = filtered[hs.state.lightboxIndex];
          if (item) getMods().mediaCtrl.handlePerEntryRefresh(item.id, true);
        });
      }

      const toggleCustomBtn = document.getElementById('lbToggleCustomBtn');
      if (toggleCustomBtn) {
        toggleCustomBtn.addEventListener('click', function () {
          const drawer = document.getElementById('customCoverDrawer');
          if (drawer) drawer.classList.toggle('open');
        });
      }

      const saveCustomBtn = document.getElementById('saveCustomCoverBtn');
      if (saveCustomBtn) {
        saveCustomBtn.addEventListener('click', saveCustomCover);
      }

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
    }

    return {
      openLightbox: openLightbox,
      closeLightbox: closeLightbox,
      stepLightbox: stepLightbox,
      renderLightbox: renderLightbox,
      saveCustomCover: saveCustomCover,
      bindEvents: bindEvents
    };
  }

  const exported = {
    createAppLightboxController: createAppLightboxController
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appLightbox = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
