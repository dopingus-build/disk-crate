/**
 * @fileoverview Owned Collection UI controller: Release Add/Edit modal, MusicBrainz/
 * iTunes lookup, Hunt-to-Collection graduation, JSON backup/restore modal, and Owned
 * Google Sheet import/push controls (`window.DiskCrate.appCollectionModals`).
 */
(function (root) {
  'use strict';

  function createCollectionModalsController(host) {
    let rfDraftCustomCovers = null;
    let rfDraftSelectedVariant = null;
    let rfDraftCapturedCoverUrl = '';
    let rfCoverRemoved = false;
    let rfDraftTrackSource = 'manual';
    let rfDraftTracksOrigText = '';
    let rfLookupCandidates = [];
    let replaceArmed = false;
    let replaceArmTimer = null;

    function resetReplaceArm() {
      if (typeof clearTimeout === 'function') clearTimeout(replaceArmTimer);
      replaceArmTimer = null;
      replaceArmed = false;
      const replaceBtn = document.getElementById('importCollectionReplaceBtn');
      if (replaceBtn) {
        replaceBtn.textContent = 'Replace All';
        if (replaceBtn.classList) replaceBtn.classList.remove('btn-confirm-armed');
      }
    }

    function getMods() {
      return host.getModules();
    }

    function updateRfCoverPreview(url) {
      const imgEl = document.getElementById('rfCoverPreviewImg');
      const statusEl = document.getElementById('rfCoverStatusText');
      const clearBtn = document.getElementById('rfClearCoverBtn');
      const hasUrl = Boolean(url);
      if (imgEl) {
        imgEl.src = hasUrl ? url : '';
        imgEl.classList.toggle('hidden', !hasUrl);
      }
      if (statusEl) {
        statusEl.textContent = hasUrl
          ? (String(url).startsWith('data:image/') ? 'Local cropped cover photo attached' : 'Cover jacket attached')
          : 'Optional local cover photo (for indie/doujin CDs without online art)';
      }
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !(hasUrl && String(url).startsWith('data:image/')));
      }
    }

    function readSquareJpegDataUrl(file) {
      return new Promise(function (resolve) {
        if (!file || typeof FileReader !== 'function') {
          resolve('');
          return;
        }
        const reader = new FileReader();
        reader.onload = function () {
          const rawUrl = typeof reader.result === 'string' ? reader.result : '';
          if (!rawUrl) {
            resolve('');
            return;
          }
          const canvas = document.createElement('canvas');
          const ImgCtor = typeof Image === 'function' ? Image : null;
          if (!ImgCtor || typeof canvas.getContext !== 'function' || typeof canvas.toDataURL !== 'function') {
            resolve(rawUrl);
            return;
          }
          const img = new ImgCtor();
          img.onload = function () {
            const w = img.naturalWidth || img.width || 0;
            const h = img.naturalHeight || img.height || 0;
            const side = Math.min(w, h);
            if (!(side > 0)) {
              resolve(rawUrl);
              return;
            }
            const sx = Math.round((w - side) / 2);
            const sy = Math.round((h - side) / 2);
            canvas.width = 300;
            canvas.height = 300;
            const ctx = canvas.getContext('2d');
            if (ctx && typeof ctx.drawImage === 'function') {
              ctx.drawImage(img, sx, sy, side, side, 0, 0, 300, 300);
              resolve(canvas.toDataURL('image/jpeg', 0.75));
              return;
            }
            resolve(rawUrl);
          };
          img.onerror = function () { resolve(''); };
          img.src = rawUrl;
        };
        reader.onerror = function () { resolve(''); };
        reader.readAsDataURL(file);
      });
    }

    function updateRfTracksPreview() {
      const previewEl = document.getElementById('rfTracksPreview');
      const inputEl = document.getElementById('rfTracksInput');
      if (!previewEl || !inputEl) return;
      const trackResolver = getMods().trackResolver;
      const parsed = trackResolver && typeof trackResolver.parseTracklistText === 'function'
        ? trackResolver.parseTracklistText(inputEl.value)
        : [];
      const discCount = new Set(parsed.map(function (t) { return t.disc || 1; })).size;
      previewEl.textContent = parsed.length + (parsed.length === 1 ? ' track' : ' tracks') +
        (discCount > 1 ? ' · ' + discCount + ' discs' : '');
    }

    function closeReleaseFormModal() {
      const releaseFormModal = document.getElementById('releaseFormModal');
      if (!releaseFormModal) return;
      releaseFormModal.classList.remove('open');
      if (typeof host.closeModalFocus === 'function') {
        host.closeModalFocus(releaseFormModal);
      }
    }

    function closeCollectionBackupModal() {
      resetReplaceArm();
      const collectionBackupModal = document.getElementById('collectionBackupModal');
      if (!collectionBackupModal) return;
      collectionBackupModal.classList.remove('open');
      if (typeof host.closeModalFocus === 'function') {
        host.closeModalFocus(collectionBackupModal);
      }
    }

    function openReleaseFormModal(prefill, headingText) {
      const releaseFormModal = document.getElementById('releaseFormModal');
      if (!releaseFormModal) return;
      const trackResolver = getMods().trackResolver;
      const data = prefill || {};
      const colCat = host.getCollectionCategory();
      document.getElementById('releaseFormHeading').textContent = headingText || 'Add Owned Release';
      document.getElementById('rfId').value = data.id || '';
      document.getElementById('rfArtist').value = data.artist || '';
      document.getElementById('rfArtistJa').value = data.artistJa || '';
      document.getElementById('rfTitle').value = data.title || '';
      document.getElementById('rfTitleJa').value = data.titleJa || '';
      document.getElementById('rfCategory').value = data.category || (host.isCollectionMode() && colCat !== 'All' ? colCat : 'Soundtrack');
      document.getElementById('rfCatNo').value = data.catNo || '';
      document.getElementById('rfEditionLabel').value = data.editionLabel || '';
      document.getElementById('rfBarcode').value = data.barcode || '';
      document.getElementById('rfMbid').value = data.mbid || '';
      document.getElementById('rfPurchasePrice').value = data.purchasePrice || '';
      document.getElementById('rfPurchaseShop').value = data.purchaseShop || '';
      document.getElementById('rfPurchaseDate').value = data.purchaseDate || '';
      document.getElementById('rfNotes').value = data.notes || '';

      const tracksStr = Array.isArray(data.tracks) && data.tracks.length > 0 && trackResolver
        ? trackResolver.formatTracklistForEdit(data.tracks)
        : '';
      document.getElementById('rfTracksInput').value = tracksStr;
      rfDraftTracksOrigText = tracksStr;
      rfDraftTrackSource = data.trackSource || 'manual';
      rfDraftCustomCovers = data.customCovers || null;
      rfDraftSelectedVariant = data.selectedVariant || null;
      rfCoverRemoved = false;
      const customVars = rfDraftCustomCovers && Array.isArray(rfDraftCustomCovers.variants) ? rfDraftCustomCovers.variants : [];
      const localVar = customVars.find(function (v) { return v && String(v.url || '').startsWith('data:image/'); });
      rfDraftCapturedCoverUrl = data.capturedCoverDataUrl
        ? String(data.capturedCoverDataUrl)
        : localVar
          ? String(localVar.url)
          : '';
      const coverInputEl = document.getElementById('rfCoverFileInput');
      if (coverInputEl) coverInputEl.value = '';
      updateRfCoverPreview(
        rfDraftCapturedCoverUrl ||
        (rfDraftSelectedVariant && rfDraftSelectedVariant.url) ||
        host.getSelectedCacheVariantUrl(rfDraftCustomCovers)
      );
      rfLookupCandidates = [];
      updateRfTracksPreview();

      const lookupInput = document.getElementById('releaseLookupInput');
      if (lookupInput) lookupInput.value = '';
      const lookupRes = document.getElementById('releaseLookupResults');
      if (lookupRes) {
        lookupRes.innerHTML = '';
        lookupRes.classList.add('hidden');
      }
      releaseFormModal.classList.add('open');
      if (typeof host.openModalFocus === 'function') {
        host.openModalFocus(releaseFormModal, {
          initialFocusEl: document.getElementById('releaseLookupInput') || document.getElementById('rfArtist'),
          onEscape: closeReleaseFormModal
        });
      }
    }

    function openReleaseFormForEdit(releaseId) {
      const owned = host.findOwnedById(releaseId);
      if (!owned) return;
      const collectionMod = getMods().collectionMod;
      const disp = collectionMod ? collectionMod.ownedToDisplayItem(owned) : null;
      const eff = disp ? host.getEffectiveTracksInfo(disp) : null;
      const mergedData = Object.assign({}, owned, {
        tracks: eff && eff.tracks && eff.tracks.length > 0 ? eff.tracks : (owned.tracks || []),
        trackSource: (eff && eff.trackSource) || owned.trackSource || 'manual'
      });
      openReleaseFormModal(mergedData, 'Edit Owned Release');
    }

    function openCollectionBackupModal() {
      const collectionBackupModal = document.getElementById('collectionBackupModal');
      const collectionMod = getMods().collectionMod;
      if (!collectionBackupModal || !collectionMod) return;
      const syncCtrl = host.syncController;
      const ownedSheetUrl = syncCtrl.getOwnedSheetUrl();
      const snapshot = collectionMod.exportCollectionJson(
        host.getOwnedReleases(),
        ownedSheetUrl ? { ownedSheetUrl: ownedSheetUrl } : undefined
      );
      const collectionBackupTextarea = document.getElementById('collectionBackupTextarea');
      if (collectionBackupTextarea) {
        collectionBackupTextarea.value = JSON.stringify(snapshot, null, 2);
      }
      const sheetInput = document.getElementById('ownedSheetUrlInput');
      if (sheetInput && !sheetInput.value && ownedSheetUrl) {
        sheetInput.value = ownedSheetUrl;
      }
      syncCtrl.renderOwnedSheetAutoSyncHint();
      host.renderSheetSyncBotBanner();
      if (!host.getSheetSyncBotInfo().sheetSyncBotEmail) {
        host.loadSheetSyncBotInfo();
      }
      const agentColBtn = document.getElementById('copyCollectionAgentLinkBtn');
      if (agentColBtn) {
        agentColBtn.classList.toggle('hidden', !(syncCtrl.getSyncSession() && syncCtrl.getSyncShareUrl()));
      }
      resetReplaceArm();
      const rawActive = typeof document !== 'undefined' ? document.activeElement : null;
      const toolsMenu = document.getElementById('headerToolsMenu');
      const toolsBtn = document.getElementById('headerToolsBtn');
      const triggerEl = (toolsMenu && toolsBtn && rawActive && typeof toolsMenu.contains === 'function' && toolsMenu.contains(rawActive))
        ? toolsBtn
        : rawActive;
      collectionBackupModal.classList.add('open');
      if (typeof host.openModalFocus === 'function') {
        host.openModalFocus(collectionBackupModal, {
          initialFocusEl: collectionBackupTextarea,
          triggerEl: triggerEl,
          onEscape: closeCollectionBackupModal
        });
      }
    }

    function bindEvents() {
      const releaseFormModal = document.getElementById('releaseFormModal');
      const collectionBackupModal = document.getElementById('collectionBackupModal');
      const collectionBackupTextarea = document.getElementById('collectionBackupTextarea');
      const syncCtrl = host.syncController;

      const addReleaseBtn = document.getElementById('addReleaseBtn');
      if (addReleaseBtn) {
        addReleaseBtn.addEventListener('click', function () {
          openReleaseFormModal(null, 'Add Owned Release');
        });
      }

      const lbEditReleaseBtn = document.getElementById('lbEditReleaseBtn');
      if (lbEditReleaseBtn) {
        lbEditReleaseBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (item) openReleaseFormForEdit(item.id);
        });
      }

      const lbDeleteReleaseBtn = document.getElementById('lbDeleteReleaseBtn');
      if (lbDeleteReleaseBtn) {
        lbDeleteReleaseBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          if (item) host.softDeleteOwnedRelease(item.id);
        });
      }

      const lbGraduateBtn = document.getElementById('lbGraduateBtn');
      if (lbGraduateBtn) {
        lbGraduateBtn.addEventListener('click', function () {
          const item = host.getActiveLightboxItem();
          const collectionMod = getMods().collectionMod;
          if (!item || !collectionMod) return;
          const activeInfo = host.getActiveVariant(item);
          const effTracks = host.getEffectiveTracksInfo(item);
          const draft = collectionMod.graduateHuntItemToOwned(item, {
            activeVariant: activeInfo ? activeInfo.variant : null,
            selectedVariantIndex: activeInfo ? activeInfo.index : 0,
            effectiveTracksInfo: effTracks,
            customCoverEntry: host.getState().coverCache[item.id] || null,
            existingIds: host.getOwnedAllReleases()
          });
          draft.id = '';
          openReleaseFormModal(draft, 'Add Hunt Release to Collection');
        });
      }

      const batchGraduateBtn = document.getElementById('batchGraduateBtn');
      if (batchGraduateBtn) {
        batchGraduateBtn.addEventListener('click', async function () {
          const mods = getMods();
          const collectionMod = mods.collectionMod;
          const db = mods.db;
          const trackResolver = mods.trackResolver;
          if (!collectionMod || !db || typeof db.putOwnedReleasesBatch !== 'function') return;
          const state = host.getState();
          const ownedIndex = host.getOwnedIndex();
          const usedIds = new Set(host.getOwnedAllReleases().map(function (r) { return r && r.id; }).filter(Boolean));
          const toCreate = [];
          const nowMs = Date.now();
          host.getAlbums().forEach(function (item) {
            if (!item || item.digitalOnly || !state.acquiredMap[item.id]) return;
            const xref = ownedIndex
              ? collectionMod.crossReferenceHuntItem(item, ownedIndex, null, trackResolver)
              : { status: 'none' };
            if (xref.status === 'exact') return;
            const activeInfo = host.getActiveVariant(item);
            const effTracks = host.getEffectiveTracksInfo(item);
            const rec = collectionMod.graduateHuntItemToOwned(item, {
              activeVariant: activeInfo ? activeInfo.variant : null,
              selectedVariantIndex: activeInfo ? activeInfo.index : 0,
              effectiveTracksInfo: effTracks,
              customCoverEntry: state.coverCache[item.id] || null,
              existingIds: usedIds,
              nowMs: nowMs
            });
            usedIds.add(rec.id);
            toCreate.push(rec);
          });
          if (toCreate.length === 0) {
            host.showToast('All checked physical Hunt items are already owned');
            return;
          }
          const saved = await db.putOwnedReleasesBatch(toCreate);
          for (let i = 0; i < (saved || toCreate).length; i++) {
            await host.upsertLocalOwnedState((saved || toCreate)[i]);
          }
          host.renderAll();
          syncCtrl.scheduleCollectionSync();
          host.showToast('Added ' + toCreate.length + (toCreate.length === 1 ? ' release' : ' releases') + ' to Owned Collection');
        });
      }

      const closeReleaseFormBtn = document.getElementById('closeReleaseFormBtn');
      const cancelReleaseFormBtn = document.getElementById('cancelReleaseFormBtn');
      if (closeReleaseFormBtn) {
        closeReleaseFormBtn.addEventListener('click', closeReleaseFormModal);
      }
      if (cancelReleaseFormBtn) {
        cancelReleaseFormBtn.addEventListener('click', closeReleaseFormModal);
      }
      if (releaseFormModal) {
        releaseFormModal.addEventListener('click', function (e) {
          if (e && e.target === releaseFormModal) closeReleaseFormModal();
        });
      }

      const rfTracksInput = document.getElementById('rfTracksInput');
      if (rfTracksInput) {
        rfTracksInput.addEventListener('input', updateRfTracksPreview);
      }

      const rfCaptureCoverBtn = document.getElementById('rfCaptureCoverBtn');
      const rfCoverFileInput = document.getElementById('rfCoverFileInput');
      const rfClearCoverBtn = document.getElementById('rfClearCoverBtn');
      if (rfCaptureCoverBtn && rfCoverFileInput) {
        rfCaptureCoverBtn.addEventListener('click', function () {
          rfCoverFileInput.click();
        });
      }
      if (rfCoverFileInput) {
        rfCoverFileInput.addEventListener('change', async function () {
          const file = rfCoverFileInput.files && rfCoverFileInput.files[0];
          if (!file) return;
          const dataUrl = await readSquareJpegDataUrl(file);
          if (!dataUrl) {
            host.showToast('Unable to read image file');
            return;
          }
          rfDraftCapturedCoverUrl = dataUrl;
          rfCoverRemoved = false;
          updateRfCoverPreview(dataUrl);
        });
      }
      if (rfClearCoverBtn) {
        rfClearCoverBtn.addEventListener('click', function () {
          rfDraftCapturedCoverUrl = '';
          rfCoverRemoved = true;
          if (rfCoverFileInput) rfCoverFileInput.value = '';
          updateRfCoverPreview('');
        });
      }

      async function runReleaseLookup() {
        const inputEl = document.getElementById('releaseLookupInput');
        const resultsEl = document.getElementById('releaseLookupResults');
        const mods = getMods();
        const trackResolver = mods.trackResolver;
        const escapeHTML = mods.coverResolver.escapeHTML;
        if (!inputEl || !resultsEl || !trackResolver || typeof trackResolver.lookupReleaseCandidates !== 'function') return;
        const q = inputEl.value.trim();
        if (!q) return;
        resultsEl.classList.remove('hidden');
        resultsEl.innerHTML = '<div class="preset-sub">Searching MusicBrainz &amp; iTunes...</div>';
        try {
          const candidates = await trackResolver.lookupReleaseCandidates(q);
          rfLookupCandidates = Array.isArray(candidates) ? candidates : [];
          if (rfLookupCandidates.length === 0) {
            resultsEl.innerHTML = '<div class="preset-sub">No matching releases found — enter details manually below.</div>';
            return;
          }
          resultsEl.innerHTML = rfLookupCandidates.map(function (c, idx) {
            const trackCnt = Array.isArray(c.tracks) ? c.tracks.length : 0;
            return (
              '<button type="button" class="lookup-cand-btn" data-lookup-idx="' + idx + '">' +
                '<div class="lookup-cand-main">' +
                  '<div class="lookup-cand-title">' + escapeHTML(c.artist + ' — ' + c.title) + '</div>' +
                  '<div class="preset-sub">' + escapeHTML([c.catNo, c.editionLabel, c.barcode].filter(Boolean).join(' · ') || 'No catalog #') + '</div>' +
                '</div>' +
                '<span class="tag-sky">' + trackCnt + ' tracks</span>' +
              '</button>'
            );
          }).join('');
        } catch (err) {
          resultsEl.innerHTML = '<div class="preset-sub">Lookup unavailable offline.</div>';
        }
      }

      const releaseLookupBtn = document.getElementById('releaseLookupBtn');
      const releaseLookupInput = document.getElementById('releaseLookupInput');
      if (releaseLookupBtn) {
        releaseLookupBtn.addEventListener('click', runReleaseLookup);
      }
      if (releaseLookupInput) {
        releaseLookupInput.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            runReleaseLookup();
          }
        });
      }

      const releaseLookupResults = document.getElementById('releaseLookupResults');
      if (releaseLookupResults) {
        releaseLookupResults.addEventListener('click', function (e) {
          const btn = e.target.closest('[data-lookup-idx]');
          if (!btn) return;
          const idx = parseInt(btn.getAttribute('data-lookup-idx'), 10);
          const c = rfLookupCandidates[idx];
          if (!c) return;
          const trackResolver = getMods().trackResolver;
          document.getElementById('rfArtist').value = c.artist || '';
          document.getElementById('rfArtistJa').value = c.artistJa || '';
          document.getElementById('rfTitle').value = c.title || '';
          document.getElementById('rfTitleJa').value = c.titleJa || '';
          if (c.catNo) document.getElementById('rfCatNo').value = c.catNo;
          if (c.editionLabel) document.getElementById('rfEditionLabel').value = c.editionLabel;
          if (c.barcode) document.getElementById('rfBarcode').value = c.barcode;
          if (c.mbid) document.getElementById('rfMbid').value = c.mbid;
          if (Array.isArray(c.tracks) && c.tracks.length > 0 && trackResolver) {
            const text = trackResolver.formatTracklistForEdit(c.tracks);
            document.getElementById('rfTracksInput').value = text;
            rfDraftTracksOrigText = text;
            rfDraftTrackSource = c.trackSource || 'musicbrainz';
            updateRfTracksPreview();
          }
          releaseLookupResults.classList.add('hidden');
          host.showToast('Applied lookup candidate');
        });
      }

      const saveReleaseFormBtn = document.getElementById('saveReleaseFormBtn');
      if (saveReleaseFormBtn) {
        saveReleaseFormBtn.addEventListener('click', async function () {
          const mods = getMods();
          const collectionMod = mods.collectionMod;
          const db = mods.db;
          const trackResolver = mods.trackResolver;
          if (!collectionMod || !db || typeof db.putOwnedRelease !== 'function') return;
          const idVal = document.getElementById('rfId').value.trim();
          const artist = document.getElementById('rfArtist').value.trim();
          const artistJa = document.getElementById('rfArtistJa').value.trim();
          const title = document.getElementById('rfTitle').value.trim();
          const titleJa = document.getElementById('rfTitleJa').value.trim();
          const category = document.getElementById('rfCategory').value.trim() || 'Uncategorized';
          const rawCatNo = document.getElementById('rfCatNo').value.trim();
          const editionLabel = document.getElementById('rfEditionLabel').value.trim();
          const rawBarcode = document.getElementById('rfBarcode').value.trim();
          const mbid = document.getElementById('rfMbid').value.trim();
          const purchasePrice = document.getElementById('rfPurchasePrice').value.trim();
          const purchaseShop = document.getElementById('rfPurchaseShop').value.trim();
          const purchaseDate = document.getElementById('rfPurchaseDate').value.trim();
          const notes = document.getElementById('rfNotes').value.trim();
          const tracksText = document.getElementById('rfTracksInput').value;

          if (!artist || !title || !rawCatNo) {
            host.showToast('Artist, Title, and Catalog Number are required');
            return;
          }
          const cleanBarcode = rawBarcode.replace(/[\s-]+/g, '').trim();
          if (cleanBarcode && !/^\d{8,14}$/.test(cleanBarcode)) {
            host.showToast('Barcode must contain 8 to 14 digits');
            return;
          }
          if (mbid && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mbid)) {
            host.showToast('MusicBrainz ID must be a valid UUID');
            return;
          }

          const existingOwned = idVal ? host.findOwnedById(idVal) : null;
          let nextCustomCovers = (existingOwned && existingOwned.customCovers) || rfDraftCustomCovers || undefined;
          let nextSelectedVariant = (existingOwned && existingOwned.selectedVariant) || rfDraftSelectedVariant || undefined;
          if (rfCoverRemoved && nextCustomCovers && Array.isArray(nextCustomCovers.variants)) {
            const kept = nextCustomCovers.variants.filter(function (v) { return v && !String(v.url || '').startsWith('data:image/'); });
            nextCustomCovers = kept.length > 0 ? { variants: kept, selectedIndex: 0 } : undefined;
            if (nextSelectedVariant && String(nextSelectedVariant.url || '').startsWith('data:image/')) {
              nextSelectedVariant = kept[0] ? { url: kept[0].url, selectedIndex: 0, label: kept[0].label || 'Custom Jacket' } : undefined;
            }
          }
          if (rfDraftCapturedCoverUrl) {
            const prevVars = nextCustomCovers && Array.isArray(nextCustomCovers.variants)
              ? nextCustomCovers.variants.filter(function (v) { return v && v.url !== rfDraftCapturedCoverUrl && !String(v.url || '').startsWith('data:image/'); })
              : [];
            const photoVar = { label: 'Local Cover', url: rfDraftCapturedCoverUrl, source: 'custom', isRegular: false };
            nextCustomCovers = { variants: [photoVar].concat(prevVars), selectedIndex: 0 };
            nextSelectedVariant = { url: rfDraftCapturedCoverUrl, selectedIndex: 0, label: 'Local Cover' };
          }

          const parsedTracks = trackResolver && tracksText.trim()
            ? trackResolver.parseTracklistText(tracksText)
            : [];
          const tracksEdited = tracksText !== rfDraftTracksOrigText;
          const trackSource = parsedTracks.length > 0
            ? (tracksEdited ? 'manual' : (rfDraftTrackSource || 'manual'))
            : undefined;

          const nowMs = Date.now();
          const record = collectionMod.createOwnedRelease(
            {
              id: idVal || collectionMod.generateReleaseId(rawCatNo, host.getOwnedAllReleases()),
              artist: artist,
              artistJa: artistJa,
              title: title,
              titleJa: titleJa,
              category: category,
              catNo: rawCatNo,
              editionLabel: editionLabel,
              barcode: cleanBarcode,
              mbid: mbid,
              tracks: parsedTracks.length > 0 ? parsedTracks : undefined,
              trackSource: trackSource,
              customCovers: nextCustomCovers,
              selectedVariant: nextSelectedVariant,
              purchasePrice: purchasePrice,
              purchaseShop: purchaseShop,
              purchaseDate: purchaseDate,
              notes: notes,
              createdAt: existingOwned && Number.isInteger(existingOwned.createdAt) ? existingOwned.createdAt : nowMs,
              clientUpdatedAt: nowMs,
              syncSeq: existingOwned && existingOwned.syncSeq !== undefined ? existingOwned.syncSeq : null,
              deletedAt: null,
              dirty: 1
            },
            nowMs
          );

          const stored = await db.putOwnedRelease(record);
          if (parsedTracks.length > 0 && tracksEdited && trackResolver && typeof db.putManualTracks === 'function') {
            const rKey = trackResolver.deriveTrackReleaseKey(collectionMod.ownedToDisplayItem(record));
            if (rKey) {
              const manualRec = {
                releaseKey: rKey,
                trackSource: 'manual',
                sourceDetail: 'Custom',
                updatedAt: nowMs,
                tracks: parsedTracks
              };
              host.setManualTracksEntry(rKey, manualRec);
              await db.putManualTracks(manualRec);
            }
          }

          await host.upsertLocalOwnedState(stored || record);
          closeReleaseFormModal();
          host.renderCategoryPills();
          host.renderAll();
          const modal = document.getElementById('lightboxModal');
          if (host.isCollectionMode() && modal && modal.classList.contains('open')) {
            host.renderLightbox();
          }
          syncCtrl.scheduleCollectionSync();
          host.showToast(existingOwned ? 'Updated release: ' + record.catNo : 'Added to Collection: ' + record.catNo);
        });
      }

      const collectionBackupBtn = document.getElementById('collectionBackupBtn');
      if (collectionBackupBtn) {
        collectionBackupBtn.addEventListener('click', openCollectionBackupModal);
      }

      const closeCollectionBackupBtn = document.getElementById('closeCollectionBackupBtn');
      if (closeCollectionBackupBtn) {
        closeCollectionBackupBtn.addEventListener('click', closeCollectionBackupModal);
      }
      if (collectionBackupModal) {
        collectionBackupModal.addEventListener('click', function (e) {
          if (e && e.target === collectionBackupModal) closeCollectionBackupModal();
        });
      }
      if (collectionBackupTextarea) {
        collectionBackupTextarea.addEventListener('input', resetReplaceArm);
      }

      const copyCollectionBackupBtn = document.getElementById('copyCollectionBackupBtn');
      if (copyCollectionBackupBtn) {
        copyCollectionBackupBtn.addEventListener('click', function () {
          if (collectionBackupTextarea) host.copyText(collectionBackupTextarea.value, 'Copied Collection JSON');
        });
      }

      function triggerTextDownload(filename, mimeType, textContent, successMsg, fallbackMsg) {
        try {
          if (typeof Blob === 'function' && window.URL && typeof window.URL.createObjectURL === 'function') {
            const blob = new Blob([textContent], { type: mimeType });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            if (typeof window.URL.revokeObjectURL === 'function') window.URL.revokeObjectURL(url);
            host.showToast(successMsg);
            return;
          }
        } catch (err) {}
        host.copyText(textContent, fallbackMsg);
      }

      const downloadCollectionJsonBtn = document.getElementById('downloadCollectionJsonBtn');
      if (downloadCollectionJsonBtn) {
        downloadCollectionJsonBtn.addEventListener('click', function () {
          if (!collectionBackupTextarea) return;
          triggerTextDownload(
            'owned-collection.json',
            'application/json',
            collectionBackupTextarea.value,
            'Downloaded owned-collection.json',
            'Copied Collection JSON'
          );
        });
      }

      const downloadCollectionCsvBtn = document.getElementById('downloadCollectionCsvBtn');
      if (downloadCollectionCsvBtn) {
        downloadCollectionCsvBtn.addEventListener('click', function () {
          const sheetAdapter = getMods().sheetAdapter;
          if (!sheetAdapter || typeof sheetAdapter.exportOwnedReleasesCsv !== 'function') {
            host.showToast('CSV export unavailable');
            return;
          }
          const csvText = sheetAdapter.exportOwnedReleasesCsv(host.getOwnedReleases());
          triggerTextDownload(
            'owned-collection.csv',
            'text/csv;charset=utf-8',
            csvText,
            'Downloaded owned-collection.csv',
            'Copied Collection CSV'
          );
        });
      }

      const uploadCollectionJsonBtn = document.getElementById('uploadCollectionJsonBtn');
      const collectionJsonFileInput = document.getElementById('collectionJsonFileInput');
      if (uploadCollectionJsonBtn && collectionJsonFileInput) {
        uploadCollectionJsonBtn.addEventListener('click', function () {
          collectionJsonFileInput.click();
        });
        collectionJsonFileInput.addEventListener('change', async function (e) {
          const files = (e && e.target && e.target.files) || collectionJsonFileInput.files;
          const file = files && files[0];
          if (!file || !collectionBackupTextarea) return;
          try {
            const text = typeof file.text === 'function'
              ? await file.text()
              : await new Promise(function (resolve, reject) {
                  const reader = new FileReader();
                  reader.onload = function () { resolve(String(reader.result || '')); };
                  reader.onerror = function () { reject(new Error('Failed to read JSON file')); };
                  reader.readAsText(file);
                });
            collectionBackupTextarea.value = text;
            resetReplaceArm();
            host.showToast('Loaded ' + (file.name || 'file') + ' — click Merge JSON or Replace All');
          } catch (err) {
            host.showToast('Failed to read JSON file');
          } finally {
            collectionJsonFileInput.value = '';
          }
        });
      }

      async function handleCollectionJsonImport(mode) {
        const mods = getMods();
        const collectionMod = mods.collectionMod;
        const db = mods.db;
        if (!collectionMod || !db || !collectionBackupTextarea || typeof db.putOwnedReleasesBatch !== 'function') return;
        let parsed;
        try {
          parsed = JSON.parse(collectionBackupTextarea.value);
        } catch (err) {
          resetReplaceArm();
          host.showToast('Invalid JSON format');
          return;
        }
        const plan = collectionMod.planCollectionJsonImport(parsed, host.getOwnedAllReleases(), mode);
        if (!plan.ok) {
          resetReplaceArm();
          host.showToast('Validation failed: ' + (plan.errors[0] || 'Invalid schema'));
          return;
        }
        if (mode === 'replace' && !replaceArmed) {
          replaceArmed = true;
          const replaceBtn = document.getElementById('importCollectionReplaceBtn');
          if (replaceBtn) {
            replaceBtn.textContent =
              'Confirm Replace (' + plan.addedCount + ' new / ' + plan.deletedCount + ' removed)?';
            if (replaceBtn.classList) replaceBtn.classList.add('btn-confirm-armed');
          }
          if (typeof clearTimeout === 'function') clearTimeout(replaceArmTimer);
          if (typeof setTimeout === 'function') {
            replaceArmTimer = setTimeout(resetReplaceArm, 4500);
          }
          host.showToast('Click "Confirm Replace" again to replace your entire collection');
          return;
        }
        resetReplaceArm();
        if (plan.toUpsert.length > 0) {
          await db.putOwnedReleasesBatch(plan.toUpsert);
          await host.hydrateOwnedFromDb();
          syncCtrl.scheduleCollectionSync();
        }
        closeCollectionBackupModal();
        host.showToast(
          'Collection import (' + mode + '): +' + plan.addedCount + ' added, ' +
          plan.updatedCount + ' updated' + (plan.deletedCount > 0 ? ', ' + plan.deletedCount + ' removed' : '')
        );
      }

      const importCollectionMergeBtn = document.getElementById('importCollectionMergeBtn');
      const importCollectionReplaceBtn = document.getElementById('importCollectionReplaceBtn');
      if (importCollectionMergeBtn) {
        importCollectionMergeBtn.addEventListener('click', function () { handleCollectionJsonImport('merge'); });
      }
      if (importCollectionReplaceBtn) {
        importCollectionReplaceBtn.addEventListener('click', function () { handleCollectionJsonImport('replace'); });
      }

      const copyCollectionAgentLinkBtn = document.getElementById('copyCollectionAgentLinkBtn');
      if (copyCollectionAgentLinkBtn) {
        copyCollectionAgentLinkBtn.addEventListener('click', function () {
          const shareUrl = syncCtrl.getSyncShareUrl();
          if (!shareUrl) return;
          host.copyText(shareUrl + '?format=markdown&include=collection', 'Copied Agent Collection status link');
        });
      }

      async function persistLastOwnedSheetUrl(url) {
        await syncCtrl.persistOwnedSheetPrefs(url, syncCtrl.isAutoSyncOwnedSheet(), true);
      }

      const ownedSheetAutoSyncCheckbox = document.getElementById('ownedSheetAutoSyncCheckbox');
      if (ownedSheetAutoSyncCheckbox) {
        ownedSheetAutoSyncCheckbox.addEventListener('change', async function () {
          const enabled = Boolean(ownedSheetAutoSyncCheckbox.checked);
          await syncCtrl.persistOwnedSheetPrefs(syncCtrl.getOwnedSheetUrl(), enabled, true);
          host.showToast(enabled ? 'Collection Google Sheet auto-sync enabled' : 'Collection Google Sheet auto-sync paused');
        });
      }

      const importOwnedSheetBtn = document.getElementById('importOwnedSheetBtn');
      if (importOwnedSheetBtn) {
        importOwnedSheetBtn.addEventListener('click', async function () {
          const mods = getMods();
          const sheetAdapter = mods.sheetAdapter;
          const collectionMod = mods.collectionMod;
          const db = mods.db;
          if (!sheetAdapter || !collectionMod || !db || typeof db.putOwnedReleasesBatch !== 'function') return;
          const inputEl = document.getElementById('ownedSheetUrlInput');
          const rawUrl = inputEl ? inputEl.value.trim() : '';
          const csvUrl = host.normalizeCatalogUrl(rawUrl);
          if (!csvUrl || !sheetAdapter.isGoogleSheetCsvUrl(csvUrl)) {
            host.showToast('Enter a valid Google Sheet URL');
            return;
          }
          try {
            const res = await fetch(csvUrl);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const csvText = await res.text();
            const parsed = sheetAdapter.parseOwnedSheetCsv(csvText);
            const plan = collectionMod.planOwnedSheetMerge(parsed.items, host.getOwnedAllReleases());
            if (plan.toUpsert.length > 0) {
              await db.putOwnedReleasesBatch(plan.toUpsert);
            }
            await persistLastOwnedSheetUrl(rawUrl);
            await host.hydrateOwnedFromDb();
            syncCtrl.scheduleCollectionSync();
            closeCollectionBackupModal();
            host.showToast('Imported Owned Sheet: +' + plan.addedCount + ' added, ' + plan.updatedCount + ' merged');
          } catch (err) {
            host.showToast('Failed to import Owned Sheet: ' + (err && err.message ? err.message : String(err)));
          }
        });
      }

      const pushOwnedSheetBtn = document.getElementById('pushOwnedSheetBtn');
      if (pushOwnedSheetBtn) {
        pushOwnedSheetBtn.addEventListener('click', async function () {
          const mods = getMods();
          const sync = mods.sync;
          const sheetAdapter = mods.sheetAdapter;
          const syncApiUrl = syncCtrl.getSyncApiUrl();
          const syncSession = syncCtrl.getSyncSession();
          if (!sync || !syncApiUrl || !syncSession || typeof sync.pushOwnedSheetSync !== 'function') {
            host.showToast('Sign in with GitHub first to sync to Google Sheets');
            return;
          }
          const inputEl = document.getElementById('ownedSheetUrlInput');
          const rawInputUrl = inputEl ? inputEl.value.trim() : '';
          const fallbackUrl = rawInputUrl ? '' : host.getActiveWritableGoogleSheetUrl();
          const targetUrl = rawInputUrl || fallbackUrl;
          if (!targetUrl || (sheetAdapter && !sheetAdapter.isGoogleSheetCsvUrl(targetUrl))) {
            host.showToast('Enter a valid Google Sheet URL');
            return;
          }
          const huntUrl = host.getActiveWritableGoogleSheetUrl();
          if (host.getSheetSyncBotInfo().sheetSyncOwnedSecondTabSupported === false && syncCtrl.isSameGoogleSheetTab(targetUrl, huntUrl)) {
            syncCtrl.setOwnedSheetLastStatus('Worker update required (wrangler deploy) before 2nd-tab auto-sync');
            syncCtrl.renderOwnedSheetAutoSyncHint();
            host.showToast('Update Cloudflare Worker (wrangler deploy) to enable 2nd-tab Owned Collection sync');
            return;
          }
          await syncCtrl.syncCollectionNow({ skipSheetSync: true });
          const res = await sync.pushOwnedSheetSync(syncApiUrl, syncSession.token, targetUrl, undefined, {
            autoCreateTab: true,
            tabTitle: 'Owned Collection',
            huntSheetUrl: huntUrl
          });
          if (res.ok) {
            const finalUrl = res.resolvedSheetUrl || targetUrl;
            syncCtrl.setOwnedSheetLastStatus('Synced ' + res.writtenRows + ' row(s) to "' + (res.tabTitle || 'Owned Collection') + '"');
            await syncCtrl.persistOwnedSheetPrefs(finalUrl, syncCtrl.isAutoSyncOwnedSheet(), true);
            host.showToast(
              res.createdTab
                ? 'Created "' + (res.tabTitle || 'Owned Collection') + '" tab & synced ' + res.writtenRows + ' owned row(s) to Google Sheet'
                : 'Synced ' + res.writtenRows + ' owned row(s) to Google Sheet'
            );
          } else if (res.unsupported) {
            host.setSheetSyncSecondTabSupported(false);
            syncCtrl.setOwnedSheetLastStatus('Worker update required (wrangler deploy) before 2nd-tab auto-sync');
            syncCtrl.renderOwnedSheetAutoSyncHint();
            host.showToast('Update Cloudflare Worker (wrangler deploy) to enable 2nd-tab Owned Collection sync');
          } else if (res.skipped) {
            host.showToast('Sheet sync unavailable: service account not configured');
          } else {
            host.showToast('Google Sheet sync failed: ' + (res.error || 'Try again later'));
          }
        });
      }
    }

    return {
      openReleaseFormModal: openReleaseFormModal,
      openReleaseFormForEdit: openReleaseFormForEdit,
      openCollectionBackupModal: openCollectionBackupModal,
      bindEvents: bindEvents
    };
  }

  const exported = {
    createCollectionModalsController: createCollectionModalsController
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appCollectionModals = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
