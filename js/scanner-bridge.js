/**
 * @fileoverview Lazily loaded bridge between Disk Crate app state and Camera Scanner UI
 * (`window.DiskCrate.scannerBridge`). Handles local library matching (Owned + Hunt +
 * learned barcodes), MusicBrainz/iTunes metadata bridging, cover indexing/hydration,
 * batch release commits, and Hunt List / Collection actions.
 */
(function (root) {
  'use strict';

  function createScannerBridge(host) {
    const learnedBarcodeTargets = new Map();

    function getMods() {
      return host.getModules();
    }

    function extractRecordCatCodes(record) {
      if (!record) return [];
      const codes = [];
      if (record.catNo) codes.push(record.catNo);
      if (record.regCatNo) codes.push(record.regCatNo);
      if (Array.isArray(record.mbEditions)) {
        record.mbEditions.forEach(function (ed) {
          if (ed && (ed.catno || ed.catNo)) codes.push(ed.catno || ed.catNo);
        });
      }
      const collectionMod = getMods().collectionMod;
      if (collectionMod && typeof collectionMod.extractItemCatCodes === 'function') {
        collectionMod.extractItemCatCodes(record).forEach(function (c) { codes.push(c); });
      }
      return codes;
    }

    function codeListMatchesTarget(codes, targetNormCat) {
      if (!targetNormCat) return false;
      const collectionMod = getMods().collectionMod;
      const targetBase = targetNormCat.split(/[~/]/)[0].trim();
      const targetCompact = targetNormCat.replace(/[\s-]+/g, '');
      return codes.some(function (c) {
        const nc = collectionMod
          ? collectionMod.normalizeCatNo(c)
          : String(c || '').trim().toUpperCase();
        if (!nc) return false;
        if (nc === targetNormCat || nc.split(/[~/]/)[0].trim() === targetNormCat || nc === targetBase) {
          return true;
        }
        const ncCompact = nc.replace(/[\s-]+/g, '');
        return targetCompact.length >= 6 && ncCompact === targetCompact;
      });
    }

    function recordLearnedBarcode(scannedCode, targetRecord, isOwned) {
      const digits = String(scannedCode || '').replace(/[\s-]+/g, '').trim();
      if (!/^\d{8,14}$/.test(digits) || !targetRecord) return;
      const key = isOwned
        ? (targetRecord.catNo || targetRecord.id || '')
        : (targetRecord.regCatNo || targetRecord.id || '');
      if (key) learnedBarcodeTargets.set(digits, key);
    }

    function buildTextMatchKeySet(primary, secondary) {
      const keys = new Set();
      const collectionMod = getMods().collectionMod;
      if (!collectionMod || typeof collectionMod.normalizeTextKey !== 'function') return keys;
      const strip = typeof collectionMod.stripTrailingParens === 'function'
        ? collectionMod.stripTrailingParens
        : function (s) { return String(s || ''); };
      [primary, secondary].forEach(function (raw) {
        if (!raw) return;
        [String(raw), strip(raw)].forEach(function (variant) {
          const norm = collectionMod.normalizeTextKey(variant);
          if (norm && norm.length >= 2) keys.add(norm);
        });
      });
      return keys;
    }

    function matchRecordByArtistAndTitle(candArtistKeys, candTitleKeys, record) {
      if (!record || candArtistKeys.size === 0 || candTitleKeys.size === 0) return false;
      const itemArtists = buildTextMatchKeySet(record.artist, record.artistJa);
      let artistHit = false;
      itemArtists.forEach(function (k) { if (candArtistKeys.has(k)) artistHit = true; });
      if (!artistHit) return false;
      const itemTitles = buildTextMatchKeySet(record.title, record.titleJa);
      let titleHit = false;
      itemTitles.forEach(function (k) { if (candTitleKeys.has(k)) titleHit = true; });
      return titleHit;
    }

    function lookupCodeLocally(rawCode, skipLearnedLookup) {
      const cleanRaw = String(rawCode || '').trim();
      if (!cleanRaw) return { status: 'unknown', code: '' };

      const collectionMod = getMods().collectionMod;
      const digitsOnly = cleanRaw.replace(/[\s-]+/g, '').trim();
      const isBarcode = /^\d{8,14}$/.test(digitsOnly);
      const normCat = collectionMod
        ? collectionMod.normalizeCatNo(cleanRaw)
        : cleanRaw.toUpperCase().replace(/[～〜]/g, '~');

      const ownedReleases = host.getOwnedReleases();
      for (let i = 0; i < ownedReleases.length; i++) {
        const owned = ownedReleases[i];
        if (!owned) continue;
        if (isBarcode && owned.barcode && owned.barcode.replace(/[\s-]+/g, '') === digitsOnly) {
          return { status: 'owned', owned: owned };
        }
        if (owned.id === cleanRaw || codeListMatchesTarget(extractRecordCatCodes(owned), normCat)) {
          return { status: 'owned', owned: owned };
        }
      }

      const albums = host.getAlbums();
      const state = host.getState();
      for (let j = 0; j < albums.length; j++) {
        const hunt = albums[j];
        if (!hunt) continue;
        if (isBarcode && hunt.barcode && String(hunt.barcode).replace(/[\s-]+/g, '') === digitsOnly) {
          return { status: 'hunt', hunt: hunt, acquired: !!state.acquiredMap[hunt.id] };
        }
        if (hunt.id === cleanRaw || codeListMatchesTarget(extractRecordCatCodes(hunt), normCat)) {
          return { status: 'hunt', hunt: hunt, acquired: !!state.acquiredMap[hunt.id] };
        }
      }

      if (!skipLearnedLookup && isBarcode && learnedBarcodeTargets.has(digitsOnly)) {
        const learnedTarget = learnedBarcodeTargets.get(digitsOnly);
        if (learnedTarget && learnedTarget !== cleanRaw) {
          const aliased = lookupCodeLocally(learnedTarget, true);
          if (aliased.status === 'owned' || aliased.status === 'hunt') {
            return Object.assign({}, aliased, { matchedVia: learnedTarget });
          }
        }
      }

      return { status: 'unknown', code: cleanRaw };
    }

    function lookupCandidateLocally(cand, scannedCode) {
      if (!cand || typeof cand !== 'object') {
        return { status: 'unknown', code: String(scannedCode || '') };
      }

      const probes = [];
      if (cand.catNo) probes.push(cand.catNo);
      if (Array.isArray(cand.catNos)) {
        cand.catNos.forEach(function (c) {
          if (c && probes.indexOf(c) === -1) probes.push(c);
        });
      }
      if (cand.barcode && probes.indexOf(cand.barcode) === -1) probes.push(cand.barcode);

      for (let i = 0; i < probes.length; i++) {
        const hit = lookupCodeLocally(probes[i]);
        if (hit.status === 'owned' || hit.status === 'hunt') {
          recordLearnedBarcode(scannedCode, hit.owned || hit.hunt, hit.status === 'owned');
          return Object.assign({}, hit, { matchedVia: probes[i] });
        }
      }

      const ownedReleases = host.getOwnedReleases();
      const albums = host.getAlbums();
      const state = host.getState();
      const mbid = String(cand.mbid || '').trim().toLowerCase();
      if (mbid) {
        const ownedMbid = ownedReleases.find(function (r) { return r && String(r.mbid || '').trim().toLowerCase() === mbid; });
        if (ownedMbid) {
          recordLearnedBarcode(scannedCode, ownedMbid, true);
          return { status: 'owned', owned: ownedMbid, matchedVia: 'MusicBrainz ID' };
        }
        const huntMbid = albums.find(function (h) { return h && String(h.mbid || '').trim().toLowerCase() === mbid; });
        if (huntMbid) {
          recordLearnedBarcode(scannedCode, huntMbid, false);
          return { status: 'hunt', hunt: huntMbid, acquired: !!state.acquiredMap[huntMbid.id], matchedVia: 'MusicBrainz ID' };
        }
      }

      const candArtists = buildTextMatchKeySet(cand.artist, cand.artistJa);
      const candTitles = buildTextMatchKeySet(cand.title, cand.titleJa);
      if (candArtists.size > 0 && candTitles.size > 0) {
        for (let i = 0; i < ownedReleases.length; i++) {
          if (matchRecordByArtistAndTitle(candArtists, candTitles, ownedReleases[i])) {
            recordLearnedBarcode(scannedCode, ownedReleases[i], true);
            return { status: 'owned', owned: ownedReleases[i], matchedVia: 'Artist & Title' };
          }
        }
        for (let j = 0; j < albums.length; j++) {
          if (matchRecordByArtistAndTitle(candArtists, candTitles, albums[j])) {
            recordLearnedBarcode(scannedCode, albums[j], false);
            return { status: 'hunt', hunt: albums[j], acquired: !!state.acquiredMap[albums[j].id], matchedVia: 'Artist & Title' };
          }
        }
      }

      return { status: 'unknown', code: String(scannedCode || cand.barcode || cand.catNo || '') };
    }

    async function commitScannedBatch(draftEntries) {
      const mods = getMods();
      const collectionMod = mods.collectionMod;
      const db = mods.db;
      if (!collectionMod || !db || typeof db.putOwnedReleasesBatch !== 'function') {
        return { ok: false, count: 0 };
      }
      const list = Array.isArray(draftEntries) ? draftEntries : [];
      if (list.length === 0) return { ok: false, count: 0 };

      const usedIds = new Set(host.getOwnedAllReleases().map(function (r) { return r && r.id; }).filter(Boolean));
      const nowMs = Date.now();
      const toCreate = [];

      for (let i = 0; i < list.length; i++) {
        const entry = list[i] || {};
        const d = entry.draft || entry;
        const catNo = String(d.catNo || 'SCAN-' + (i + 1)).trim() || ('SCAN-' + (i + 1));
        const newId = collectionMod.generateReleaseId(catNo, usedIds);
        usedIds.add(newId);
        toCreate.push(collectionMod.createOwnedRelease({
          id: newId,
          artist: String(d.artist || 'Unknown Artist').trim() || 'Unknown Artist',
          artistJa: d.artistJa || '',
          title: String(d.title || catNo).trim() || catNo,
          titleJa: d.titleJa || '',
          category: String(d.category || 'Uncategorized').trim() || 'Uncategorized',
          catNo: catNo,
          editionLabel: d.editionLabel || '',
          barcode: d.barcode || '',
          mbid: d.mbid || '',
          tracks: Array.isArray(d.tracks) && d.tracks.length > 0 ? d.tracks : undefined,
          trackSource: d.trackSource || undefined,
          purchasePrice: d.purchasePrice || '',
          purchaseShop: d.purchaseShop || '',
          purchaseDate: d.purchaseDate || '',
          notes: d.notes || '',
          createdAt: nowMs + i,
          clientUpdatedAt: nowMs + i,
          deletedAt: null,
          dirty: 1
        }, nowMs + i));
      }

      const saved = await db.putOwnedReleasesBatch(toCreate);
      const resolvedList = saved || toCreate;
      for (let j = 0; j < resolvedList.length; j++) {
        await host.upsertLocalOwnedState(resolvedList[j]);
      }
      host.renderCategoryPills();
      host.renderAll();
      host.scheduleCollectionSync();
      host.showToast('Added ' + resolvedList.length + (resolvedList.length === 1 ? ' release' : ' releases') + ' to Owned Collection');
      return { ok: true, count: resolvedList.length, records: resolvedList };
    }

    function recordsMatchByMeta(a, b) {
      if (!a || !b) return false;
      const collectionMod = getMods().collectionMod;
      const normCatFn = collectionMod && typeof collectionMod.normalizeCatNo === 'function'
        ? collectionMod.normalizeCatNo
        : function (s) { return String(s || '').trim().replace(/[～〜]/g, '~').toUpperCase(); };
      const mbidA = String(a.mbid || '').trim().toLowerCase();
      const mbidB = String(b.mbid || '').trim().toLowerCase();
      if (mbidA && mbidB && mbidA === mbidB) return true;
      const bcA = String(a.barcode || '').replace(/[\s-]+/g, '').trim();
      const bcB = String(b.barcode || '').replace(/[\s-]+/g, '').trim();
      if (bcA && bcB && bcA === bcB) return true;
      const catA = normCatFn(a.catNo || a.regCatNo);
      const catB = normCatFn(b.catNo || b.regCatNo);
      return Boolean(catA && catB && catA === catB);
    }

    function getLocalCoverUrl(targetMode, itemId) {
      if (!itemId) return '';
      const state = host.getState();
      const collectionCoverCache = host.getCollectionCoverCache();
      const primaryCache = targetMode === 'owned' ? collectionCoverCache : state.coverCache;
      const primaryUrl = host.getSelectedCacheVariantUrl(primaryCache && primaryCache[itemId]);
      if (primaryUrl) return primaryUrl;

      const albums = host.getAlbums();
      if (targetMode === 'owned') {
        const owned = host.findOwnedById(itemId);
        if (!owned) return '';
        if (owned.selectedVariant && owned.selectedVariant.url) {
          return String(owned.selectedVariant.url);
        }
        const customUrl = host.getSelectedCacheVariantUrl(owned.customCovers);
        if (customUrl) return customUrl;
        const huntHit = albums.find(function (h) {
          return h && state.coverCache[h.id] && recordsMatchByMeta(owned, h);
        });
        if (huntHit) {
          collectionCoverCache[itemId] = {
            variants: state.coverCache[huntHit.id].variants.map(function (v) { return Object.assign({}, v); }),
            selectedIndex: state.coverCache[huntHit.id].selectedIndex || 0
          };
          return host.getSelectedCacheVariantUrl(collectionCoverCache[itemId]);
        }
        return '';
      }

      const hunt = albums.find(function (h) { return h && h.id === itemId; });
      if (!hunt) return '';
      const ownedHit = host.getOwnedReleases().find(function (o) {
        return o && collectionCoverCache[o.id] && recordsMatchByMeta(hunt, o);
      });
      return ownedHit ? host.getSelectedCacheVariantUrl(collectionCoverCache[ownedHit.id]) : '';
    }

    function seedOwnedCoverFromScanner(owned, huntId, cand) {
      if (!owned || !owned.id) return;
      const state = host.getState();
      const collectionCoverCache = host.getCollectionCoverCache();
      if (huntId && state.coverCache[huntId] && Array.isArray(state.coverCache[huntId].variants) && state.coverCache[huntId].variants.length > 0) {
        collectionCoverCache[owned.id] = {
          variants: state.coverCache[huntId].variants.map(function (v) { return Object.assign({}, v); }),
          selectedIndex: state.coverCache[huntId].selectedIndex || 0
        };
        return;
      }
      if (cand && cand.coverUrl) {
        collectionCoverCache[owned.id] = {
          variants: [{ url: String(cand.coverUrl), label: 'Online Cover', catNo: owned.catNo || '', source: 'itunes', isRegular: true }],
          selectedIndex: 0
        };
      }
    }

    async function resolveCoverForScanner(targetMode, itemId) {
      const cached = getLocalCoverUrl(targetMode, itemId);
      if (cached) return cached;
      let item = null;
      if (targetMode === 'owned') {
        item = host.getOwnedDisplayItems().find(function (r) { return r && r.id === itemId; }) || null;
        const collectionMod = getMods().collectionMod;
        if (!item && collectionMod) {
          const ownedRaw = host.findOwnedById(itemId);
          if (ownedRaw) item = collectionMod.ownedToDisplayItem(ownedRaw);
        }
      } else if (targetMode === 'hunt') {
        item = host.getAlbums().find(function (a) { return a && a.id === itemId; }) || null;
      }
      if (!item) return '';
      const variants = await host.resolveCoverForAlbum(item, targetMode);
      return (variants && variants[0] && variants[0].url) || getLocalCoverUrl(targetMode, itemId) || '';
    }

    function buildDraftFromScanCandidate(cand, fallbackCode) {
      const c = cand || {};
      const clean = String(fallbackCode || '').trim();
      const digits = clean.replace(/[\s-]+/g, '').trim();
      const isBc = /^\d{8,14}$/.test(digits);
      return {
        artist: c.artist || '',
        artistJa: c.artistJa || '',
        title: c.title || '',
        titleJa: c.titleJa || '',
        category: c.category || '',
        catNo: c.catNo || (isBc ? '' : clean.toUpperCase()),
        editionLabel: c.editionLabel || '',
        barcode: c.barcode || (isBc ? digits : ''),
        mbid: c.mbid || '',
        tracks: Array.isArray(c.tracks) && c.tracks.length > 0 ? c.tracks : undefined,
        trackSource: c.trackSource || undefined
      };
    }

    async function quickAddReleaseFromScanner(cand, fallbackCode) {
      const draft = buildDraftFromScanCandidate(cand, fallbackCode);
      const res = await commitScannedBatch([{ draft: draft }]);
      const savedRecord = res && Array.isArray(res.records) ? res.records[0] || null : null;
      if (savedRecord) {
        seedOwnedCoverFromScanner(savedRecord, null, cand);
      }
      return {
        ok: !!(res && res.ok),
        owned: savedRecord
      };
    }

    async function foundAndAddHuntItem(huntId, cand, scannedCode) {
      const hunt = host.getAlbums().find(function (a) { return a && a.id === huntId; }) || null;
      if (!hunt) return { ok: false };
      const state = host.getState();
      if (!state.acquiredMap[hunt.id]) host.toggleAcquired(hunt.id);
      const c = cand || {};
      const digits = String(scannedCode || '').replace(/[\s-]+/g, '').trim();
      const barcodeVal = c.barcode || hunt.barcode || (/^\d{8,14}$/.test(digits) ? digits : '');
      const effTracks = host.getEffectiveTracksInfo(hunt) || {};
      const candHasTracks = Array.isArray(c.tracks) && c.tracks.length > 0;
      const effHasTracks = Array.isArray(effTracks.tracks) && effTracks.tracks.length > 0;
      const draft = {
        artist: hunt.artist || c.artist || 'Unknown Artist',
        artistJa: hunt.artistJa || c.artistJa || '',
        title: hunt.title || c.title || hunt.regCatNo || 'Untitled Release',
        titleJa: hunt.titleJa || c.titleJa || '',
        category: hunt.category || 'Uncategorized',
        catNo: hunt.regCatNo || c.catNo || '',
        editionLabel: c.editionLabel || '',
        barcode: barcodeVal,
        mbid: hunt.mbid || c.mbid || '',
        tracks: candHasTracks ? c.tracks : (effHasTracks ? effTracks.tracks : undefined),
        trackSource: candHasTracks ? c.trackSource : effTracks.trackSource
      };
      const res = await commitScannedBatch([{ draft: draft }]);
      const savedRecord = res && Array.isArray(res.records) ? res.records[0] || null : null;
      if (savedRecord) {
        seedOwnedCoverFromScanner(savedRecord, hunt.id, c);
      }
      return {
        ok: !!(res && res.ok),
        hunt: hunt,
        owned: savedRecord
      };
    }

    async function addScannedItemToHunt(cand, fallbackCode) {
      const c = cand || {};
      const clean = String(fallbackCode || c.barcode || c.catNo || '').trim();
      const digits = clean.replace(/[\s-]+/g, '').trim();
      const isBc = /^\d{8,14}$/.test(digits);
      const existing = cand ? lookupCandidateLocally(c, clean) : lookupCodeLocally(clean);
      if (existing && existing.status === 'hunt' && existing.hunt) {
        return { ok: true, alreadyExists: true, hunt: existing.hunt, sheetAppended: false };
      }

      const albums = host.getAlbums();
      const regCatNo = String(c.catNo || (isBc ? '' : clean.toUpperCase()) || digits || 'SCAN-HUNT').trim().toUpperCase();
      const barcodeVal = String(c.barcode || (isBc ? digits : '')).trim();
      const slugBase = (regCatNo || barcodeVal || 'item').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
      const usedIds = new Set(albums.map(function (a) { return a && a.id; }).filter(Boolean));
      let newId = 'hunt-scan-' + slugBase;
      let suffix = 2;
      while (usedIds.has(newId)) {
        newId = 'hunt-scan-' + slugBase + '-' + suffix;
        suffix++;
      }

      const categoryName = String(c.category || 'Scanned Hunt').trim() || 'Scanned Hunt';
      const newHuntItem = {
        id: newId,
        category: categoryName,
        artist: String(c.artist || 'Scanned Artist').trim(),
        artistJa: String(c.artistJa || '').trim(),
        title: String(c.title || (barcodeVal ? 'Barcode ' + barcodeVal : regCatNo)).trim(),
        titleJa: String(c.titleJa || '').trim(),
        regCatNo: regCatNo,
        catalog: c.editionLabel && c.catNo ? (c.catNo + ' (' + c.editionLabel + ')') : regCatNo,
        barcode: barcodeVal,
        mbid: String(c.mbid || '').trim(),
        kana: '—',
        filing: 'Scanned' + (barcodeVal ? ' · Barcode ' + barcodeVal : ''),
        price: '—',
        priority: 'Medium',
        addedAt: Date.now()
      };
      if (Array.isArray(c.tracks) && c.tracks.length > 0) {
        newHuntItem.tracks = c.tracks;
        newHuntItem.trackSource = c.trackSource || 'musicbrainz';
      }

      albums.push(newHuntItem);
      const additions = host.readHuntAdditions();
      additions.push(newHuntItem);
      host.saveHuntAdditions(additions);
      host.ensureCategoryPresent(categoryName);
      host.renderCategoryPills();
      host.renderAll();
      host.scheduleCloudPush();

      let sheetAppended = false;
      const sheetUrl = host.getActiveWritableGoogleSheetUrl();
      const syncCtx = host.getSyncContext();
      if (sheetUrl && syncCtx.syncSession && syncCtx.syncApiUrl && syncCtx.sync && typeof syncCtx.sync.appendHuntItemToGoogleSheet === 'function') {
        const sheetRes = await syncCtx.sync.appendHuntItemToGoogleSheet(syncCtx.syncApiUrl, syncCtx.syncSession.token, sheetUrl, newHuntItem);
        sheetAppended = Boolean(sheetRes && sheetRes.ok && sheetRes.appendedRows > 0);
      }

      host.showToast(sheetAppended ? 'Added to Hunt List & Google Sheet' : 'Added to Hunt List');
      return {
        ok: true,
        alreadyExists: false,
        hunt: newHuntItem,
        sheetAppended: sheetAppended
      };
    }

    function collectVariantEntriesForRecord(scope, itemId, meta, variantList) {
      const seen = new Set();
      const out = [];
      (variantList || []).forEach(function (v) {
        const url = v && v.url ? String(v.url).trim() : '';
        if (!url || seen.has(url)) return;
        seen.add(url);
        out.push({
          entryKey: scope + ':' + itemId + '|' + url,
          scope: scope,
          itemId: itemId,
          title: meta.title || '',
          artist: meta.artist || '',
          catNo: meta.catNo || meta.regCatNo || '',
          variantLabel: (v && v.label) || 'Jacket',
          coverUrl: url
        });
      });
      return out;
    }

    function getIndexableCovers() {
      const covers = [];
      const missingReleases = [];
      const state = host.getState();
      const albums = host.getAlbums();
      const ownedReleases = host.getOwnedReleases();
      const collectionCoverCache = host.getCollectionCoverCache();

      albums.forEach(function (item) {
        if (!item || !item.id) return;
        const entry = state.coverCache[item.id];
        const vars = entry && Array.isArray(entry.variants) ? entry.variants : [];
        const itemEntries = collectVariantEntriesForRecord('hunt', item.id, item, vars);
        if (itemEntries.length > 0) itemEntries.forEach(function (e) { covers.push(e); });
        else missingReleases.push({ scope: 'hunt', itemId: item.id });
      });
      ownedReleases.forEach(function (owned) {
        if (!owned || !owned.id) return;
        const cacheEntry = collectionCoverCache[owned.id];
        const combined = []
          .concat(cacheEntry && Array.isArray(cacheEntry.variants) ? cacheEntry.variants : [])
          .concat(owned.customCovers && Array.isArray(owned.customCovers.variants) ? owned.customCovers.variants : [])
          .concat(owned.selectedVariant && owned.selectedVariant.url ? [owned.selectedVariant] : []);
        const itemEntries = collectVariantEntriesForRecord('owned', owned.id, owned, combined);
        if (itemEntries.length > 0) itemEntries.forEach(function (e) { covers.push(e); });
        else missingReleases.push({ scope: 'owned', itemId: owned.id });
      });
      return {
        totalReleases: albums.length + ownedReleases.length,
        covers: covers,
        missingReleases: missingReleases
      };
    }

    async function resolveCoverForIndex(scope, itemId) {
      await resolveCoverForScanner(scope, itemId);
      const snapshot = getIndexableCovers();
      return snapshot.covers.filter(function (c) {
        return c.scope === scope && c.itemId === itemId;
      });
    }

    function buildOpenOptions(runtime, extraOpts) {
      const mods = getMods();
      const loc = host.getLocation();
      return Object.assign({
        scannerManager: runtime.scannerManager,
        scannerDecoders: runtime.scannerDecoders,
        scannerDom: runtime.scannerDom,
        scannerHud: runtime.scannerHud,
        scannerCoverFlow: runtime.scannerCoverFlow,
        appMode: host.getAppMode(),
        config: host.getConfig(),
        locationSearch: loc.search,
        locationHref: loc.href,
        storage: mods.storage,
        db: mods.db,
        modalFocus: host.modalFocus || null,
        showToast: host.showToast,
        getLocalCoverUrl: getLocalCoverUrl,
        resolveLocalCover: resolveCoverForScanner,
        getIndexableCovers: getIndexableCovers,
        resolveCoverForIndex: resolveCoverForIndex,
        lookupCodeLocally: lookupCodeLocally,
        lookupCandidateLocally: lookupCandidateLocally,
        lookupReleaseOnline: async function (code, lookupOpts) {
          const trackResolver = getMods().trackResolver;
          if (!trackResolver || typeof trackResolver.lookupReleaseCandidates !== 'function') return [];
          return trackResolver.lookupReleaseCandidates(code, Object.assign({ maxCandidates: 3 }, lookupOpts || {}));
        },
        lookupExternalRelease: async function (parsedRef) {
          const trackResolver = getMods().trackResolver;
          if (!trackResolver || typeof trackResolver.lookupExternalReleaseReference !== 'function') return [];
          return trackResolver.lookupExternalReleaseReference(parsedRef, { maxCandidates: 3 });
        },
        openAddReleaseWithCover: function (cand, fallbackCode, capturedCoverDataUrl) {
          const draft = buildDraftFromScanCandidate(cand, fallbackCode);
          if (capturedCoverDataUrl) draft.capturedCoverDataUrl = capturedCoverDataUrl;
          if (!host.isCollectionMode()) host.setAppMode('collection');
          host.openReleaseFormModal(draft, 'Add Scanned Release');
        },
        lookupLocalItemById: function (scope, itemId) {
          if (scope === 'owned') {
            const owned = host.findOwnedById(itemId);
            return owned ? { status: 'owned', owned: owned } : { status: 'unknown' };
          }
          const state = host.getState();
          const hunt = host.getAlbums().find(function (a) { return a && a.id === itemId; }) || null;
          return hunt ? { status: 'hunt', hunt: hunt, acquired: !!state.acquiredMap[hunt.id] } : { status: 'unknown' };
        },
        onMarkHuntAcquired: function (huntId) {
          if (!huntId) return false;
          const state = host.getState();
          if (!state.acquiredMap[huntId]) host.toggleAcquired(huntId);
          host.showToast('Marked acquired on Hunt list');
          return true;
        },
        onJumpToItem: host.jumpToItem,
        openAddReleaseWithCandidate: function (cand, fallbackCode) {
          const draft = buildDraftFromScanCandidate(cand, fallbackCode);
          if (!host.isCollectionMode()) host.setAppMode('collection');
          host.openReleaseFormModal(draft, 'Add Scanned Release');
        },
        openAddReleaseWithCode: function (rawCode) {
          const draft = buildDraftFromScanCandidate(null, rawCode);
          if (!host.isCollectionMode()) host.setAppMode('collection');
          host.openReleaseFormModal(draft, 'Add Scanned Release');
        },
        quickAddReleaseFromScanner: quickAddReleaseFromScanner,
        foundAndAddHuntItem: foundAndAddHuntItem,
        addScannedItemToHunt: addScannedItemToHunt,
        commitScannedBatch: commitScannedBatch
      }, extraOpts || {});
    }

    return {
      buildOpenOptions: buildOpenOptions,
      lookupCodeLocally: lookupCodeLocally,
      lookupCandidateLocally: lookupCandidateLocally,
      commitScannedBatch: commitScannedBatch,
      getLocalCoverUrl: getLocalCoverUrl,
      resolveCoverForScanner: resolveCoverForScanner,
      buildDraftFromScanCandidate: buildDraftFromScanCandidate,
      quickAddReleaseFromScanner: quickAddReleaseFromScanner,
      foundAndAddHuntItem: foundAndAddHuntItem,
      addScannedItemToHunt: addScannedItemToHunt,
      getIndexableCovers: getIndexableCovers,
      resolveCoverForIndex: resolveCoverForIndex
    };
  }

  const exported = {
    createScannerBridge: createScannerBridge
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.scannerBridge = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
