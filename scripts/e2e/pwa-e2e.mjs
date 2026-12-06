import assert from 'node:assert/strict';
import {
  attachExternalRoutes,
  installFakeBarcodeCamera,
  assertNoHorizontalOverflow,
  clickHeaderTool
} from './harness.mjs';

export async function runPwaE2e(env) {
  const {
    browser,
    appOrigin,
    workerBaseUrl,
    appUrlWithSync,
    db,
    scannerRequestLog
  } = env;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await attachExternalRoutes(ctx, appOrigin, workerBaseUrl, { authCode: 'code_alice' });
  await ctx.addInitScript(installFakeBarcodeCamera, { disableNativeBarcodeDetector: true });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    scannerRequestLog.length = 0;

    // 1. Verify manifest.webmanifest and all PWA icons resolve with HTTP 200 and valid metadata
    const mfRes = await ctx.request.get(`${appOrigin}/manifest.webmanifest`);
    assert.equal(mfRes.status(), 200);
    const manifestJson = await mfRes.json();
    assert.equal(manifestJson.short_name, 'Disk Crate');
    assert.equal(manifestJson.share_target?.params?.text, 'share_text');
    for (const iconPath of ['icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png']) {
      const iconRes = await ctx.request.get(`${appOrigin}/${iconPath}`);
      assert.equal(iconRes.status(), 200, `Expected 200 for ${iconPath}`);
    }

    // 2. Load app -> SW registers & activates cleanly with ZERO scanner requests
    await page.goto(appUrlWithSync);
    await page.waitForSelector('#githubAuthBtn:not(.hidden)');
    await page.waitForFunction(async () => {
      if (!navigator.serviceWorker) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg && reg.active && navigator.serviceWorker.controller);
    }, { timeout: 15000 });

    const swCacheState = await page.evaluate(async () => {
      const hasShell = await caches.has('disk-crate-app-shell-v3');
      const hasScanner = await caches.has('disk-crate-scanner-assets-v1');
      let cachedCount = 0;
      if (hasShell) {
        const bucket = await caches.open('disk-crate-app-shell-v3');
        cachedCount = (await bucket.keys()).length;
      }
      return { hasShell, hasScanner, cachedCount };
    });
    assert.equal(swCacheState.hasShell, true);
    assert.equal(swCacheState.hasScanner, false);
    assert.ok(swCacheState.cachedCount >= 16, `Expected >=16 precached app-shell entries, got ${swCacheState.cachedCount}`);
    assert.equal(scannerRequestLog.length, 0, 'PWA SW install must fetch 0 scanner files on startup');

    // 3. Dynamic <meta name="theme-color"> sync across themes
    const readThemeMeta = () => page.evaluate(() => document.getElementById('themeColorMeta')?.getAttribute('content'));
    assert.equal(await readThemeMeta(), '#11100f');
    await clickHeaderTool(page, '#themeBtnWashiLight');
    assert.equal(await readThemeMeta(), '#f6f3ec');
    await clickHeaderTool(page, '#themeBtnCrateSepia');
    assert.equal(await readThemeMeta(), '#ede4d3');
    await clickHeaderTool(page, '#themeBtnShibuyaNight');
    assert.equal(await readThemeMeta(), '#0d111a');
    await clickHeaderTool(page, '#themeBtnObiDark');
    assert.equal(await readThemeMeta(), '#11100f');

    // 4. Sign in so local catalog URL & checklist persist locally, then perform true OFFLINE cold reload
    await page.click('#githubAuthBtn');
    await page.waitForFunction(() => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'));
    await page.waitForSelector('#albumGrid .cd-card');
    const onlineProgress = await page.textContent('#progressBadge');
    assert.ok(onlineProgress && /\d+\s*\/\s*\d+/.test(onlineProgress), `Unexpected progress badge: ${onlineProgress}`);

    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#albumGrid .cd-card');
    await page.waitForSelector('#offlineBadge:not(.hidden)');
    await page.waitForFunction((expected) => document.getElementById('progressBadge')?.textContent === expected, onlineProgress);
    await page.waitForFunction(
      () => (document.getElementById('syncStatusPill')?.textContent || '').includes('Offline — saved locally'),
      null,
      { timeout: 10000 }
    );

    const offlineTarget = await page.evaluate(() => {
      const btn = document.querySelector('#albumGrid .check-btn[data-action="toggle-acq"]');
      const beforeStorage = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.endsWith('_checklist_v2')) beforeStorage[k] = localStorage.getItem(k);
      }
      return btn ? { id: btn.getAttribute('data-id'), wasChecked: btn.classList.contains('checked'), beforeStorage } : null;
    });
    assert.ok(offlineTarget && offlineTarget.id, 'Expected at least one toggleable Hunt card while offline');

    await page.click(`#albumGrid .check-btn[data-action="toggle-acq"][data-id="${offlineTarget.id}"]`);
    await page.waitForFunction(
      () => (document.getElementById('syncStatusPill')?.textContent || '').includes('Pending...'),
      null,
      { timeout: 5000 }
    );
    await page.waitForFunction(
      () => (document.getElementById('syncStatusPill')?.textContent || '').includes('Offline — saved locally'),
      null,
      { timeout: 10000 }
    );

    const localAfterOfflineToggle = await page.evaluate(({ id, beforeStorage }) => {
      let changedKey = null;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.endsWith('_checklist_v2') && localStorage.getItem(k) !== beforeStorage[k]) {
          changedKey = k;
          break;
        }
      }
      if (!changedKey) return null;
      const raw = localStorage.getItem(changedKey);
      let checked = false;
      try {
        const parsed = JSON.parse(raw || '{}');
        checked = Array.isArray(parsed)
          ? Boolean(parsed.find((e) => e && e.id === id)?.checked)
          : Boolean(parsed && parsed[id]);
      } catch {}
      return {
        prefix: changedKey.replace(/_checklist_v2$/, ''),
        checked
      };
    }, { id: offlineTarget.id, beforeStorage: offlineTarget.beforeStorage });
    assert.ok(localAfterOfflineToggle && localAfterOfflineToggle.prefix, 'Expected localStorage checklist key update offline');
    assert.equal(localAfterOfflineToggle.checked, !offlineTarget.wasChecked);

    const beforeCloudRows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    const beforeCloudState = beforeCloudRows[0] ? JSON.parse(beforeCloudRows[0].state_json) : { catalogs: {} };
    assert.equal(
      Boolean(beforeCloudState.catalogs?.[localAfterOfflineToggle.prefix]?.checklist?.[offlineTarget.id]),
      offlineTarget.wasChecked,
      'Offline checklist toggle must not sync to SQLite while offline'
    );

    await ctx.setOffline(false);
    await page.waitForSelector('#offlineBadge.hidden', { state: 'attached' });
    await page.waitForFunction(
      () => (document.getElementById('syncStatusPill')?.textContent || '').includes('Synced'),
      null,
      { timeout: 10000 }
    );

    const afterCloudRows = db.queryRaw("SELECT state_json FROM user_state WHERE github_id = '1001'");
    assert.equal(afterCloudRows.length, 1);
    const afterCloudState = JSON.parse(afterCloudRows[0].state_json);
    assert.equal(
      Boolean(afterCloudState.catalogs?.[localAfterOfflineToggle.prefix]?.checklist?.[offlineTarget.id]),
      !offlineTarget.wasChecked,
      'Reconnecting online must auto-flush offline Hunt toggle into SQLite without extra clicks'
    );

    // 5. Android Share Target handoff (?share_title + ?share_text) strips params, opens Scanner in Cover/Lens review, and resolves KSCL-737 on mobile 375x812
    await page.setViewportSize({ width: 375, height: 812 });
    const shareUrl = `${appOrigin}/index.html?syncApi=${encodeURIComponent(workerBaseUrl)}&share_title=${encodeURIComponent('Kessoku Band')}&share_text=${encodeURIComponent('KSCL-737')}`;
    await page.goto(shareUrl);
    await page.waitForSelector('#scannerModal.open', { timeout: 15000 });
    await page.waitForSelector('#scannerCoverResultsBox:not(.hidden)');
    await page.waitForFunction(() => !new URLSearchParams(window.location.search).has('share_text'));
    assert.equal(await page.evaluate(() => new URLSearchParams(window.location.search).has('share_title')), false);
    assert.equal(await page.evaluate(() => new URLSearchParams(window.location.search).get('syncApi')), workerBaseUrl);
    assert.equal(await page.inputValue('#scannerLensInput'), 'Kessoku Band KSCL-737');
    assert.equal(await page.isVisible('#scannerCoverSnapImg'), false);
    assert.equal(await page.isVisible('#scannerCoverAddPhotoBtn'), false);
    await page.waitForFunction(() => (document.getElementById('scannerHudPrimaryCard')?.innerHTML || '').includes('KSCL-737'));

    // Verify mobile Lens stacked layout: Share button spans full row above [Paste input][Resolve] side-by-side
    const lensBoxes = await page.evaluate(() => ({
      share: document.getElementById('scannerShareLensBtn')?.getBoundingClientRect(),
      input: document.getElementById('scannerLensInput')?.getBoundingClientRect(),
      resolve: document.getElementById('scannerLensLookupBtn')?.getBoundingClientRect()
    }));
    assert.ok(lensBoxes.share && lensBoxes.input && lensBoxes.resolve);
    assert.ok(lensBoxes.share.width >= 260, `Expected full-width Share button on mobile, got ${lensBoxes.share.width}`);
    assert.ok(lensBoxes.input.y >= lensBoxes.share.bottom - 1, 'Expected Lens input on row below Share button on 375px mobile');
    assert.ok(Math.abs(lensBoxes.input.y - lensBoxes.resolve.y) < 12, 'Expected Lens input and Resolve button on the same row');
    await assertNoHorizontalOverflow(page, 'Mobile 375px Share Target Cover/Lens review');

    const cspViolations = await page.evaluate(() => window.__cspViolations || []);
    assert.deepEqual(cspViolations, [], `Expected 0 CSP violations in PWA E2E: ${JSON.stringify(cspViolations)}`);
    assert.equal(pageErrors.length, 0, `Unexpected PWA E2E page errors: ${pageErrors.join('; ')}`);
  } finally {
    await ctx.setOffline(false).catch(() => {});
    await ctx.close();
  }
}
