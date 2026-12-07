import assert from 'node:assert/strict';
import {
  attachExternalRoutes,
  installFakeBarcodeCamera,
  assertNoHorizontalOverflow,
  openHeaderTools,
  clickHeaderTool
} from './harness.mjs';

export async function runCollectionAndSheetsE2e(env) {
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

    // Device C: Standalone Google Sheet mode + Bot Email Banner + Write-Back + /api/share + Offline CSV Cache + Search/Filters + Crate Flip Swipe + Backup + Duplicate Sheets + Local CSV + Sign-out
    const stateFlags = { sheetOffline: false, dupSheetOffline: false, mbOffline: false, mbTrackFetchCount: 0 };
    const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
    await attachExternalRoutes(ctxC, appOrigin, workerBaseUrl, {
      authCode: 'code_bob',
      stateFlags,
      dupSheetCsv: e2eDupSheetCsv
    });
    const pageC = await ctxC.newPage();
    const pageCErrors = [];
    let latestShareUrl = null;
    pageC.on('pageerror', (err) => pageCErrors.push(err.message));
    pageC.on('response', async (res) => {
      if (res.url().startsWith(`${workerBaseUrl}/api/state`) && res.status() === 200) {
        try {
          const data = await res.json();
          if (data && data.shareUrl) latestShareUrl = data.shareUrl;
        } catch (err) {}
      }
    });

    try {
      await pageC.goto(appUrlWithSync);
      await pageC.waitForSelector('#sheetSyncBotBanner:not(.hidden)');
      const botBannerText = await pageC.textContent('#sheetSyncBotText');
      assert.ok(botBannerText.includes(saBotEmail), `Expected #sheetSyncBotBanner to show ${saBotEmail}`);
      await assertNoHorizontalOverflow(pageC, 'Device C signed-out desktop with Bot Banner');
      await pageC.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageC, 'Device C signed-out mobile 375px with Bot Banner');
      await pageC.setViewportSize({ width: 1280, height: 800 });

      await pageC.click('#githubAuthBtn');
      await pageC.waitForSelector('#copyAgentLinkBtn:not(.hidden)', { state: 'attached' });
      await pageC.waitForFunction(() => {
        const pill = document.getElementById('syncStatusPill');
        return pill && pill.textContent.includes('@bob') && !pill.textContent.includes('Syncing');
      });

      // Paste standalone Google Sheet /edit URL directly (zero JSON) and load it
      await pageC.fill('#catalogUrlInput', 'https://docs.google.com/spreadsheets/d/e2eSheet01/edit?usp=drivesdk');
      await pageC.click('#loadCatalogUrlBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 3');

      // Switch to 1-Col view to verify Priority + Recommended Shops parsed from CSV render cleanly
      await pageC.click('#viewModeBtn');
      await pageC.waitForFunction(() => document.getElementById('albumGrid')?.textContent.includes('Mandarake Grandchaos'));

      // Check off CPCA-1004 -> waits for Synced -> verifies Service Account Sheet write-back + SQLite stripped sheetSync
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 3');
      await pageC.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));

      assert.ok(sheetBatchUpdates.length >= 1, 'Expected Worker to batchUpdate Google Sheet Column A');
      assert.deepEqual(sheetBatchUpdates[sheetBatchUpdates.length - 1].data, [{ range: 'A3', values: [['TRUE']] }]);
      const bobRow = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
      assert.equal(bobRow.length, 1);
      assert.equal(JSON.parse(bobRow[0].state_json).sheetSync, undefined);

      // Click Agent Link & fetch /api/share/<token>?format=markdown from external origin without GitHub credentials
      await clickHeaderTool(pageC, '#copyAgentLinkBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Copied semi-private Agent status link'));
      assert.ok(latestShareUrl, 'Expected shareUrl from /api/state response');

      const shareMdRes = await fetch(`${latestShareUrl}?format=markdown`, { headers: { Origin: 'https://agent.example' } });
      assert.equal(shareMdRes.status, 200);
      assert.equal(shareMdRes.headers.get('access-control-allow-origin'), '*');
      const shareMd = await shareMdRes.text();
      assert.ok(shareMd.includes('# Disk Crate Live Status (@bob)'));
      assert.ok(shareMd.includes('`sheet-cpca-1004`'));

      // Search, clear, category pills, hunting-only toggle, and empty state reset
      await pageC.fill('#searchInput', 'Sol-fa');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('1 of 3'));
      await pageC.click('#clearSearchBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));
      await pageC.click('[data-action="set-cat"][data-cat="J-Rock / J-Pop"]');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('1 of 3'));
      await pageC.click('[data-action="set-cat"][data-cat="All"]');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));
      await pageC.click('#huntingOnlyBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 2 physical'));
      await pageC.fill('#searchInput', 'zzzz-no-match');
      await pageC.waitForSelector('#emptyState:not(.hidden)');
      await pageC.click('#resetFiltersBtn');
      await pageC.waitForSelector('#emptyState', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));

      // Mobile Crate Flip touch swipe scoping (cover area only, touch-action: pan-y), cleaned Jacket Search URL, & iTunes cover verification
      await pageC.setViewportSize({ width: 375, height: 812 });
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '1 / 4');

      const coverTouchAction = await pageC.evaluate(() => getComputedStyle(document.getElementById('lbCoverFrame')).touchAction);
      assert.equal(coverTouchAction, 'pan-y');

      const item1Href = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(item1Href.includes('CPCA-1004 Capcom Breath of Fire III Original Soundtrack 通常盤 CD'));
      assert.equal(item1Href.includes('2-CD Set'), false);

      async function dispatchRealTouchSwipe(selector, dx, dy) {
        await pageC.evaluate(({ sel, deltaX, deltaY }) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('Missing element for touch swipe: ' + sel);
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const rect = el.getBoundingClientRect();
          const startX = rect.left + rect.width / 2;
          const startY = rect.top + rect.height / 2;
          const endX = startX + deltaX;
          const endY = startY + deltaY;
          const tStart = new Touch({
            identifier: 1,
            target: el,
            clientX: startX,
            clientY: startY,
            screenX: startX,
            screenY: startY,
            pageX: startX,
            pageY: startY
          });
          el.dispatchEvent(new TouchEvent('touchstart', {
            bubbles: true,
            cancelable: true,
            composed: true,
            touches: [tStart],
            targetTouches: [tStart],
            changedTouches: [tStart]
          }));
          const tEnd = new Touch({
            identifier: 1,
            target: el,
            clientX: endX,
            clientY: endY,
            screenX: endX,
            screenY: endY,
            pageX: endX,
            pageY: endY
          });
          el.dispatchEvent(new TouchEvent('touchend', {
            bubbles: true,
            cancelable: true,
            composed: true,
            touches: [],
            targetTouches: [],
            changedTouches: [tEnd]
          }));
        }, { sel: selector, deltaX: dx, deltaY: dy });
      }

      // Swiping horizontally outside cover (#lbFiling in .lb-details) must NOT flip Crate Flip
      await dispatchRealTouchSwipe('#lbFiling', -100, 0);
      assert.equal(await pageC.textContent('#lbCounter'), '1 / 4');

      // Vertical scroll gesture inside cover area (#lbArtBox) must NOT flip Crate Flip
      await dispatchRealTouchSwipe('#lbArtBox', -60, 140);
      assert.equal(await pageC.textContent('#lbCounter'), '1 / 4');

      // Horizontal swipe on #lbArtBox bubbles cleanly to #lbCoverFrame -> advances to yama (2 / 4) & resolves mocked iTunes SVG cover
      await dispatchRealTouchSwipe('#lbArtBox', -100, 4);
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '2 / 4');
      await pageC.waitForSelector('#lbArtBox img[src="https://custom.e2e.example/itunes-600x600bb.svg"]');
      const item2Href = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(item2Href.includes('SRCL-12539 yama slash 通常盤 CD'));
      assert.equal(item2Href.includes('Gundam'), false);

      // Horizontal swipe right on #lbArtBox returns to 1 / 4
      await dispatchRealTouchSwipe('#lbArtBox', 100, -4);
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '1 / 4');

      // Lazy Track List fetch on 375px mobile viewport + horizontal overflow assertion
      await pageC.click('#lbTracksToggleBtn');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'MusicBrainz · CPCA-1004');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('lbTracksList')?.innerHTML || '';
        return html.includes("Ryu's Theme") && html.includes('Disc 2 · CD') && html.includes('Bonus Disk Track');
      });
      const mobileTracksOverflow = await pageC.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(mobileTracksOverflow, false, 'Mobile 375px Crate Flip with expanded tracks must not overflow horizontally');

      // Wrap backwards to digital-only Hanatan (4 / 4) and verify digital Jacket Search string
      await pageC.click('#lbPrevBtn');
      await pageC.waitForFunction(() => document.getElementById('lbCounter')?.textContent === '4 / 4');
      const digHref = await pageC.evaluate(() => decodeURIComponent(document.getElementById('lbGoogleSearchLink')?.href || ''));
      assert.ok(digHref.includes('Hanatan gradation ジャケット'));
      assert.equal(digHref.includes('通常盤 CD'), false);

      await pageC.click('#closeLightboxBtn');
      await pageC.waitForSelector('#lightboxModal', { state: 'hidden' });
      await pageC.setViewportSize({ width: 1280, height: 800 });

      // Backup & Restore modal download, import, Undo toast, re-import + SQLite sync
      await clickHeaderTool(pageC, '#backupBtn');
      await pageC.waitForSelector('#backupModal.open');
      const [huntDownload] = await Promise.all([
        pageC.waitForEvent('download'),
        pageC.click('#downloadBackupBtn')
      ]);
      assert.equal(huntDownload.suggestedFilename(), 'hunt-backup.json');
      const huntDlStream = await huntDownload.createReadStream();
      const huntDlChunks = [];
      for await (const chunk of huntDlStream) huntDlChunks.push(chunk);
      const huntDlJson = JSON.parse(Buffer.concat(huntDlChunks).toString('utf8'));
      assert.equal(huntDlJson.checklist['sheet-cpca-1004'], true);

      const backupPayload = JSON.parse(await pageC.inputValue('#backupTextarea'));
      assert.equal(backupPayload.checklist['sheet-cpca-1004'], true);
      backupPayload.checklist['sheet-kscl-737'] = true;
      await pageC.fill('#backupTextarea', JSON.stringify(backupPayload));
      await pageC.click('#importBackupBtn');
      await pageC.waitForSelector('#backupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 / 3');
      await pageC.waitForSelector('#toastActionBtn:not(.hidden)');
      await pageC.click('#toastActionBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 3');

      await clickHeaderTool(pageC, '#backupBtn');
      await pageC.waitForSelector('#backupModal.open');
      await pageC.fill('#backupTextarea', JSON.stringify(backupPayload));
      await pageC.click('#importBackupBtn');
      await pageC.waitForSelector('#backupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 / 3');
      const backupDeadline = Date.now() + 4500;
      let syncedBackupKscl = false;
      while (Date.now() < backupDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          const hasKscl = Object.values(parsed.catalogs || {}).some((c) => c && c.checklist && c.checklist['sheet-kscl-737']);
          if (hasKscl) {
            syncedBackupKscl = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedBackupKscl, true, 'Expected Backup import to sync sheet-kscl-737 to SQLite');

      // Flip Google Sheet + MusicBrainz offline and reload Chromium -> restores offline CSV cache + real IndexedDB tracklist without refetching
      stateFlags.sheetOffline = true;
      stateFlags.mbOffline = true;
      const mbFetchesBeforeReload = stateFlags.mbTrackFetchCount;
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 / 3');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Loaded cached Google Sheet (offline)'));

      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'MusicBrainz · CPCA-1004');
      await pageC.waitForFunction(() => (document.getElementById('lbTracksList')?.innerHTML || '').includes("Ryu's Theme"));
      assert.equal(stateFlags.mbTrackFetchCount, mbFetchesBeforeReload, 'Offline reload must restore tracks from IndexedDB without network fetch');

      // Manual paste override -> Custom badge, IndexedDB persistence, & #searchInput track search match chip
      await pageC.click('#lbEditTracksBtn');
      await pageC.waitForSelector('#lbTrackEditorDrawer:not(.hidden)');
      await pageC.fill('#lbTrackEditorInput', '1. Custom E2E Track (3:33)\n2. Hidden B-Side Track (4:44)');
      await pageC.waitForFunction(() => document.getElementById('lbTrackEditorPreview')?.textContent === '2 tracks');
      await pageC.click('#saveManualTracksBtn');
      await pageC.waitForFunction(() => document.getElementById('lbTrackSourceBadge')?.textContent === 'Custom');
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForSelector('#lightboxModal', { state: 'hidden' });

      await pageC.fill('#searchInput', 'Hidden B-Side Track');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 1'));
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('Hidden B-Side Track'));
      await pageC.click('#clearSearchBtn');
      await pageC.waitForFunction(() => document.getElementById('visibleCountText')?.textContent.includes('Showing 3 physical'));

      // Load duplicate Google Sheet e2eDupSheet -> auto-deduplicates 3 rows into 2 physical items & reconciles duplicate rows
      await clickHeaderTool(pageC, '#openCatalogLoaderBtn');
      await pageC.waitForSelector('#catalogLoaderScreen:not(.hidden)');
      await pageC.fill('#catalogUrlInput', 'https://docs.google.com/spreadsheets/d/e2eDupSheet/edit');
      await pageC.click('#loadCatalogUrlBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Merged 1 duplicate row (CPCA-1004)'));

      async function waitForDupBatchUpdateCount(minLen) {
        const dl = Date.now() + 4500;
        while (Date.now() < dl) {
          if (dupSheetBatchUpdates.length >= minLen) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for dupSheetBatchUpdates >= ${minLen} (got ${dupSheetBatchUpdates.length})`);
      }

      await waitForDupBatchUpdateCount(1);
      assert.equal(dupSheetRows[1][0], 'TRUE');
      assert.equal(dupSheetRows[2][0], 'TRUE');

      const beforeUncheck = dupSheetBatchUpdates.length;
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 2');
      await waitForDupBatchUpdateCount(beforeUncheck + 1);
      assert.deepEqual(dupSheetBatchUpdates[dupSheetBatchUpdates.length - 1].data, [
        { range: 'A2', values: [['FALSE']] },
        { range: 'A3', values: [['FALSE']] }
      ]);

      const beforeRecheck = dupSheetBatchUpdates.length;
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-cpca-1004"]');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await waitForDupBatchUpdateCount(beforeRecheck + 1);
      assert.deepEqual(dupSheetBatchUpdates[dupSheetBatchUpdates.length - 1].data, [
        { range: 'A2', values: [['TRUE']] },
        { range: 'A3', values: [['TRUE']] }
      ]);

      const dupShareMd = await (await fetch(`${latestShareUrl}?format=markdown`, { headers: { Origin: 'https://agent.example' } })).text();
      assert.ok(dupShareMd.includes('`sheet-cpca-1004`'));
      assert.equal(dupShareMd.includes('sheet-cpca-1004-2'), false);

      stateFlags.dupSheetOffline = true;
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => {
        const msg = document.getElementById('toast')?.textContent || '';
        return msg.includes('Loaded cached Google Sheet (offline)') && msg.includes('Merged 1 duplicate row (CPCA-1004)');
      });

      // ── Phase 2 Collection Mode, MB Lookup, Cross-Ref, Graduation, Custom Cover Keepalive, Merge, Quick Filters & Tombstones ──
      await pageC.click('#modeCollectionBtn');
      await pageC.waitForSelector('#addReleaseBtn:not(.hidden)');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 releases · 0 tracks');

      // MusicBrainz release lookup inside #releaseFormModal -> applies candidate catNo & tracks, then cancels cleanly
      stateFlags.mbOffline = false;
      await pageC.click('#addReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#releaseLookupInput', 'CPCA-1004');
      await pageC.click('#releaseLookupBtn');
      await pageC.waitForSelector('.lookup-cand-btn[data-lookup-idx="0"]');
      await pageC.click('.lookup-cand-btn[data-lookup-idx="0"]');
      assert.equal(await pageC.inputValue('#rfCatNo'), 'CPCA-1004');
      assert.ok((await pageC.inputValue('#rfTracksInput')).includes("Ryu's Theme"));
      await pageC.click('#cancelReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      stateFlags.mbOffline = true;

      await pageC.click('#addReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#rfArtist', 'E2E Artist');
      await pageC.fill('#rfTitle', 'E2E Collection Disc');
      await pageC.fill('#rfCatNo', 'E2E-1001');
      await pageC.fill('#rfCategory', 'Game');
      await pageC.fill('#rfNotes', 'Initial E2E copy');
      await pageC.fill('#rfTracksInput', '1. Custom E2E Track (3:33)\n2. Hidden B-Side Track (4:44)');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 release · 2 tracks');

      const ownedSyncDeadline = Date.now() + 4500;
      let syncedOwnedAdd = false;
      while (Date.now() < ownedSyncDeadline) {
        const rows = db.queryRaw("SELECT release_id, data_json, deleted_at FROM owned_releases WHERE github_id = '2002' AND release_id = 'own-e2e-1001'");
        if (rows.length === 1 && rows[0].deleted_at === null && JSON.parse(rows[0].data_json).catNo === 'E2E-1001') {
          syncedOwnedAdd = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(syncedOwnedAdd, true, 'Expected Collection release E2E-1001 to sync to SQLite owned_releases');

      // Verify auto-sync created 'Owned Collection' (#gid=88) 2nd tab on active Hunt Sheet e2eDupSheet without overwriting Sheet1
      const dupAutoSheetDeadline = Date.now() + 4500;
      while (Date.now() < dupAutoSheetDeadline && e2eDupOwnedSheetWrites.length === 0) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(e2eDupOwnedSheetWrites.length >= 1, 'Expected Collection add to auto-sync to 2nd tab of Hunt Sheet');
      assert.ok(e2eDupOwnedSheetWrites[0].path.includes('Owned Collection'));
      assert.equal(e2eDupOwnedSheetWrites[0].body.values.length, 2);
      assert.equal(e2eDupOwnedSheetWrites[0].body.values[0].length, 11);
      assert.equal(dupSheetTabs.length, 2);

      // Switch to Hunt mode -> verify Tracks Owned overlap badge renders from shared manual tracklist + graduate CPCA-1004
      await pageC.click('#modeHuntBtn');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('Tracks Owned: 2/2'));
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.waitForFunction(() => (document.getElementById('lbOwnedCrossRefBox')?.innerHTML || '').includes('E2E-1001'));
      await pageC.click('#lbGraduateBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('✓ Owned'));

      // Switch to Collection -> reload page with ?mode=collection (offline IndexedDB restore) & assert zero 375px mobile overflow
      await pageC.click('#modeCollectionBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.reload({ waitUntil: 'domcontentloaded' });
      await pageC.waitForSelector('#addReleaseBtn:not(.hidden)');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('E2E-1001'));

      await pageC.setViewportSize({ width: 375, height: 812 });
      const colMobileOverflow = await pageC.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(colMobileOverflow, false, 'Mobile 375px Collection mode must not overflow horizontally');
      await pageC.setViewportSize({ width: 1280, height: 800 });

      // Add custom cover in Collection Crate Flip -> flush immediately via visibilitychange keepalive -> verify SQLite + /api/share?include=collection stripping
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.click('#lbToggleCustomBtn');
      await pageC.fill('#customCoverInput', 'https://custom.e2e.example/owned-cover.svg');
      await pageC.selectOption('#customCoverLabel', { index: 0 });
      await pageC.click('#saveCustomCoverBtn');
      await pageC.click('#closeLightboxBtn');
      await pageC.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Pending...'));

      await pageC.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });

      const coverSyncDeadline = Date.now() + 1200;
      let syncedCustomCover = false;
      while (Date.now() < coverSyncDeadline) {
        const rows = db.queryRaw("SELECT data_json FROM owned_releases WHERE github_id = '2002'");
        if (rows.some((r) => (r.data_json || '').includes('owned-cover.svg'))) {
          syncedCustomCover = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(syncedCustomCover, true, 'Expected Collection custom cover keepalive flush within 1200ms');

      const shareWithColJson = await (
        await fetch(`${latestShareUrl}?include=collection`, { headers: { Origin: 'https://agent.example' } })
      ).json();
      assert.equal(shareWithColJson.collection.count, 2);
      assert.equal(shareWithColJson.collection.items.some((it) => it.catNo === 'E2E-1001'), true);
      assert.equal(JSON.stringify(shareWithColJson).includes('owned-cover.svg'), false);

      // Backup Modal: Copy Collection Agent Link + JSON Merge import (adds trackless/noteless E2E-MRG-1 -> 3 releases)
      await clickHeaderTool(pageC, '#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');
      await pageC.click('#copyCollectionAgentLinkBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Copied Agent Collection status link'));
      await pageC.fill(
        '#collectionBackupTextarea',
        JSON.stringify({
          schemaVersion: 1,
          items: [{ id: 'own-e2e-mrg-1', artist: 'Merge Artist', title: 'Merge Album', category: 'Rock', catNo: 'E2E-MRG-1' }]
        })
      );
      await pageC.click('#importCollectionMergeBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('3 releases'));

      // Exercise Collection Quick Filters (#collectionQuickFilters)
      await pageC.click('#collectionQuickFilters [data-filter="missing-tracks"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-MRG-1') && !html.includes('E2E-1001');
      });
      await pageC.click('#collectionQuickFilters [data-filter="has-notes"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && !html.includes('E2E-MRG-1');
      });
      await pageC.click('#collectionQuickFilters [data-filter="has-tracks"]');
      await pageC.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && !html.includes('E2E-MRG-1');
      });
      await pageC.click('#collectionQuickFilters [data-filter="all"]');
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('E2E-MRG-1'));

      // Edit first release & soft-delete active release -> verify tombstone synced to SQLite
      await pageC.click('#openCrateFlipBtn');
      await pageC.waitForSelector('#lightboxModal.open');
      await pageC.click('#lbEditReleaseBtn');
      await pageC.waitForSelector('#releaseFormModal.open');
      await pageC.fill('#rfNotes', 'Edited E2E note');
      await pageC.click('#saveReleaseFormBtn');
      await pageC.waitForSelector('#releaseFormModal', { state: 'hidden' });
      assert.ok((await pageC.textContent('#lbCatalogText')).includes('CPCA-1004'));
      await pageC.click('#lbDeleteReleaseBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.waitForSelector('#toastActionBtn:not(.hidden)');
      await pageC.click('#toastActionBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('3 releases'));
      await pageC.click('#lbDeleteReleaseBtn');
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent.startsWith('2 releases'));
      await pageC.click('#closeLightboxBtn');

      const delDeadline = Date.now() + 4500;
      let sawTombstone = false;
      while (Date.now() < delDeadline) {
        const rows = db.queryRaw("SELECT deleted_at FROM owned_releases WHERE github_id = '2002' AND deleted_at IS NOT NULL");
        if (rows.length === 1) {
          sawTombstone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(sawTombstone, true, 'Expected Collection soft-delete to persist deleted_at tombstone in SQLite');

      await pageC.click('#modeHuntBtn');
      await pageC.waitForSelector('#openCatalogLoaderBtn:not(.hidden)', { state: 'attached' });

      // Batch Graduate (#batchGraduateBtn) on checked un-owned Hunt items sheet-cpca-1004 (soft-deleted earlier) and sheet-kscl-737
      await pageC.click('.check-btn[data-action="toggle-acq"][data-id="sheet-kscl-737"]');
      await pageC.waitForSelector('#batchGraduateBtn:not(.hidden)');
      assert.equal(await pageC.textContent('#batchGraduateBtn'), 'Move Found to Collection (2)');
      await pageC.click('#batchGraduateBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Added 2 releases to Owned Collection'));
      await pageC.waitForSelector('#batchGraduateBtn', { state: 'hidden' });
      await pageC.waitForFunction(() => (document.getElementById('albumGrid')?.innerHTML || '').includes('✓ Owned'));

      // Gap 4: Collection Backup Download + real <input type="file"> Replace All + Owned Sheet two-way push
      await pageC.click('#modeCollectionBtn');
      await clickHeaderTool(pageC, '#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');

      await pageC.click('#downloadCollectionJsonBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Downloaded owned-collection.json'));

      const replacePayload = {
        schemaVersion: 1,
        items: [
          {
            id: 'own-e2e-1001',
            artist: 'E2E Artist',
            title: 'E2E Collection Disc',
            category: 'Game',
            catNo: 'E2E-1001',
            tracks: [
              { disc: 1, mediaType: 'CD', number: 1, title: 'Custom E2E Track' },
              { disc: 1, mediaType: 'CD', number: 2, title: 'Hidden B-Side Track' }
            ],
            trackSource: 'manual',
            customCovers: { variants: [{ url: 'https://custom.e2e.example/owned-cover.svg', label: 'Custom', source: 'custom' }], selectedIndex: 0 },
            selectedVariant: { url: 'https://custom.e2e.example/owned-cover.svg', label: 'Custom', selectedIndex: 0 }
          },
          {
            id: 'own-e2e-repl-2',
            artist: 'Replace Artist',
            title: 'Replaced Album',
            category: 'Anime',
            catNo: 'E2E-REPL-2'
          }
        ]
      };
      await pageC.setInputFiles('#collectionJsonFileInput', {
        name: 'collection-replace.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(replacePayload), 'utf8')
      });
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Loaded collection-replace.json'));
      await pageC.click('#importCollectionReplaceBtn');
      await pageC.waitForFunction(() => (document.getElementById('importCollectionReplaceBtn')?.textContent || '').includes('Confirm Replace'));
      await pageC.click('#importCollectionReplaceBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');

      const replaceDeadline = Date.now() + 4500;
      let replaceSynced = false;
      while (Date.now() < replaceDeadline) {
        const rows = db.queryRaw("SELECT release_id, deleted_at FROM owned_releases WHERE github_id = '2002'");
        const activeIds = rows.filter((r) => r.deleted_at === null).map((r) => r.release_id);
        const mrgRow = rows.find((r) => r.release_id === 'own-e2e-mrg-1');
        if (activeIds.includes('own-e2e-1001') && activeIds.includes('own-e2e-repl-2') && mrgRow && mrgRow.deleted_at !== null) {
          replaceSynced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(replaceSynced, true, 'Expected Replace All import to persist active releases and tombstones in SQLite');

      await clickHeaderTool(pageC, '#collectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal.open');
      await pageC.waitForSelector('#ownedSheetBotBanner:not(.hidden)');
      assert.ok((await pageC.textContent('#ownedSheetBotBanner')).includes(saBotEmail));
      await pageC.fill('#ownedSheetUrlInput', 'https://docs.google.com/spreadsheets/d/e2eOwnedSheet/edit#gid=77');
      await pageC.click('#pushOwnedSheetBtn');
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Synced 2 owned row(s) to Google Sheet'));
      assert.ok(e2eOwnedSheetWrites.length >= 1, 'Expected Owned Google Sheet write');
      assert.equal(e2eOwnedSheetWrites[e2eOwnedSheetWrites.length - 1].body.values.length, 3);
      assert.equal(e2eOwnedSheetWrites.length > 0 && e2eOwnedSheetWrites[e2eOwnedSheetWrites.length - 1].body.values[0].length, 11);
      const userStateDeadline = Date.now() + 3000;
      let syncedOwnedUrlToD1 = false;
      while (Date.now() < userStateDeadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '2002'");
        if (rows[0] && (rows[0].state_json || '').includes('e2eOwnedSheet/edit#gid=77')) {
          syncedOwnedUrlToD1 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(syncedOwnedUrlToD1, true, 'Expected ownedSheetUrl preference to sync to Cloudflare D1 user_state');
      await pageC.click('#closeCollectionBackupBtn');
      await pageC.waitForSelector('#collectionBackupModal', { state: 'hidden' });

      await pageC.click('#modeHuntBtn');
      await pageC.waitForSelector('#openCatalogLoaderBtn:not(.hidden)', { state: 'attached' });

      // Local .csv upload via real <input type="file"> + Sign-out keeps local progress
      await clickHeaderTool(pageC, '#openCatalogLoaderBtn');
      await pageC.waitForSelector('#catalogLoaderScreen:not(.hidden)');
      await pageC.setInputFiles('#catalogFileInput', {
        name: 'local-dup.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(e2eDupSheetCsv, 'utf8')
      });
      await pageC.waitForSelector('#catalogLoaderScreen', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 2');
      await pageC.waitForFunction(() => {
        const msg = document.getElementById('toast')?.textContent || '';
        return msg.includes('Loaded local CSV: local-dup.csv') && msg.includes('Merged 1 duplicate row (CPCA-1004)');
      });

      await pageC.click('#githubSignOutBtn');
      await pageC.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageC.waitForSelector('#copyAgentLinkBtn', { state: 'hidden' });
      await pageC.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Signed out of cloud sync'));
      assert.equal(await pageC.textContent('#progressBadge'), '1 / 2');
      assert.equal(pageCErrors.length, 0, `Unexpected Device C errors: ${pageCErrors.join('; ')}`);
    } catch (err) {
      console.error('Device C debug:', { url: pageC.url(), errors: pageCErrors });
      throw err;
    } finally {
      await ctxC.close();
    }

    // ── Gap 2: Device C2 clean Chromium context at 375x812 signs in as @bob -> converges Owned Collection & offline reload ──
    const ctxC2 = await browser.newContext({ viewport: { width: 375, height: 812 } });
    await attachExternalRoutes(ctxC2, appOrigin, workerBaseUrl, { authCode: 'code_bob' });
    const pageC2 = await ctxC2.newPage();
    const pageC2Errors = [];
    pageC2.on('pageerror', (err) => pageC2Errors.push(err.message));

    try {
      await pageC2.goto(`${appOrigin}/index.html?mode=collection&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageC2.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageC2.click('#githubAuthBtn');
      await pageC2.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
      await pageC2.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');
      await pageC2.waitForSelector('#collectionStatsBar:not(.hidden)');
      const statsTextC2 = await pageC2.textContent('#collectionStatsBar');
      assert.ok(statsTextC2 && statsTextC2.includes('Tracks:'), `Expected Tracks chip in #collectionStatsBar, got: ${statsTextC2}`);
      await pageC2.waitForFunction(() => {
        const html = document.getElementById('albumGrid')?.innerHTML || '';
        return html.includes('E2E-1001') && html.includes('E2E-REPL-2') && !html.includes('E2E-MRG-1');
      });
      await pageC2.waitForSelector('img[src="https://custom.e2e.example/owned-cover.svg"]');
      await openHeaderTools(pageC2);
      await assertNoHorizontalOverflow(pageC2, 'Device C2 mobile Tools menu open');
      await clickHeaderTool(pageC2, '#collectionBackupBtn');
      await pageC2.waitForSelector('#collectionBackupModal.open');
      assert.equal(await pageC2.inputValue('#ownedSheetUrlInput'), 'https://docs.google.com/spreadsheets/d/e2eOwnedSheet/edit#gid=77');
      assert.equal(await pageC2.isChecked('#ownedSheetAutoSyncCheckbox'), true);

      // Export Collection CSV download + backdrop click dismissal
      const [csvDownload] = await Promise.all([
        pageC2.waitForEvent('download'),
        pageC2.click('#downloadCollectionCsvBtn')
      ]);
      assert.equal(csvDownload.suggestedFilename(), 'owned-collection.csv');
      const csvStream = await csvDownload.createReadStream();
      const csvChunks = [];
      for await (const chunk of csvStream) csvChunks.push(chunk);
      const csvDownloadedText = Buffer.concat(csvChunks).toString('utf8');
      assert.ok(csvDownloadedText.startsWith('Catalog Number,Edition,Category,Artist,Title,'), `Unexpected CSV header: ${csvDownloadedText.slice(0, 80)}`);
      assert.ok(csvDownloadedText.includes('E2E-1001'), 'Expected E2E-1001 inside owned-collection.csv');

      await pageC2.mouse.click(8, 8);
      await pageC2.waitForSelector('#collectionBackupModal', { state: 'hidden' });
      await assertNoHorizontalOverflow(pageC2, 'Device C2 multi-device Collection mobile 375px');

      // Block Worker network requests & reload -> restores converged Collection cleanly from Chromium IndexedDB offline
      await ctxC2.route((url) => url.origin === workerBaseUrl, (route) => route.abort('failed'));
      await pageC2.reload({ waitUntil: 'domcontentloaded' });
      await pageC2.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '2 releases · 2 tracks');
      await pageC2.waitForSelector('img[src="https://custom.e2e.example/owned-cover.svg"]');
      const cspViolationsC2 = await pageC2.evaluate(() => window.__cspViolations || []);
      assert.deepEqual(cspViolationsC2, [], `Unexpected CSP violations in Device C2: ${JSON.stringify(cspViolationsC2)}`);
      assert.equal(pageC2Errors.length, 0, `Unexpected Device C2 errors: ${pageC2Errors.join('; ')}`);
    } catch (err) {
      console.error('Device C2 debug:', { url: pageC2.url(), errors: pageC2Errors });
      throw err;
    } finally {
      await ctxC2.close();
    }

}
