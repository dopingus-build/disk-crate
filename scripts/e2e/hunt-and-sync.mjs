import assert from 'node:assert/strict';
import {
  attachExternalRoutes,
  installFakeBarcodeCamera,
  assertNoHorizontalOverflow,
  openHeaderTools,
  clickHeaderTool
} from './harness.mjs';

export async function runHuntAndSyncE2e(env) {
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

    // Device A: Desktop + Mobile layout + full OAuth login + edits + reload persistence
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await attachExternalRoutes(ctxA, appOrigin, workerBaseUrl);
    const pageA = await ctxA.newPage();
    const pageAErrors = [];
    const requestFailedA = [];
    pageA.on('pageerror', (err) => pageAErrors.push(err.message));
    pageA.on('requestfailed', (req) => requestFailedA.push(`${req.url()}: ${req.failure()?.errorText}`));

    try {
      await pageA.goto(appUrlWithSync);
      await pageA.waitForSelector('#githubAuthBtn:not(.hidden)');
      await assertNoHorizontalOverflow(pageA, 'Signed-out desktop');
      await pageA.setViewportSize({ width: 375, height: 812 });
      await assertNoHorizontalOverflow(pageA, 'Signed-out mobile');
      await pageA.setViewportSize({ width: 1280, height: 800 });

      await pageA.click('#githubAuthBtn');
      await pageA.waitForSelector('#githubSignOutBtn:not(.hidden)');
      await openHeaderTools(pageA);
      await pageA.waitForSelector('#copyAgentLinkBtn:not(.hidden)');
      await pageA.keyboard.press('Escape');
      await pageA.waitForSelector('#headerToolsMenu', { state: 'hidden' });
      await pageA.waitForFunction(() => {
        const pill = document.getElementById('syncStatusPill');
        return pill && pill.textContent.includes('@alice') && !pill.textContent.includes('Syncing');
      });
      assert.equal(await pageA.evaluate(() => window.location.hash), '');

      await pageA.waitForSelector('[data-action="load-preset"]');
      assert.ok((await pageA.textContent('#catalogPresetsList')).includes('Alice E2E List'));
      await pageA.click('[data-action="load-preset"]');
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');

      // Toggle sample-01 acquired, switch to 1-Col view, add custom cover in Crate Flip, wait for Synced
      await pageA.click('.check-btn[data-action="toggle-acq"][data-id="sample-01"]');
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');

      await pageA.click('#viewModeBtn');
      await pageA.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');

      await pageA.click('#openCrateFlipBtn');
      await pageA.waitForSelector('#lightboxModal.open');
      await pageA.click('#lbToggleCustomBtn');
      await pageA.selectOption('#customCoverLabel', 'Custom Jacket');
      await pageA.fill('#customCoverInput', 'https://custom.e2e.example/cover.png');
      await pageA.click('#saveCustomCoverBtn');
      await pageA.waitForFunction(() => document.getElementById('lbVariantsList')?.textContent.includes('Custom Jacket'));
      await pageA.click('#closeLightboxBtn');

      await pageA.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));

      // Switch to Washi Light before reload so reload tests FOUC + persistence in real Chromium
      await clickHeaderTool(pageA, '#themeBtnWashiLight');
      assert.equal(await pageA.evaluate(() => document.documentElement.getAttribute('data-theme')), 'washi-light');
      assert.equal(
        await pageA.evaluate(() => getComputedStyle(document.body).backgroundColor),
        'rgb(246, 243, 236)'
      );

      // Reload Device A and confirm state + theme survive in real localStorage + sync pull
      await pageA.reload({ waitUntil: 'domcontentloaded' });
      await pageA.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      await pageA.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');
      await pageA.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));
      assert.equal(await pageA.evaluate(() => document.documentElement.getAttribute('data-theme')), 'washi-light');
      await clickHeaderTool(pageA, '#themeBtnCrateSepia');
      assert.equal(await pageA.evaluate(() => document.documentElement.getAttribute('data-theme')), 'crate-sepia');
      await clickHeaderTool(pageA, '#themeBtnShibuyaNight');
      assert.equal(await pageA.evaluate(() => document.documentElement.getAttribute('data-theme')), 'shibuya-night');
      await clickHeaderTool(pageA, '#themeBtnObiDark');
      assert.equal(await pageA.evaluate(() => document.documentElement.getAttribute('data-theme')), 'obi-dark');
      await pageA.waitForSelector('img[src="https://custom.e2e.example/cover.png"]');
      assert.equal(pageAErrors.length, 0, `Unexpected Device A errors: ${pageAErrors.join('; ')}`);
    } catch (err) {
      console.error('Device A debug:', { url: pageA.url(), errors: pageAErrors, requestFailed: requestFailedA });
      throw err;
    } finally {
      await ctxA.close();
    }

    // Device B: Separate clean context at 375x812 mobile viewport -> signs in -> restores SQLite state
    const ctxB = await browser.newContext({ viewport: { width: 375, height: 812 } });
    await attachExternalRoutes(ctxB, appOrigin, workerBaseUrl);
    const pageB = await ctxB.newPage();
    const pageBErrors = [];
    const requestFailedB = [];
    pageB.on('pageerror', (err) => pageBErrors.push(err.message));
    pageB.on('requestfailed', (req) => requestFailedB.push(`${req.url()}: ${req.failure()?.errorText}`));

    try {
      await pageB.goto(appUrlWithSync);
      await pageB.waitForSelector('#githubAuthBtn:not(.hidden)');
      await pageB.click('#githubAuthBtn');
      await pageB.waitForFunction(() => document.getElementById('syncStatusPill')?.textContent.includes('Synced'));
      await pageB.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '1 / 1');
      await pageB.waitForFunction(() => document.getElementById('viewModeLabel')?.textContent === 'Grid View');
      await pageB.waitForSelector('img[src="https://custom.e2e.example/cover.png"]');
      await assertNoHorizontalOverflow(pageB, 'Signed-in mobile 375px');

      // Verify immediate visibilitychange keepalive flush beats the 2500ms debounce
      await pageB.click('.check-btn[data-action="toggle-acq"][data-id="sample-01"]');
      await pageB.waitForFunction(() => document.getElementById('progressBadge')?.textContent === '0 / 1');
      await pageB.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });

      const deadline = Date.now() + 1200;
      let persistedUncheck = false;
      while (Date.now() < deadline) {
        const rows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
        if (rows.length === 1) {
          const parsed = JSON.parse(rows[0].state_json);
          const catEntry = Object.values(parsed.catalogs || {})[0];
          if (catEntry && !catEntry.checklist['sample-01']) {
            persistedUncheck = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(persistedUncheck, true, 'Expected keepalive flush on visibilitychange to persist within 1200ms');
      assert.equal(pageBErrors.length, 0, `Unexpected Device B errors: ${pageBErrors.join('; ')}`);
    } catch (err) {
      console.error('Device B debug:', { url: pageB.url(), errors: pageBErrors, requestFailed: requestFailedB });
      throw err;
    } finally {
      await ctxB.close();
    }

}
