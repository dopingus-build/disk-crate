/**
 * @fileoverview Cloud sync, GitHub OAuth session UI, Owned Collection sync,
 * Google Sheet 2nd-tab auto-sync, and user metadata repo bootstrap
 * (`window.DiskCrate.appSync`).
 */
(function (root) {
  'use strict';

  function createAppSyncController(host) {
    let syncApiUrl = '';
    let syncSession = null;
    let syncShareUrl = null;
    let syncPausedUntil = null;
    let syncPushTimer = null;
    let suppressSyncPush = false;
    let ownedSheetUrl = '';
    let autoSyncOwnedSheet = true;
    let ownedSheetLastStatus = '';
    let collectionSyncTimer = null;
    let collectionSyncInFlight = false;
    let collectionSyncPendingRerun = false;
    let hasOfflinePendingHuntSync = false;
    let hasOfflinePendingCollectionSync = false;

    function isNavigatorOffline() {
      return typeof navigator !== 'undefined' && navigator !== null && navigator.onLine === false;
    }

    function updateOfflineIndicator() {
      const offline = isNavigatorOffline();
      const badge = document.getElementById('offlineBadge');
      if (badge && badge.classList) {
        badge.classList.toggle('hidden', !offline);
      }
      if (offline && syncApiUrl && syncSession) {
        updateSyncUI('Offline — saved locally', 'muted');
      }
      return offline;
    }

    function getMods() {
      return host.getModules();
    }

    function getSyncDebounceMs() {
      const ns = (root && (root.DiskCrate || root.CDHunt)) || {};
      const cfg = ns.config || {};
      return typeof cfg.syncDebounceMs === 'number' && cfg.syncDebounceMs >= 0 ? cfg.syncDebounceMs : 2500;
    }

    function updateSyncUI(statusText, tone) {
      const sync = getMods().sync;
      const authBtn = document.getElementById('githubAuthBtn');
      const signOutBtn = document.getElementById('githubSignOutBtn');
      const agentLinkBtn = document.getElementById('copyAgentLinkBtn');
      const statusPill = document.getElementById('syncStatusPill');

      if (!sync || !syncApiUrl) {
        if (authBtn) authBtn.classList.add('hidden');
        if (signOutBtn) signOutBtn.classList.add('hidden');
        if (agentLinkBtn) agentLinkBtn.classList.add('hidden');
        if (statusPill) statusPill.classList.add('hidden');
        return;
      }

      if (syncSession) {
        if (authBtn) authBtn.classList.add('hidden');
        if (signOutBtn) signOutBtn.classList.remove('hidden');
        if (agentLinkBtn) agentLinkBtn.classList.toggle('hidden', !syncShareUrl);
        if (statusPill) {
          statusPill.classList.remove('hidden', 'sync-pill-ok', 'sync-pill-warn', 'sync-pill-muted');
          statusPill.classList.add(
            tone === 'warn' ? 'sync-pill-warn' : tone === 'muted' ? 'sync-pill-muted' : 'sync-pill-ok'
          );
          statusPill.textContent = '@' + syncSession.user.login + (statusText ? ' · ' + statusText : '');
        }
        return;
      }

      if (authBtn) authBtn.classList.remove('hidden');
      if (signOutBtn) signOutBtn.classList.add('hidden');
      if (agentLinkBtn) agentLinkBtn.classList.add('hidden');
      if (statusPill) {
        if (statusText) {
          statusPill.classList.remove('hidden', 'sync-pill-ok', 'sync-pill-warn', 'sync-pill-muted');
          statusPill.classList.add(tone === 'ok' ? 'sync-pill-ok' : tone === 'muted' ? 'sync-pill-muted' : 'sync-pill-warn');
          statusPill.textContent = statusText;
        } else {
          statusPill.classList.add('hidden');
        }
      }
    }

    async function flushCloudPush(options) {
      if (syncPushTimer !== null) {
        clearTimeout(syncPushTimer);
        syncPushTimer = null;
      }
      const mods = getMods();
      const sync = mods.sync;
      const storage = mods.storage;
      const sheetAdapter = mods.sheetAdapter;
      if (!sync || !syncApiUrl || !syncSession) return;
      if (syncPausedUntil) {
        updateSyncUI('Paused until 00:00 UTC', 'warn');
        return;
      }
      updateSyncUI('Syncing...', 'muted');
      const c = host.getCatalogSyncContext();
      const payload = sync.buildLocalSyncPayload(
        storage,
        c.activeCatalogUrl,
        c.activeStoragePrefix,
        c.hasLoadedCatalog ? c.state : null
      );
      if (!payload.updatedAt) payload.updatedAt = Date.now();
      if (c.hasLoadedCatalog && sheetAdapter) {
        const sheetUrl =
          (c.catalogMeta && c.catalogMeta.googleSheetUrl) ||
          (c.activeCatalogUrl && sheetAdapter.isGoogleSheetCsvUrl(c.activeCatalogUrl) ? c.activeCatalogUrl : '');
        if (sheetUrl) {
          payload.sheetSync = {
            googleSheetUrl: sheetUrl,
            checklistByCatNo: sheetAdapter.buildChecklistByCatNo(c.albums, c.state.acquiredMap)
          };
        }
      }
      const pushOpts = options && options.keepalive ? { keepalive: true } : undefined;
      const res = await sync.pushCloudState(syncApiUrl, syncSession.token, payload, undefined, pushOpts);
      if (res.unauthorized) {
        hasOfflinePendingHuntSync = false;
        sync.clearAuthSession(storage);
        syncSession = null;
        syncShareUrl = null;
        updateSyncUI('Session expired', 'warn');
        host.showToast('GitHub sync session expired — please sign in again');
        return;
      }
      if (res.paused) {
        syncPausedUntil = res.resetsAt || '00:00 UTC';
        updateSyncUI('Paused until 00:00 UTC', 'warn');
        return;
      }
      if (res.rateLimited) {
        updateSyncUI('Rate limited — saved locally', 'warn');
        return;
      }
      if (res.payloadTooLarge) {
        updateSyncUI('Too large for cloud — local only', 'warn');
        return;
      }
      if (!res.ok) {
        hasOfflinePendingHuntSync = true;
        updateSyncUI('Offline — saved locally', 'muted');
        return;
      }
      hasOfflinePendingHuntSync = false;
      if (res.shareUrl) {
        syncShareUrl = res.shareUrl;
      }
      updateSyncUI('Synced', 'ok');
    }

    function scheduleCloudPush() {
      const mods = getMods();
      const sync = mods.sync;
      const storage = mods.storage;
      if (!sync || !syncApiUrl || !syncSession || suppressSyncPush) return;
      const prefix = host.getCatalogSyncContext().activeStoragePrefix;
      if (prefix && typeof sync.markPrefixUpdated === 'function') {
        sync.markPrefixUpdated(storage, prefix);
      }
      if (syncPausedUntil) {
        updateSyncUI('Paused until 00:00 UTC', 'warn');
        return;
      }
      clearTimeout(syncPushTimer);
      updateSyncUI('Pending...', 'muted');
      syncPushTimer = setTimeout(flushCloudPush, getSyncDebounceMs());
    }

    function flushPendingCloudPush(options) {
      if (syncPushTimer === null) return;
      flushCloudPush(options);
    }

    function syncOwnedSheetPrefsFromStorage() {
      const mods = getMods();
      if (!mods.sync || typeof mods.sync.readOwnedSheetPrefs !== 'function') return;
      const prefs = mods.sync.readOwnedSheetPrefs(mods.storage);
      if (!prefs || !prefs.hasSaved) return;
      if (prefs.ownedSheetUrl) ownedSheetUrl = prefs.ownedSheetUrl;
      autoSyncOwnedSheet = prefs.autoSyncOwnedSheet !== false;
    }

    function renderOwnedSheetAutoSyncHint() {
      const chk = document.getElementById('ownedSheetAutoSyncCheckbox');
      if (chk) chk.checked = !!autoSyncOwnedSheet;
      const hintEl = document.getElementById('ownedSheetAutoSyncHint');
      if (!hintEl) return;
      if (!autoSyncOwnedSheet) {
        hintEl.textContent = 'Auto-sync off — use "Sync to Sheet" to update manually.';
        return;
      }
      if (ownedSheetLastStatus) {
        hintEl.textContent = ownedSheetLastStatus;
        return;
      }
      const activeTarget = ownedSheetUrl || host.getActiveWritableGoogleSheetUrl();
      hintEl.textContent = activeTarget
        ? 'Enabled — Collection edits auto-sync to your Google Sheet 2nd tab.'
        : 'Load a Hunt Google Sheet or paste a Sheet URL below to enable automatic 2nd-tab sync.';
    }

    async function persistOwnedSheetPrefs(url, autoSyncFlag, triggerCloudPush) {
      const mods = getMods();
      const db = mods.db;
      const sync = mods.sync;
      const storage = mods.storage;
      const cleanUrl = typeof url === 'string' ? url.trim() : '';
      ownedSheetUrl = cleanUrl;
      if (typeof autoSyncFlag === 'boolean') {
        autoSyncOwnedSheet = autoSyncFlag;
      }
      if (db && typeof db.getSyncMeta === 'function' && typeof db.putSyncMeta === 'function') {
        const meta = (await db.getSyncMeta('collectionSync')) || { lastSyncSeq: 0, lastPulledAt: 0, lastPushedAt: 0 };
        meta.lastOwnedSheetUrl = cleanUrl;
        await db.putSyncMeta('collectionSync', meta);
      }
      if (sync && typeof sync.writeOwnedSheetPrefs === 'function') {
        sync.writeOwnedSheetPrefs(storage, {
          ownedSheetUrl: cleanUrl || null,
          autoSyncOwnedSheet: autoSyncOwnedSheet
        });
      }
      const sheetInput = document.getElementById('ownedSheetUrlInput');
      if (sheetInput && cleanUrl) {
        sheetInput.value = cleanUrl;
      }
      renderOwnedSheetAutoSyncHint();
      if (triggerCloudPush) {
        scheduleCloudPush();
      }
    }

    function isSameGoogleSheetTab(urlA, urlB) {
      const idA = String(urlA || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/i);
      const idB = String(urlB || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/i);
      if (!idA || !idB || idA[1] !== idB[1]) return false;
      const gidA = (String(urlA || '').match(/(?:[?&#])gid=(\d+)/i) || [])[1] || '0';
      const gidB = (String(urlB || '').match(/(?:[?&#])gid=(\d+)/i) || [])[1] || '0';
      return gidA === gidB;
    }

    function getEffectiveOwnedSheetTarget() {
      const huntUrl = host.getActiveWritableGoogleSheetUrl();
      const targetUrl = ownedSheetUrl || huntUrl;
      const sheetAdapter = getMods().sheetAdapter;
      if (!targetUrl || (sheetAdapter && !sheetAdapter.isGoogleSheetCsvUrl(targetUrl))) {
        return null;
      }
      return { targetUrl: targetUrl, huntSheetUrl: huntUrl };
    }

    async function autoSyncOwnedSheetNow(options) {
      const sync = getMods().sync;
      if (!autoSyncOwnedSheet || !sync || !syncApiUrl || !syncSession || typeof sync.pushOwnedSheetSync !== 'function' || syncPausedUntil) {
        return null;
      }
      const target = getEffectiveOwnedSheetTarget();
      if (!target) return null;
      if (host.getSheetSyncSecondTabSupported() === null) {
        await host.loadSheetSyncBotInfo();
      }
      if (host.getSheetSyncSecondTabSupported() === false && isSameGoogleSheetTab(target.targetUrl, target.huntSheetUrl)) {
        ownedSheetLastStatus = 'Worker update required (wrangler deploy) before 2nd-tab auto-sync';
        renderOwnedSheetAutoSyncHint();
        return { ok: false, unsupported: true };
      }
      const res = await sync.pushOwnedSheetSync(syncApiUrl, syncSession.token, target.targetUrl, undefined, {
        autoCreateTab: true,
        tabTitle: 'Owned Collection',
        huntSheetUrl: target.huntSheetUrl,
        keepalive: Boolean(options && options.keepalive)
      });
      if (res && res.ok) {
        const tabName = res.tabTitle || 'Owned Collection';
        ownedSheetLastStatus = 'Auto-synced ' + res.writtenRows + ' row(s) to "' + tabName + '"';
        if (res.resolvedSheetUrl && res.resolvedSheetUrl !== ownedSheetUrl) {
          await persistOwnedSheetPrefs(res.resolvedSheetUrl, autoSyncOwnedSheet, true);
        } else {
          renderOwnedSheetAutoSyncHint();
        }
        return res;
      }
      if (res && res.unsupported) {
        host.setSheetSyncSecondTabSupported(false);
        ownedSheetLastStatus = 'Worker update required (wrangler deploy) before 2nd-tab auto-sync';
      } else if (res && res.paused) {
        syncPausedUntil = res.resetsAt || '00:00 UTC';
        ownedSheetLastStatus = 'Auto-sync paused until 00:00 UTC';
      } else if (res && res.skipped) {
        ownedSheetLastStatus = 'Google Sheet service account not configured on Worker';
      } else if (res && res.error) {
        ownedSheetLastStatus = 'Google Sheet auto-sync pending: ' + res.error;
      }
      renderOwnedSheetAutoSyncHint();
      return res;
    }

    async function syncCollectionNow(options) {
      if (collectionSyncTimer !== null) {
        clearTimeout(collectionSyncTimer);
        collectionSyncTimer = null;
      }
      const opts = options || {};
      const mods = getMods();
      const db = mods.db;
      const sync = mods.sync;
      const storage = mods.storage;
      if (!db || !sync || !syncApiUrl || !syncSession || typeof sync.syncOwnedCollection !== 'function') {
        return { ok: false, offline: true };
      }
      if (syncPausedUntil) {
        if (!opts.quietOnIdle || host.isCollectionMode()) updateSyncUI('Paused until 00:00 UTC', 'warn');
        return { ok: false, paused: true };
      }
      if (collectionSyncInFlight) {
        collectionSyncPendingRerun = true;
        return { ok: false, pending: true };
      }

      collectionSyncInFlight = true;
      if (!opts.quietOnIdle || host.isCollectionMode()) {
        updateSyncUI('Syncing...', 'muted');
      }

      let res = { ok: false, offline: true };
      try {
        res = await sync.syncOwnedCollection(db, syncApiUrl, syncSession.token, undefined, opts.keepalive ? { keepalive: true } : undefined);
        if (res.unauthorized) {
          hasOfflinePendingCollectionSync = false;
          sync.clearAuthSession(storage);
          syncSession = null;
          syncShareUrl = null;
          updateSyncUI('Session expired', 'warn');
          host.showToast('GitHub sync session expired — please sign in again');
          return res;
        }
        if (res.paused) {
          syncPausedUntil = res.resetsAt || '00:00 UTC';
          if (!opts.quietOnIdle || host.isCollectionMode()) updateSyncUI('Paused until 00:00 UTC', 'warn');
          return res;
        }
        if (res.rateLimited) {
          if (!opts.quietOnIdle || host.isCollectionMode()) updateSyncUI('Rate limited — saved locally', 'warn');
          return res;
        }
        if (!res.ok) {
          hasOfflinePendingCollectionSync = true;
          if (!opts.quietOnIdle || host.isCollectionMode()) updateSyncUI('Offline — saved locally', 'muted');
          return res;
        }
        hasOfflinePendingCollectionSync = false;

        if (res.pulledCount > 0 || res.conflictCount > 0 || res.pushedCount > 0) {
          await host.hydrateOwnedFromDb();
        }
        if (res.pushedCount > 0 && !opts.skipSheetSync) {
          await autoSyncOwnedSheetNow({ keepalive: Boolean(opts.keepalive) });
        }
        if (!opts.quietOnIdle || host.isCollectionMode() || res.pulledCount > 0 || res.pushedCount > 0) {
          updateSyncUI('Synced', 'ok');
        }
        return res;
      } finally {
        collectionSyncInFlight = false;
        if (collectionSyncPendingRerun) {
          collectionSyncPendingRerun = false;
          setTimeout(function () { syncCollectionNow({ quietOnIdle: true }); }, 0);
        }
      }
    }

    function scheduleCollectionSync() {
      const sync = getMods().sync;
      if (!sync || !syncApiUrl || !syncSession || suppressSyncPush) return;
      if (syncPausedUntil) {
        updateSyncUI('Paused until 00:00 UTC', 'warn');
        return;
      }
      clearTimeout(collectionSyncTimer);
      updateSyncUI('Pending...', 'muted');
      collectionSyncTimer = setTimeout(function () { syncCollectionNow(); }, getSyncDebounceMs());
    }

    function flushPendingCollectionSync(options) {
      if (collectionSyncTimer === null) return;
      syncCollectionNow(options);
    }

    async function tryLoadUserMetadataRepo(login) {
      if (!login) return false;
      const repoIndexUrl = 'https://raw.githubusercontent.com/' + encodeURIComponent(login) + '/cd-metadata/main/index.json';
      try {
        const res = await fetch(repoIndexUrl);
        if (!res.ok) return false;
        const data = await res.json();
        if (!host.isCatalogIndex(data)) return false;
        host.applyCatalogIndex(data, repoIndexUrl, 'Loaded ' + login + '/cd-metadata: ');
        return true;
      } catch (err) {
        return false;
      }
    }

    function initAuthSession() {
      const mods = getMods();
      const sync = mods.sync;
      const storage = mods.storage;
      const ns = (root && (root.DiskCrate || root.CDHunt)) || {};
      const cfg = ns.config || {};
      syncApiUrl = sync ? sync.resolveSyncApiUrl(window.location, storage, cfg) : '';
      if (sync && syncApiUrl) {
        const captured = sync.captureAuthTokenFromHash(window.location, window.history, storage);
        syncSession = captured || sync.getAuthSession(storage);
        updateSyncUI(syncSession ? 'Syncing...' : '', 'muted');
      } else {
        updateSyncUI();
      }
      updateOfflineIndicator();
    }

    async function pullAndSyncOnStartup() {
      const mods = getMods();
      const sync = mods.sync;
      const storage = mods.storage;
      let needsCloudBackfill = false;
      let statePullOk = false;
      if (sync && syncApiUrl && syncSession) {
        const pullRes = await sync.pullCloudState(syncApiUrl, syncSession.token);
        if (pullRes.unauthorized) {
          sync.clearAuthSession(storage);
          syncSession = null;
          syncShareUrl = null;
          updateSyncUI('Session expired', 'warn');
        } else if (pullRes.paused) {
          syncPausedUntil = pullRes.resetsAt || '00:00 UTC';
          updateSyncUI('Paused until 00:00 UTC', 'warn');
        } else if (pullRes.offline || !pullRes.ok) {
          updateSyncUI('Offline — saved locally', 'muted');
        } else {
          statePullOk = true;
          const localPayload = sync.buildLocalSyncPayload(storage, null, null, null);
          if (pullRes.state) {
            const mergeRes = sync.mergeAndApplyCloudState(storage, localPayload, pullRes.state);
            needsCloudBackfill = mergeRes.changedRemote;
            syncOwnedSheetPrefsFromStorage();
          } else if (Object.keys(localPayload.catalogs).length > 0 || localPayload.activeCatalogUrl) {
            needsCloudBackfill = true;
          }
          syncShareUrl = pullRes.shareUrl || null;
          updateSyncUI('Synced', 'ok');
        }
      }

      if (statePullOk && syncSession) {
        await syncCollectionNow({ quietOnIdle: true });
      }
      return { needsCloudBackfill: needsCloudBackfill, statePullOk: statePullOk };
    }

      function handleOfflineEvent() {
        updateOfflineIndicator();
      }

      async function handleOnlineEvent() {
        if (updateOfflineIndicator()) return;
        const mods = getMods();
        if (!mods.sync || !syncApiUrl || !syncSession || syncPausedUntil) return;
        if (syncPushTimer !== null || hasOfflinePendingHuntSync) {
          await flushCloudPush();
        }
        if (collectionSyncTimer !== null || hasOfflinePendingCollectionSync) {
          await syncCollectionNow({ quietOnIdle: false });
        }
      }

      function bindAuthAndLifecycleEvents() {
      const githubAuthBtn = document.getElementById('githubAuthBtn');
      if (githubAuthBtn) {
        githubAuthBtn.addEventListener('click', function () {
          const sync = getMods().sync;
          if (!sync || !syncApiUrl) return;
          const loginUrl = sync.buildLoginUrl(syncApiUrl, window.location);
          if (loginUrl && window.location && typeof window.location.assign === 'function') {
            window.location.assign(loginUrl);
          } else if (loginUrl && window.location) {
            window.location.href = loginUrl;
          }
        });
      }

      const copyAgentLinkBtn = document.getElementById('copyAgentLinkBtn');
      if (copyAgentLinkBtn) {
        copyAgentLinkBtn.addEventListener('click', function () {
          if (!syncShareUrl) return;
          const suffix = host.isCollectionMode() ? '?format=markdown&include=collection' : '?format=markdown';
          host.copyText(syncShareUrl + suffix, 'Copied semi-private Agent status link');
        });
      }

      const githubSignOutBtn = document.getElementById('githubSignOutBtn');
      if (githubSignOutBtn) {
        githubSignOutBtn.addEventListener('click', function () {
          const mods = getMods();
          if (!mods.sync) return;
          clearTimeout(syncPushTimer);
          syncPushTimer = null;
          clearTimeout(collectionSyncTimer);
          collectionSyncTimer = null;
          mods.sync.clearAuthSession(mods.storage);
          syncSession = null;
          syncShareUrl = null;
          syncPausedUntil = null;
          hasOfflinePendingHuntSync = false;
          hasOfflinePendingCollectionSync = false;
          updateSyncUI();
          host.showToast('Signed out of cloud sync (local progress kept)');
        });
      }

      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') {
          flushPendingCloudPush({ keepalive: true });
          flushPendingCollectionSync({ keepalive: true });
        }
      });
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', function () {
          flushPendingCloudPush({ keepalive: true });
          flushPendingCollectionSync({ keepalive: true });
        });
        window.addEventListener('offline', handleOfflineEvent);
        window.addEventListener('online', handleOnlineEvent);
      }
    }

    return {
      getSyncApiUrl: function () { return syncApiUrl; },
      getSyncSession: function () { return syncSession; },
      getSyncShareUrl: function () { return syncShareUrl; },
      isSuppressSyncPush: function () { return suppressSyncPush; },
      setSuppressSyncPush: function (val) { suppressSyncPush = Boolean(val); },
      getOwnedSheetUrl: function () { return ownedSheetUrl; },
      setOwnedSheetUrl: function (url) { ownedSheetUrl = String(url || ''); },
      isAutoSyncOwnedSheet: function () { return autoSyncOwnedSheet; },
      setOwnedSheetLastStatus: function (status) { ownedSheetLastStatus = String(status || ''); },
      updateSyncUI: updateSyncUI,
      updateOfflineIndicator: updateOfflineIndicator,
      handleOnlineEvent: handleOnlineEvent,
      handleOfflineEvent: handleOfflineEvent,
      flushCloudPush: flushCloudPush,
      scheduleCloudPush: scheduleCloudPush,
      flushPendingCloudPush: flushPendingCloudPush,
      syncOwnedSheetPrefsFromStorage: syncOwnedSheetPrefsFromStorage,
      renderOwnedSheetAutoSyncHint: renderOwnedSheetAutoSyncHint,
      persistOwnedSheetPrefs: persistOwnedSheetPrefs,
      isSameGoogleSheetTab: isSameGoogleSheetTab,
      getEffectiveOwnedSheetTarget: getEffectiveOwnedSheetTarget,
      autoSyncOwnedSheetNow: autoSyncOwnedSheetNow,
      syncCollectionNow: syncCollectionNow,
      scheduleCollectionSync: scheduleCollectionSync,
      flushPendingCollectionSync: flushPendingCollectionSync,
      tryLoadUserMetadataRepo: tryLoadUserMetadataRepo,
      initAuthSession: initAuthSession,
      pullAndSyncOnStartup: pullAndSyncOnStartup,
      bindAuthAndLifecycleEvents: bindAuthAndLifecycleEvents
    };
  }

  const exported = {
    createAppSyncController: createAppSyncController
  };

  if (root) {
    root.DiskCrate = root.DiskCrate || root.CDHunt || {};
    root.DiskCrate.appSync = exported;
    root.CDHunt = root.DiskCrate;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
