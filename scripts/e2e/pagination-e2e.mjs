import assert from 'node:assert/strict';
import {
  attachExternalRoutes,
  installFakeBarcodeCamera,
  assertNoHorizontalOverflow,
  clickHeaderTool
} from './harness.mjs';

export async function runPaginationE2e(env) {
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

    // ── Device E: Hunt & Collection Numbered Pagination, Per-Page Persistence, Crate Flip Sync, Independent Mode Pages, & Mobile 375px ──
    const ctxE = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxE, appOrigin, workerBaseUrl, { authCode: 'code_alice' });
    const pageE = await ctxE.newPage();
    const pageEErrors = [];
    pageE.on('pageerror', (err) => pageEErrors.push(err.message));

    try {
      await pageE.goto(`${appOrigin}/index.html?catalog=${encodeURIComponent('https://custom.e2e.example/paged-catalog.json')}&syncApi=${encodeURIComponent(workerBaseUrl)}`);
      await pageE.waitForSelector('#pagerTopBar:not(.hidden)');
      await pageE.waitForSelector('#pagerBottomBar:not(.hidden)');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–30 of 65');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 3');
      assert.equal(await pageE.locator('#albumGrid .cd-card').count(), 30);
      assert.equal(await pageE.locator('#digitalGrid .cd-card').count(), 2);

      const bottomPagerBox = await pageE.locator('#pagerBottomBar').boundingBox();
      const digSectionBox = await pageE.locator('#digitalOnlySection').boundingBox();
      assert.ok(
        bottomPagerBox && digSectionBox && bottomPagerBox.y + bottomPagerBox.height <= digSectionBox.y,
        `Expected #digitalOnlySection below #pagerBottomBar (${bottomPagerBox?.y} vs ${digSectionBox?.y})`
      );

      // Navigate Hunt to Page 2 -> open Crate Flip from Page 2 -> #lbPrevBtn syncs back to Page 1
      await pageE.click('#pagerBottomBar [data-page="2"]');
      assert.equal(await pageE.textContent('#pagerTopRange'), '31–60 of 65');
      const pg2Html = await pageE.innerHTML('#albumGrid');
      assert.ok(pg2Html.includes('PG-031'));
      assert.equal(pg2Html.includes('PG-001'), false);

      await pageE.click('#openCrateFlipBtn');
      await pageE.waitForSelector('#lightboxModal.open');
      assert.equal(await pageE.textContent('#lbCounter'), '31 / 67');
      await pageE.click('#lbPrevBtn');
      assert.equal(await pageE.textContent('#lbCounter'), '30 / 67');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–30 of 65');
      await pageE.click('#closeLightboxBtn');
      await pageE.waitForSelector('#lightboxModal', { state: 'hidden' });

      // Set Per page -> 20 & advance Hunt to Page 2 (21–40 of 65)
      await pageE.selectOption('#pageSizeSelect', '20');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 65');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 4');
      await pageE.click('#pagerBottomBar [data-page="2"]');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 65');

      // Switch to Collection & import 45 owned releases -> independent Page 1 -> Page 2
      await pageE.click('#modeCollectionBtn');
      await clickHeaderTool(pageE, '#collectionBackupBtn');
      await pageE.waitForSelector('#collectionBackupModal.open');
      const colImportItems = Array.from({ length: 45 }, (_, idx) => {
        const code = String(idx + 1).padStart(2, '0');
        return {
          id: `own-pg-${code}`,
          artist: `Owned Paged Artist ${code}`,
          title: `Owned Paged Album ${code}`,
          category: idx < 25 ? 'Game' : 'Anime',
          catNo: `OWN-PG-${code}`,
          purchasePrice: `¥${(46 - (idx + 1)) * 100}`,
          createdAt: 1700000000000 + (idx + 1) * 1000
        };
      });
      await pageE.fill('#collectionBackupTextarea', JSON.stringify({ schemaVersion: 1, items: colImportItems }));
      await pageE.click('#importCollectionMergeBtn');
      await pageE.waitForSelector('#collectionBackupModal', { state: 'hidden' });

      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 45');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '1 / 3');
      await pageE.click('#pagerTopNextBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 45');
      assert.equal(await pageE.textContent('#pagerTopPageText'), '2 / 3');

      // Independent mode pages: switching back to Hunt keeps Page 2 (21–40 of 65), returning to Collection keeps Page 2 (21–40 of 45)
      await pageE.click('#modeHuntBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 65');
      await pageE.click('#modeCollectionBtn');
      assert.equal(await pageE.textContent('#pagerTopRange'), '21–40 of 45');

      // Reload persists Per page = 20 in Collection mode & verify Sort selector in both modes
      await pageE.reload({ waitUntil: 'domcontentloaded' });
      await pageE.waitForSelector('#pagerTopBar:not(.hidden)');
      assert.equal(await pageE.inputValue('#pageSizeSelect'), '20');
      assert.equal(await pageE.textContent('#pagerTopRange'), '1–20 of 45');

      await pageE.selectOption('#sortSelect', 'price-asc');
      const priceSortedFirst = await pageE.locator('#albumGrid .cd-card').first().textContent();
      assert.ok(priceSortedFirst && priceSortedFirst.includes('OWN-PG-45'), `Expected OWN-PG-45 first on price-asc, got: ${priceSortedFirst}`);
      assert.equal(priceSortedFirst.includes('OWN-PG-01'), false);

      await pageE.selectOption('#sortSelect', 'recent');
      const recentSortedFirst = await pageE.locator('#albumGrid .cd-card').first().textContent();
      assert.ok(recentSortedFirst && recentSortedFirst.includes('OWN-PG-45'), `Expected OWN-PG-45 first on recent, got: ${recentSortedFirst}`);

      await pageE.selectOption('#sortSelect', 'price-asc');

      await pageE.click('#modeHuntBtn');
      await pageE.selectOption('#sortSelect', 'priority');
      assert.equal(await pageE.inputValue('#sortSelect'), 'priority');
      const huntPriorityFirst = await pageE.locator('#albumGrid .cd-card').first().textContent();
      assert.ok(huntPriorityFirst && huntPriorityFirst.includes('PG-065'), `Expected PG-065 first on priority sort, got: ${huntPriorityFirst}`);
      assert.equal(huntPriorityFirst.includes('PG-001'), false);

      await pageE.reload({ waitUntil: 'domcontentloaded' });
      await pageE.waitForSelector('#pagerTopBar:not(.hidden)');
      assert.equal(await pageE.inputValue('#sortSelect'), 'priority');
      const huntAfterReloadFirst = await pageE.locator('#albumGrid .cd-card').first().textContent();
      assert.ok(huntAfterReloadFirst && huntAfterReloadFirst.includes('PG-065'), `Expected PG-065 first after reload, got: ${huntAfterReloadFirst}`);

      await pageE.click('#modeCollectionBtn');
      assert.equal(await pageE.inputValue('#sortSelect'), 'price-asc');
      const colAfterReloadFirst = await pageE.locator('#albumGrid .cd-card').first().textContent();
      assert.ok(colAfterReloadFirst && colAfterReloadFirst.includes('OWN-PG-45'), `Expected OWN-PG-45 first after reload, got: ${colAfterReloadFirst}`);

      // Accessibility & Keyboard UX: `/` focuses #searchInput, Tools menu arrow navigation + Escape, Modal focus trap + restore
      await pageE.click('#modeHuntBtn');
      await pageE.keyboard.press('/');
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'searchInput');

      await pageE.focus('#headerToolsBtn');
      await pageE.keyboard.press('ArrowDown');
      await pageE.waitForSelector('#headerToolsMenu:not(.hidden)');
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'openCatalogLoaderBtn');
      await pageE.keyboard.press('ArrowDown');
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'backupBtn');
      await pageE.keyboard.press('End');
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'themeBtnSystem');
      await pageE.keyboard.press('Home');
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'openCatalogLoaderBtn');
      await pageE.keyboard.press('Escape');
      await pageE.waitForSelector('#headerToolsMenu', { state: 'hidden' });
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'headerToolsBtn');

      await pageE.focus('#openCrateFlipBtn');
      await pageE.click('#openCrateFlipBtn');
      await pageE.waitForSelector('#lightboxModal.open');
      assert.equal(await pageE.evaluate(() => Boolean(document.activeElement?.closest('#lightboxModal'))), true);
      await pageE.keyboard.press('Shift+Tab');
      assert.equal(await pageE.evaluate(() => Boolean(document.activeElement?.closest('#lightboxModal'))), true);
      await pageE.keyboard.press('Escape');
      await pageE.waitForSelector('#lightboxModal', { state: 'hidden' });
      assert.equal(await pageE.evaluate(() => document.activeElement?.id), 'openCrateFlipBtn');

      // Card keyboard Enter activation + modal backdrop dismissal + aria-pressed sync
      assert.equal(await pageE.getAttribute('#huntingOnlyBtn', 'aria-pressed'), 'false');
      await pageE.click('#huntingOnlyBtn');
      assert.equal(await pageE.getAttribute('#huntingOnlyBtn', 'aria-pressed'), 'true');
      await pageE.click('#huntingOnlyBtn');
      assert.equal(await pageE.getAttribute('#huntingOnlyBtn', 'aria-pressed'), 'false');

      await pageE.focus('#albumGrid .cd-card');
      await pageE.keyboard.press('Enter');
      await pageE.waitForSelector('#lightboxModal.open');
      await pageE.mouse.click(8, 8);
      await pageE.waitForSelector('#lightboxModal', { state: 'hidden' });

      // Mobile 375px layout checks (Collection & Hunt)
      await pageE.setViewportSize({ width: 375, height: 812 });
      await pageE.click('#modeCollectionBtn');
      await assertNoHorizontalOverflow(pageE, 'Mobile 375px paginated Collection view');
      await pageE.click('#modeHuntBtn');
      await pageE.waitForSelector('#pagerBottomBar:not(.hidden)');
      await assertNoHorizontalOverflow(pageE, 'Mobile 375px paginated Hunt view');

      const cspViolationsE = await pageE.evaluate(() => window.__cspViolations || []);
      assert.deepEqual(cspViolationsE, [], `Unexpected CSP violations in Device E: ${JSON.stringify(cspViolationsE)}`);
      assert.equal(pageEErrors.length, 0, `Unexpected Device E errors: ${pageEErrors.join('; ')}`);
    } catch (err) {
      console.error('Device E debug:', { url: pageE.url(), errors: pageEErrors });
      throw err;
    } finally {
      await ctxE.close();
    }
}
