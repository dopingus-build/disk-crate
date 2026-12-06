import assert from 'node:assert/strict';
import {
  attachExternalRoutes,
  installFakeBarcodeCamera,
  assertNoHorizontalOverflow
} from './harness.mjs';

export async function runScannerE2e(env) {
  const {
    browser,
    appOrigin,
    workerBaseUrl,
    appUrlWithSync,
    db,
    saBotEmail,
    sheetBatchUpdates,
    e2eOwnedSheetWrites,
    e2eDupOwnedSheetWrites,
    e2eHuntSheetAppends,
    dupSheetTabs,
    dupSheetRows,
    dupSheetBatchUpdates,
    e2eDupSheetCsv,
    scannerRequestLog
  } = env;

    // ── Device D: Forced zxing-wasm@3.1.8 Web Worker E2E, Offline Decode, visibilitychange Teardown, Hunt Mark Acquired, Online CatNo->Owned Upgrade, Batch Commit -> SQLite, Partial Delete, & Wipe ──
    const deviceDStateFlags = { mbOffline: false };
    const ctxD = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxD, appOrigin, workerBaseUrl, { authCode: 'code_alice', stateFlags: deviceDStateFlags });
    await ctxD.addInitScript(installFakeBarcodeCamera, { disableNativeBarcodeDetector: true });
    const pageD = await ctxD.newPage();
    const pageDErrors = [];
    pageD.on('pageerror', (err) => pageDErrors.push(err.message));

    try {
      scannerRequestLog.length = 0;
      await pageD.goto(appUrlWithSync);
      await pageD.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageD.click('#githubAuthBtn');
      await pageD.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');
      assert.equal(scannerRequestLog.length, 0, 'Startup & signed-in Hunt hydration must fetch 0 scanner files');

      // Switch to Collection & seed Owned release with barcode
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForSelector('#openScannerBtn:not(.hidden)');
      await pageD.click('#addReleaseBtn');
      await pageD.waitForSelector('#releaseFormModal.open');
      await pageD.fill('#rfArtist', 'Scanner E2E Artist');
      await pageD.fill('#rfTitle', 'Scanner E2E Release');
      await pageD.fill('#rfCatNo', 'E2E-SCN-1');
      await pageD.fill('#rfBarcode', '4547366611397');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 release · 0 tracks');
      assert.equal(scannerRequestLog.length, 0, 'Collection writes must fetch 0 scanner files before opt-in');

      // Open Scan -> Gate must require 2 packs (~962.0 KB) when native BarcodeDetector is absent; ZERO WASM fetched yet
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerModal.open');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForFunction(() => {
        const txt = document.getElementById('scannerGateSizeText')?.textContent || '';
        return txt.includes('962.0 KB') && txt.includes('2 packs');
      });
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm') || p.endsWith('zxing_reader.wasm')), false);
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), false);

      // Camera permission denied -> downloads engine-shell + barcode-wasm -> Restart Camera recovers into WASM Live (ZXing)
      await pageD.evaluate(() => { window.__e2eDenyCamera = true; });
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('zxing-reader.iife.js')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('zxing_reader.wasm')), true);
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), true);
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('ZXing Barcode Ready'));
      await pageD.waitForSelector('#scannerCamError:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerCamError')).toLowerCase().includes('denied'));

      await pageD.evaluate(() => { window.__e2eDenyCamera = false; });
      await pageD.click('#scannerStartCamBtn');
      await pageD.waitForSelector('#scannerCamError', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      await pageD.waitForFunction(() => parseInt(document.getElementById('scannerFrameCounter')?.textContent || '0', 10) >= 1);

      async function assertReticleCenteredInVideo(label) {
        const box = await pageD.evaluate(() => {
          const wrap = document.querySelector('.scanner-viewfinder-wrap')?.getBoundingClientRect();
          const video = document.getElementById('scannerVideo')?.getBoundingClientRect();
          const reticle = document.getElementById('scannerReticle')?.getBoundingClientRect();
          const rLabel = document.getElementById('scannerReticleLabel')?.getBoundingClientRect();
          return { wrap, video, reticle, rLabel };
        });
        assert.ok(box.wrap && box.video && box.reticle && box.rLabel, `${label}: missing viewfinder elements`);
        assert.ok(box.video.width > 100 && box.video.height > 100, `${label}: video must have non-zero size`);
        assert.ok(box.reticle.left >= box.video.left - 1 && box.reticle.right <= box.video.right + 1, `${label}: reticle must sit horizontally inside video`);
        assert.ok(box.reticle.top >= box.video.top - 1 && box.reticle.bottom <= box.video.bottom + 1, `${label}: reticle must sit vertically inside video`);
        assert.ok(box.rLabel.bottom <= box.wrap.bottom + 1 && box.rLabel.top >= box.wrap.top - 1, `${label}: reticle label must sit inside viewfinder wrap`);
        const vidCx = box.video.left + box.video.width / 2;
        const vidCy = box.video.top + box.video.height / 2;
        const retCx = box.reticle.left + box.reticle.width / 2;
        const retCy = box.reticle.top + box.reticle.height / 2;
        assert.ok(Math.abs(retCx - vidCx) <= 2, `${label}: reticle X centered (${retCx} vs ${vidCx})`);
        assert.ok(Math.abs(retCy - vidCy) <= 2, `${label}: reticle Y centered (${retCy} vs ${vidCy})`);
      }

      await assertReticleCenteredInVideo('Desktop Scanner Viewfinder');

      // Check 375x812 mobile responsiveness while Scan modal is open
      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal');
      await assertReticleCenteredInVideo('Mobile 375px Scanner Viewfinder');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      // Background tab visibilitychange while camera + ZXing Worker are live -> stops every camera track in place, keeps modal open, & Resume Camera restarts stream
      const trackCountBeforePause = await pageD.evaluate(() => window.__e2eCamTracks.length);
      await pageD.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });
      await pageD.waitForSelector('#scannerModal.open');
      await pageD.waitForSelector('#scannerPauseOverlay:not(.hidden)');
      const endedOnHidden = await pageD.evaluate(() =>
        window.__e2eCamTracks.length > 0 && window.__e2eCamTracks.every((tr) => tr.readyState === 'ended')
      );
      assert.equal(endedOnHidden, true, 'visibilitychange hidden must stop all camera tracks in place');
      await pageD.click('#scannerResumeCamBtn');
      await pageD.waitForSelector('#scannerPauseOverlay', { state: 'hidden' });
      const resumedLiveTrack = await pageD.evaluate(
        (prevLen) => window.__e2eCamTracks.length > prevLen && window.__e2eCamTracks[window.__e2eCamTracks.length - 1].readyState === 'live',
        trackCountBeforePause
      );
      assert.equal(resumedLiveTrack, true, 'Resume Camera must restart a live camera track');
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Reopen 100% offline -> opens straight into WASM Live (ZXing) with ZERO network fetches & decodes live canvas barcode offline
      env.setScannerOffline(true);
      deviceDStateFlags.mbOffline = true;
      await pageD.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
      });
      const reqCountBeforeOffline = scannerRequestLog.length;
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      assert.equal(
        scannerRequestLog.slice(reqCountBeforeOffline).some((p) =>
          p.includes('engine-shell.wasm') || p.includes('zxing-reader.iife.js') || p.includes('zxing_reader.wasm')
        ),
        false,
        'Offline reopen must load all WASM/JS packs from Cache Storage without network requests'
      );

      await pageD.evaluate(() => { window.__e2eBarcode = '4988003111113'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Offline'));
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerBatchList')?.innerHTML || '';
        return html.includes('4988003111113') && html.includes('Code Only');
      });
      await pageD.evaluate(() => {
        window.__e2eBarcode = null;
        delete navigator.onLine;
      });
      await pageD.click('#scannerClearBatchBtn');
      env.setScannerOffline(false);
      deviceDStateFlags.mbOffline = false;

      // Manual barcode lookup matches seeded Owned release locally and resolves its cover art thumbnail
      await pageD.fill('#scannerManualInput', '4547366611397');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD.waitForFunction(() => {
        const img = document.querySelector('.scanner-hero-card--owned .scanner-thumb img');
        return Boolean(img && img.getAttribute('src')?.includes('scanner-e2e'));
      });

      // Close modal -> stops camera stream tracks cleanly
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      const allEnded = await pageD.evaluate(() =>
        window.__e2eCamTracks.length > 0 && window.__e2eCamTracks.every((tr) => tr.readyState === 'ended')
      );
      assert.equal(allEnded, true, 'Closing scanner modal must stop all active camera tracks');

      // Corrupted Cache Storage recovery -> test BOTH engine-shell.wasm and barcode-wasm/zxing_reader.wasm corruption
      await pageD.evaluate(async () => {
        const cache = await caches.open('disk-crate-scanner-assets-v1');
        const targetUrl = new URL('./scanner-assets/v1/engine-shell.wasm', window.location.href).href;
        await cache.put(targetUrl, new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }));
      });
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForSelector('#scannerGateError:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerGateError')).toLowerCase().includes('corrupted'));
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.evaluate(async () => {
        const cache = await caches.open('disk-crate-scanner-assets-v1');
        const targetUrl = new URL('./scanner-assets/v1/barcode-wasm/zxing_reader.wasm', window.location.href).href;
        await cache.put(targetUrl, new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }));
      });
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD.waitForSelector('#scannerGateError:not(.hidden)');
      const bcCorruptErr = (await pageD.textContent('#scannerGateError')) || '';
      assert.ok(bcCorruptErr.toLowerCase().includes('corrupted') && bcCorruptErr.includes('zxing_reader.wasm'));
      await pageD.click('#scannerConfirmDownloadBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      // Manual Hunt catalog match (KSCL-737) -> Open in Hunt switches back to Hunt & opens Crate Flip
      await pageD.fill('#scannerManualInput', 'KSCL-737');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('On Hunt List'));
      await pageD.click('[data-scanner-jump="hunt"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#lightboxModal.open');
      assert.ok((await pageD.textContent('#lbCatalogText')).includes('KSCL-737'));
      await pageD.click('#closeLightboxBtn');
      await pageD.waitForSelector('#lightboxModal', { state: 'hidden' });

      // Hunt-mode scanner: live barcode 4988002526055 decodes via ZXing -> correlates via MusicBrainz catNo (KSCL-737) to Hunt item -> 1-click Mark Acquired -> SQLite /api/state
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(await pageD.textContent('#scannerBatchToggleBtn'), 'Batch: Off');
      await pageD.waitForSelector('#scannerBatchTray', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));
      await pageD.evaluate(() => { window.__e2eBarcode = '4988002526055'; });
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerHudPrimaryCard')?.innerHTML || '';
        return html.includes('On Hunt List') && html.includes('KSCL-737');
      });
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-acquire="sample-01"]');
      await pageD.evaluate(() => { window.__e2eBarcode = null; });
      await pageD.click('#scannerHudPrimaryCard [data-scanner-acquire="sample-01"]');
      await pageD.waitForFunction(() => (document.getElementById('toast')?.textContent || '').includes('Marked acquired'));
      await pageD.waitForSelector('[data-scanner-acquire="sample-01"]', { state: 'hidden' });
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      const huntAcqDeadline = Date.now() + 4500;
      let syncedHuntAcquire = false;
      while (Date.now() < huntAcqDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          if (Object.values(parsed.catalogs || {}).some((c) => c && c.checklist && c.checklist['sample-01'] === true)) {
            syncedHuntAcquire = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedHuntAcquire, true, 'Expected 1-click Hunt Mark Acquired to sync to SQLite user_state');

      // Switch to Collection & test manual unknown barcode -> + Add to Collection prefills barcode, saves, and syncs to SQLite
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForSelector('#openScannerBtn:not(.hidden)');
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.fill('#scannerManualInput', '4900000088888');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('[data-scanner-add="4900000088888"]');
      await pageD.click('[data-scanner-add="4900000088888"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#releaseFormModal.open');
      assert.equal(await pageD.inputValue('#rfBarcode'), '4900000088888');
      await pageD.fill('#rfArtist', 'Scanner E2E Added');
      await pageD.fill('#rfTitle', 'Scanned Disc 2');
      await pageD.fill('#rfCatNo', 'E2E-SCN-ADD');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 0 tracks');

      const scnAddDeadline = Date.now() + 4500;
      let syncedScannedAdd = false;
      while (Date.now() < scnAddDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001'");
        if (rows.some((r) => (r.data_json || '').includes('4900000088888'))) {
          syncedScannedAdd = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedScannedAdd, true, 'Expected release added from Scanner (+ Add to Collection) to sync to SQLite');

      // Phase 3b: Real zxing-wasm@3.1.8 EAN-13 canvas decoding -> Owned warning + Online CatNo->Owned upgrade -> MB enrichment + Edit & Add prefill -> 375px check -> Batch Commit + SQLite + Track Search
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (ZXing)'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4547366611397'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchSummary')?.textContent || '').includes('1 already owned'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4988004222221'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Already Owned (E2E-SCN-1)'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchSummary')?.textContent || '').includes('2 already owned'));
      assert.equal(await pageD.isDisabled('#scannerCommitBatchBtn'), true);
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      await pageD.evaluate(() => { window.__e2eBarcode = '4988002901234'; });
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('Live Scan Album'));
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('2 tracks'));
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Live Scan Album'));

      // Edit & Add from resolved candidate prefills #releaseFormModal cleanly, then Cancel keeps Batch Tray intact
      await pageD.evaluate(() => { window.__e2eBarcode = null; });
      await pageD.click('#scannerHudPrimaryCard [data-scanner-edit-cand="0"]');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      await pageD.waitForSelector('#releaseFormModal.open');
      assert.equal(await pageD.inputValue('#rfArtist'), 'Live Scan Artist');
      assert.equal(await pageD.inputValue('#rfTitle'), 'Live Scan Album');
      assert.equal(await pageD.inputValue('#rfCatNo'), 'LACM-24156');
      assert.equal(await pageD.inputValue('#rfBarcode'), '4988002901234');
      const prefilledTracks = await pageD.inputValue('#rfTracksInput');
      assert.ok(prefilledTracks.includes('Scanner Overture') && prefilledTracks.includes('Crate Finale'));
      await pageD.click('#cancelReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });

      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerBatchList')?.innerHTML || '').includes('Live Scan Album'));

      await pageD.click('#scannerBatchDefaultsToggleBtn');
      assert.equal(await pageD.textContent('#scannerBatchDefaultsToggleBtn'), 'Options ▴');
      await pageD.waitForSelector('#scannerBatchDefaultsRow:not(.hidden)');

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal with populated Batch Tray');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      await pageD.fill('#scannerBatchShop', 'Akihabara Book-Off');
      await pageD.fill('#scannerBatchDate', '2026-11-29');
      await pageD.fill('#scannerBatchCategory', 'Anime');
      const batchPostsBefore = env.getCollectionBatchPostCount();
      await pageD.click('#scannerCommitBatchBtn');
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '3 releases · 2 tracks');

      // Verify single batched POST /api/collection/batch persists metadata, shared defaults, and tracks in SQLite
      const batchDbDeadline = Date.now() + 4500;
      let syncedBatchRow = null;
      while (Date.now() < batchDbDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '1001'");
        const matched = rows
          .map((r) => JSON.parse(r.data_json))
          .find((obj) => obj && obj.catNo === 'LACM-24156');
        if (matched && env.getCollectionBatchPostCount() > batchPostsBefore) {
          syncedBatchRow = matched;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(syncedBatchRow, 'Expected batch-committed LACM-24156 to persist in SQLite owned_releases');
      assert.equal(syncedBatchRow.barcode, '4988002901234');
      assert.equal(syncedBatchRow.purchaseShop, 'Akihabara Book-Off');
      assert.equal(syncedBatchRow.purchaseDate, '2026-11-29');
      assert.equal(syncedBatchRow.category, 'Anime');
      assert.equal(Array.isArray(syncedBatchRow.tracks) && syncedBatchRow.tracks.length, 2);
      assert.equal(env.getCollectionBatchPostCount() - batchPostsBefore, 1, 'Expected single batched /api/collection/batch push');

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Reload & confirm batch-committed release + tracks survived and work in track search
      await pageD.reload({ waitUntil: 'domcontentloaded' });
      await pageD.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '3 releases · 2 tracks');
      await pageD.fill('#searchInput', 'Scanner Overture');
      await pageD.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('Live Scan Album') && html.includes('Scanner Overture');
      });
      await pageD.click('#clearSearchBtn');

      // Shop-First 1-tap Found & Add, Scan Next, and Option A + Hunt w/ reload persistence
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.fill('#scannerManualInput', 'KSCL-737');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-found-add="sample-01"]');
      await pageD.click('#scannerHudPrimaryCard [data-scanner-found-add="sample-01"]');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudPrimaryCard')?.innerHTML || '').includes('Already Owned'));
      assert.equal(await pageD.isVisible('#scannerModal'), true);
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('4 releases'));

      await pageD.click('#scannerHudPrimaryCard [data-scanner-clear="1"]');
      await pageD.waitForSelector('#scannerManualResult', { state: 'hidden' });
      await pageD.waitForSelector('#scannerCodePill', { state: 'hidden' });

      await pageD.fill('#scannerManualInput', '4988009999991');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForSelector('#scannerHudPrimaryCard [data-scanner-add-hunt-code="4988009999991"]');
      await pageD.click('#scannerHudPrimaryCard [data-scanner-add-hunt-code="4988009999991"]');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudPrimaryCard')?.innerHTML || '').includes('On Hunt List'));
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      await pageD.click('#modeHuntBtn');
      await pageD.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('4988009999991'));
      await pageD.reload({ waitUntil: 'domcontentloaded' });
      await pageD.click('#modeHuntBtn');
      await pageD.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('4988009999991'));
      await pageD.click('#modeCollectionBtn');
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('4 releases'));

      // Stage 3b Tier 2: Spine OCR E2E — opt-in on-demand ORT + PP-OCRv4, vertical ↕ 2-line stitch SRCL/13050 -> Spotlight HUD only (never Batch Queue)
      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.includes('onnx-runtime') || p.includes('catno-ocr')), false, 'Spine OCR packs must not fetch before Spine opt-in');

      if ((await pageD.textContent('#scannerBatchToggleBtn')) === 'Batch: Off') {
        await pageD.click('#scannerBatchToggleBtn');
      }
      await pageD.waitForSelector('#scannerBatchTray:not(.hidden)');
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      await pageD.click('#scannerModeSpineBtn');
      await pageD.waitForSelector('#scannerSpineOptInOverlay:not(.hidden)');
      const optInTxt = await pageD.textContent('#scannerSpineOptInText');
      assert.ok(optInTxt.includes('MB') && optInTxt.includes('SHA-256'), `Unexpected Spine opt-in text: ${optInTxt}`);
      await pageD.waitForSelector('#scannerSpineOrientBtn:not(.hidden)');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '⟳');
      assert.equal(await pageD.textContent('#scannerReticleLabel'), 'Align Catalog #');
      assert.equal(scannerRequestLog.some((p) => p.includes('onnx-runtime') || p.includes('catno-ocr')), false, 'Spine packs must wait for explicit download confirmation');

      await pageD.click('#scannerEnableSpineOcrBtn');
      await pageD.waitForSelector('#scannerSpineOptInOverlay', { state: 'hidden', timeout: 25000 });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('Spine OCR'), { timeout: 25000 });
      await pageD.waitForSelector('#scannerSpineLiveBar:not(.hidden)');
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ort.wasm.min.js')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ort-wasm-simd.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('ch_PP-OCRv4_det_infer.onnx')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('en_PP-OCRv4_rec_infer.onnx')), true);
      assert.equal(scannerRequestLog.some((p) => p.endsWith('en_dict.txt')), true);

      await pageD.click('#scannerDebugToggleBtn');
      await pageD.waitForSelector('#scannerDebugPanel:not(.hidden)');

      // Auto (⟳) detects vertical 2-line stacked SRCL / 13050 directly without switching orientation
      await pageD.evaluate(() => { window.__e2eSpine = { lines: ['SRCL', '13050'], vertical: true }; });
      await pageD.waitForFunction(() => (document.getElementById('scannerManualInput')?.value || '') === 'SRCL-13050', { timeout: 25000 });
      await pageD.waitForSelector('#scannerResumeScanBtn:not(.hidden)');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Spine OCR Album'), { timeout: 10000 });
      assert.equal(await pageD.textContent('#scannerCodePill'), 'SRCL-13050');
      assert.ok((await pageD.textContent('#scannerSpineLiveText')).includes('Paused'));
      // Tapping Edit on Spotlight card fills & focuses editable code bar right below viewfinder
      await pageD.click('#scannerHudPrimaryCard [data-scanner-edit-code="SRCL-13050"]');
      assert.equal(await pageD.evaluate(() => document.activeElement?.id), 'scannerManualInput');
      await pageD.waitForSelector('#scannerReticleLabel.hidden', { state: 'attached' });
      const resBox = await pageD.locator('#scannerManualResult').boundingBox();
      const dbgBox = await pageD.locator('#scannerDebugPanel').boundingBox();
      assert.ok(resBox && dbgBox && resBox.y < dbgBox.y, `Expected #scannerManualResult above #scannerDebugPanel (${resBox?.y} vs ${dbgBox?.y})`);
      const spineLiveTxt = await pageD.textContent('#scannerSpineLiveText');
      assert.ok(spineLiveTxt.includes('box') && spineLiveTxt.includes('SRCL'), `Unexpected spine live readout: ${spineLiveTxt}`);
      const spineDebugTxt = await pageD.textContent('#scannerDebugText');
      assert.ok(spineDebugTxt.includes('detMax:') && spineDebugTxt.includes('SRCL'), `Unexpected spine debug text: ${spineDebugTxt}`);
      const dbgCanvasW = await pageD.evaluate(() => document.getElementById('scannerDebugCanvas')?.width || 0);
      assert.ok(dbgCanvasW > 0, `Expected non-zero debug canvas width, got ${dbgCanvasW}`);
      const batchHtmlAfterSpine = await pageD.innerHTML('#scannerBatchList');
      assert.equal(batchHtmlAfterSpine.includes('SRCL-13050') || batchHtmlAfterSpine.includes('Spine OCR Album'), false, 'Spine scans must never auto-enqueue into Batch Queue');
      assert.equal(await pageD.isDisabled('#scannerCommitBatchBtn'), true);
      assert.ok((await pageD.textContent('#scannerCommitBatchBtn')).includes('Add All (0)'));

      // Verify manual orientation cycle: Auto (⟳) -> Horizontal (↔) -> Vertical (↕) -> Auto (⟳)
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '↔');
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '↕');
      await pageD.click('#scannerSpineOrientBtn');
      assert.equal(await pageD.textContent('#scannerSpineOrientBtn'), '⟳');

      // Verify Viewfinder Zoom controls & independent Barcode vs Spine zoom persistence
      assert.equal(await pageD.textContent('#scannerZoomBtn'), '1×');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#scannerZoomBtn');
      assert.equal(await pageD.textContent('#scannerZoomBtn'), '2×');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2×');
      assert.equal(await pageD.inputValue('#scannerZoomSlider'), '2');
      await pageD.click('#scannerZoomInBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2.5×');
      const spineDebugAfterZoom = await pageD.textContent('#scannerDebugText');
      assert.ok(spineDebugAfterZoom.includes('zoom:'), `Expected zoom in debug text: ${spineDebugAfterZoom}`);

      await pageD.evaluate(() => { window.__e2eSpine = null; });
      await pageD.fill('#scannerManualInput', 'CPCA-1004');
      await pageD.click('#scannerManualSubmitBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Breath of Fire III OST'));
      await pageD.click('#scannerResumeScanBtn');
      await pageD.waitForSelector('#scannerResumeScanBtn', { state: 'hidden' });

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal in Spine mode with Zoom & Debug panel');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      await pageD.click('#scannerDebugToggleBtn');
      await pageD.waitForSelector('#scannerDebugPanel', { state: 'hidden' });

      // Switching back to Barcode uses Barcode's independent zoom (1×), then switching back to Spine restores 2.5×
      await pageD.click('#scannerModeBarcodeBtn');
      await pageD.waitForSelector('#scannerSpineOrientBtn', { state: 'hidden' });
      await pageD.waitForSelector('#scannerSpineLiveBar', { state: 'hidden' });
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#scannerModeSpineBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '2.5×');
      await pageD.click('#scannerModeBarcodeBtn');
      assert.equal(await pageD.textContent('#scannerZoomValue'), '1×');
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Stage 3c: Local Cover Photo capture (#releaseFormModal), opt-in MobileCLIP-S0 fp16 Cover Matcher, Sync Index, Snap Match, & Google Lens Fallback
      assert.equal(scannerRequestLog.some((p) => p.includes('mobileclip')), false, 'Cover embedder must not fetch before Cover opt-in');
      await pageD.click('#addReleaseBtn');
      await pageD.waitForSelector('#releaseFormModal.open');
      const coverPngB64 = await pageD.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 256;
        c.height = 256;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#dc2626';
        ctx.fillRect(0, 0, 256, 256);
        ctx.fillStyle = '#06b6d4';
        for (let i = 0; i < 6; i += 2) {
          ctx.fillRect(Math.round((256 * i) / 6), 0, Math.round(256 / 6), 256);
        }
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(128, 128, 256 * 0.28, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#111827';
        ctx.font = 'bold 26px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('VIS01', 128, 128);
        return c.toDataURL('image/png').split(',')[1];
      });
      await pageD.setInputFiles('#rfCoverFileInput', {
        name: 'vis01.png',
        mimeType: 'image/png',
        buffer: Buffer.from(coverPngB64, 'base64')
      });
      await pageD.waitForSelector('#rfCoverPreviewImg:not(.hidden)');
      await pageD.waitForSelector('#rfClearCoverBtn:not(.hidden)');
      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px #releaseFormModal with local cover photo');
      await pageD.setViewportSize({ width: 1280, height: 800 });
      await pageD.fill('#rfArtist', 'E2E Visual Artist');
      await pageD.fill('#rfTitle', 'E2E Visual Cover');
      await pageD.fill('#rfCatNo', 'VIS-001');
      await pageD.click('#saveReleaseFormBtn');
      await pageD.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageD.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('5 releases'));

      await pageD.click('#openScannerBtn');
      await pageD.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD.click('#scannerModeCoverBtn');
      await pageD.waitForSelector('#scannerCoverOptInOverlay:not(.hidden)');
      const coverOptInTxt = await pageD.textContent('#scannerCoverOptInText');
      assert.ok(coverOptInTxt.includes('MB') && coverOptInTxt.includes('SHA-256'), `Unexpected Cover opt-in text: ${coverOptInTxt}`);
      assert.equal(scannerRequestLog.some((p) => p.includes('mobileclip')), false, 'Cover embedder must wait for explicit download confirmation');

      await pageD.click('#scannerEnableCoverBtn');
      await pageD.waitForSelector('#scannerCoverOptInOverlay', { state: 'hidden', timeout: 45000 });
      await pageD.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('Cover Matcher Ready'), { timeout: 45000 });
      assert.equal(scannerRequestLog.some((p) => p.endsWith('mobileclip_s0_vision_fp16.onnx')), true);

      // Build closed-set MobileCLIP index in IndexedDB scanner_cover_index
      await pageD.click('#scannerSyncCoverIndexBtn');
      await pageD.waitForFunction(() => {
        const txt = document.getElementById('scannerCoverIndexSummary')?.textContent || '';
        return txt.includes('indexed') && !txt.startsWith('0 indexed');
      }, { timeout: 45000 });
      const idbCoverCount = await pageD.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('disk_crate_db_v1');
        req.onsuccess = () => {
          const tx = req.result.transaction('scanner_cover_index', 'readonly');
          const cReq = tx.objectStore('scanner_cover_index').count();
          cReq.onsuccess = () => resolve(cReq.result);
          cReq.onerror = () => reject(cReq.error);
        };
        req.onerror = () => reject(req.error);
      }));
      assert.ok(idbCoverCount >= 1, `Expected IndexedDB scanner_cover_index count >= 1, got ${idbCoverCount}`);

      // Snap live camera frame matching VIS-001 -> collapses viewfinder into Retake bar, shows Top-1 ONNX match + Already Owned Spotlight HUD
      await pageD.evaluate(() => { window.__e2eCoverPattern = true; });
      await new Promise((r) => setTimeout(r, 250));
      await pageD.click('#scannerSnapCoverBtn');
      await pageD.waitForSelector('#scannerCoverResultsBox:not(.hidden)', { timeout: 30000 });
      await pageD.waitForSelector('#scannerCoverCollapsedBar:not(.hidden)');
      await pageD.waitForSelector('#scannerViewfinderWrap', { state: 'hidden' });
      const topCandText = await pageD.textContent('#scannerCoverCandList [data-cover-cand-idx="0"]');
      assert.ok(topCandText && topCandText.includes('E2E Visual Cover'), `Expected Top-1 match to be E2E Visual Cover, got: ${topCandText}`);
      await pageD.waitForFunction(() => {
        const html = document.getElementById('scannerHudPrimaryCard')?.innerHTML || '';
        return html.includes('Already Owned') && html.includes('VIS-001');
      });

      await pageD.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageD, 'Mobile 375px Scanner modal in Cover mode with Top-3 & Lens box');
      await pageD.setViewportSize({ width: 1280, height: 800 });

      // Simulate background app switch (Google Lens handoff): camera tracks stay ended & Lens modal/results stay open cleanly
      await pageD.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });
      await pageD.waitForSelector('#scannerModal.open');
      await pageD.waitForSelector('#scannerCoverResultsBox:not(.hidden)');
      await pageD.waitForSelector('#scannerLensInput:not(.hidden)');
      const coverTracksStopped = await pageD.evaluate(() => window.__e2eCamTracks.every((tr) => tr.readyState === 'ended'));
      assert.equal(coverTracksStopped, true, 'Cover review + app switch must leave all camera tracks stopped');

      // Google Lens Paste fallback: bare opaque URL shows hint; MusicBrainz release URL resolves into Spotlight; Retake re-expands viewfinder
      await pageD.fill('#scannerLensInput', 'https://www.amazon.co.jp/dp/B000000001');
      await pageD.click('#scannerLensLookupBtn');
      await pageD.waitForSelector('#scannerLensHint:not(.hidden)');
      await pageD.fill('#scannerLensInput', 'https://musicbrainz.org/release/52605500-0000-4000-8000-000000000005');
      await pageD.click('#scannerLensLookupBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerHudOnlineStatus')?.innerHTML || '').includes('Sol-fa'), { timeout: 10000 });
      await pageD.click('#scannerRetakeCoverBtn');
      await pageD.waitForSelector('#scannerViewfinderWrap:not(.hidden)');
      await pageD.waitForSelector('#scannerCoverCollapsedBar', { state: 'hidden' });

      await pageD.evaluate(() => { window.__e2eCoverPattern = false; });
      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });

      // Engine Manager partial pack deletion (barcode-wasm) -> Back to Scanner returns to Gate; then Wipe removes Cache Storage & cover index
      await pageD.click('#openScannerBtn');
      await pageD.click('#scannerViewManagerBtn');
      await pageD.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD.waitForSelector('[data-scanner-del="catno-ocr"]');
      await pageD.waitForSelector('[data-scanner-del="cover-embed"]');
      await pageD.click('[data-scanner-del="barcode-wasm"]');
      await pageD.waitForSelector('[data-scanner-dl="barcode-wasm"]');
      await pageD.click('#scannerBackToScanBtn');
      await pageD.waitForSelector('#scannerGatePanel:not(.hidden)');

      await pageD.click('#scannerOpenManagerBtn');
      await pageD.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD.click('#scannerWipeBtn');
      await pageD.waitForFunction(() => (document.getElementById('scannerWipeBtn')?.textContent || '').includes('Confirm Wipe'));
      await pageD.click('#scannerWipeBtn');
      await pageD.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Wiped Scanner Engine & Cache'));
      assert.equal(await pageD.evaluate(() => caches.has('disk-crate-scanner-assets-v1')), false);
      const idbWipedCount = await pageD.evaluate(() => new Promise((resolve, reject) => {
        const req = indexedDB.open('disk_crate_db_v1');
        req.onsuccess = () => {
          const tx = req.result.transaction('scanner_cover_index', 'readonly');
          const cReq = tx.objectStore('scanner_cover_index').count();
          cReq.onsuccess = () => resolve(cReq.result);
          cReq.onerror = () => reject(cReq.error);
        };
        req.onerror = () => reject(req.error);
      }));
      assert.equal(idbWipedCount, 0, 'Wipe must clear IndexedDB scanner_cover_index');

      await pageD.click('#closeScannerModalBtn');
      await pageD.waitForSelector('#scannerModal', { state: 'hidden' });
      assert.ok((await pageD.textContent('#progressBadge')).startsWith('5 releases'));
      const cspViolationsD = await pageD.evaluate(() => window.__cspViolations || []);
      assert.deepEqual(cspViolationsD, [], `Unexpected CSP violations in Device D Scanner E2E: ${JSON.stringify(cspViolationsD)}`);
      assert.equal(pageDErrors.length, 0, `Unexpected Device D errors: ${pageDErrors.join('; ')}`);
    } catch (err) {
      console.error('Device D debug:', { url: pageD.url(), errors: pageDErrors });
      throw err;
    } finally {
      await ctxD.close();
    }

    // ── Device D2: Native BarcodeDetector skips barcode-wasm (54 B / 1 pack only), live native decode, Engine Manager Back -> Viewfinder ──
    const ctxD2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxD2, appOrigin, workerBaseUrl, { authCode: 'code_alice' });
    await ctxD2.addInitScript(installFakeBarcodeCamera, { mockNativeBarcodeDetector: true });
    const pageD2 = await ctxD2.newPage();
    const pageD2Errors = [];
    pageD2.on('pageerror', (err) => pageD2Errors.push(err.message));

    try {
      scannerRequestLog.length = 0;
      await pageD2.goto(`${appOrigin}/index.html?mode=collection&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageD2.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageD2.click('#githubAuthBtn');
      await pageD2.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageD2.waitForFunction(() => (document.getElementById('progressBadge')?.textContent || '').startsWith('5 releases'));

      await pageD2.click('#openScannerBtn');
      await pageD2.waitForSelector('#scannerGatePanel:not(.hidden)');
      await pageD2.waitForFunction(() => {
        const txt = document.getElementById('scannerGateSizeText')?.textContent || '';
        return txt.includes('54 B') && txt.includes('1 pack');
      });

      await pageD2.click('#scannerConfirmDownloadBtn');
      await pageD2.waitForSelector('#scannerViewfinderPanel:not(.hidden)');
      await pageD2.waitForFunction(() => (document.getElementById('scannerHudStatus')?.textContent || '').includes('WASM Live (Native)'));
      assert.equal(scannerRequestLog.some((p) => p.endsWith('engine-shell.wasm')), true);
      assert.equal(scannerRequestLog.some((p) => p.includes('barcode-wasm') || p.includes('zxing')), false);

      await pageD2.evaluate(() => { window.__e2eBarcode = '4547366611397'; });
      await pageD2.waitForFunction(() => (document.getElementById('scannerManualResult')?.innerHTML || '').includes('Already Owned'));
      await pageD2.evaluate(() => { window.__e2eBarcode = null; });

      await pageD2.click('#scannerViewManagerBtn');
      await pageD2.waitForSelector('#scannerManagerPanel:not(.hidden)');
      await pageD2.waitForFunction(() => (document.getElementById('scannerCapsText')?.textContent || '').includes('EAN-13 Native: Yes (0 MB)'));
      assert.ok((await pageD2.textContent('#scannerManagerPacksList')).includes('Download (962.0 KB)'));
      await pageD2.click('#scannerBackToScanBtn');
      await pageD2.waitForSelector('#scannerViewfinderPanel:not(.hidden)');

      await pageD2.click('#closeScannerModalBtn');
      await pageD2.waitForSelector('#scannerModal', { state: 'hidden' });
      const cspViolationsD2 = await pageD2.evaluate(() => window.__cspViolations || []);
      assert.deepEqual(cspViolationsD2, [], `Unexpected CSP violations in Device D2 Scanner E2E: ${JSON.stringify(cspViolationsD2)}`);
      assert.equal(pageD2Errors.length, 0, `Unexpected Device D2 errors: ${pageD2Errors.join('; ')}`);
    } catch (err) {
      console.error('Device D2 debug:', { url: pageD2.url(), errors: pageD2Errors });
      throw err;
    } finally {
      await ctxD2.close();
    }

}
