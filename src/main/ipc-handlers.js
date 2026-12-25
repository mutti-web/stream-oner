'use strict';

const { app, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const suiteLayout = require('./suite-layout');
const suitePorts = require('./suite-ports');
const customCss = require('./custom-css');
const suitePresets = require('./suite-presets');
const settingsExport = require('./settings-export');
const { resolveLanIPv4, listLanIPv4Candidates } = require('./remote-lan-utils');
const lazy = require('./lazy-modules');
const { SessionLogManager } = require('./session-log-manager');
const {
  SUITE_K,
  REMOTE_K,
  clampDashboardChatLimit,
  clampDashboardScLimit,
} = require('./store-keys');
const { syncYoutubePollerWithDisplayFlag } = require('./youtube-feature-sync');
const localFilePolicy = require('./local-file-policy');

function retainPreviousCssIfInvalid(store, previousPath) {
  const next = String(store.get('customCssPath', '') || '').trim();
  if (!next) return false;
  if (localFilePolicy.validateCustomCssPath(next).ok) return false;
  store.set('customCssPath', previousPath);
  return true;
}

function attachIpcHandlers(ctx) {
  if (!ctx.cssPathApprovals) ctx.cssPathApprovals = localFilePolicy.createPathApprovals();
  if (!ctx.imagePathApprovals) ctx.imagePathApprovals = localFilePolicy.createPathApprovals();
  const fromSettings = (event) => localFilePolicy.isTrustedSender(event, ctx.settingsWindow);
  const fromOverlay = (event) => localFilePolicy.isTrustedSender(event, ctx.overlayWindow);

async function applySuiteFeatureFlags() {
  if (!ctx.isDiscordFeatureEnabled()) {
    ctx.rpcManager?.disconnect();
    ctx.wsBroadcast({
      type: 'init',
      status: { connected: false, state: 'disconnected' },
      users: [],
    });
    ctx.broadcastToOverlay('rpc-status-changed', { connected: false, state: 'disconnected' });
  } else {
    const clientId = ctx.store.get('clientId', '');
    const clientSecret = ctx.store.getSecret('clientSecret', '');
    if (clientId && clientSecret) {
      try {
        await ctx.ensureRpcManager().connect();
      } catch (e) {
        console.warn('[Main] Discord RPC 再接続失敗:', e.message);
      }
    }
  }

  syncYoutubePollerWithDisplayFlag(ctx.isYoutubeFeatureEnabled(), ctx.ytManager);

  if (ctx.avatarManager) {
    await ctx.avatarManager.applyEnabledState();
    if (ctx.avatarManager._server) {
      ctx.avatarManager._broadcast(ctx.avatarManager._buildOverlayInit());
    }
  } else if (ctx.store.get('avatar.enabled', false)) {
    const av = ctx.ensureAvatarManager();
    await av.applyEnabledState();
  }

  ctx.updateTrayMenu();
}

/** 設定・ダッシュボードで共有する配信表示フラグのスナップショット */
function getSuiteFeaturesSnapshot() {
  return {
    discordEnabled: ctx.isDiscordFeatureEnabled(),
    youtubeEnabled: ctx.isYoutubeFeatureEnabled(),
    avatarEnabled: !!ctx.store.get('avatar.enabled', false),
    desktopOverlayEnabled: ctx.isDesktopOverlayStartupEnabled(),
    dashboardChatLimit: clampDashboardChatLimit(ctx.store.get(SUITE_K.dashboardChatLimit, 500)),
    dashboardScLimit: clampDashboardScLimit(ctx.store.get(SUITE_K.dashboardScLimit, 50)),
  };
}

function broadcastSuiteFeaturesChanged() {
  const payload = ctx.getSuiteFeaturesSnapshot();
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('suite-features-changed', payload);
  }
  ctx.broadcastToDashboard('suite-features-changed', payload);
}

function broadcastThemePreferenceChanged() {
  const pref = ctx.store.get(ctx.THEME_PREF_STORE_KEY, 'system');
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('theme-preference-changed', pref);
  }
  ctx.broadcastToDashboard('theme-preference-changed', pref);
}

function broadcastAccentPreferenceChanged() {
  const accent = ctx.store.get(ctx.ACCENT_PREF_STORE_KEY, 'default');
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('accent-preference-changed', accent);
  }
  ctx.broadcastToDashboard('accent-preference-changed', accent);
}

function broadcastYtConfigChanged() {
  const cfg = {
    ...(ctx.ytManager?.getConfig() ?? {}),
    ...(ctx.sessionLogManager?.getConfig() ?? ctx.ensureSessionLogManager().getConfig()),
  };
  if (!ctx.ytManager) return;
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('yt-config-changed', cfg);
  }
  ctx.broadcastToDashboard('yt-config-changed', cfg);
}

function broadcastYoutubeOAuthChanged() {
  const status = ctx.ensureYtOAuthManager().getStatus();
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('yt-oauth-changed', status);
  }
  ctx.broadcastToDashboard('yt-oauth-changed', status);
}

function broadcastTimerStateChanged() {
  const state = ctx.broadcastTimer?.getState();
  if (!state) return;
  ctx.broadcastToDashboard('broadcast-timer-changed', state);
}

function ensureSessionLogManager() {
  if (!ctx.sessionLogManager) {
    ctx.sessionLogManager = new SessionLogManager(
      ctx.store,
      app.getPath('userData'),
      () => ctx.broadcastTimer?.getState() ?? { elapsedMs: 0, running: false, startedAt: null },
      (channel, data) => ctx.broadcastToDashboard(channel, data),
    );
  }
  return ctx.sessionLogManager;
}

function broadcastSessionLogConfig() {
  const cfg = ctx.ensureSessionLogManager().getConfig();
  const yt = ctx.ytManager?.getConfig() ?? {};
  const merged = { ...yt, ...cfg };
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('yt-config-changed', merged);
  }
  ctx.broadcastToDashboard('yt-config-changed', merged);
}

function getRemoteConfig() {
  return {
    enabled: ctx.store.get(REMOTE_K.enabled, false) === true,
    port: Math.max(1024, Math.min(65535, Number(ctx.store.get(REMOTE_K.port, 3920)) || 3920)),
    sessionTtlHours: Math.max(1, Math.min(168, Number(ctx.store.get(REMOTE_K.sessionTtlHours, 24)) || 24)),
    maxSessions: Math.max(1, Math.min(50, Number(ctx.store.get(REMOTE_K.maxSessions, 2)) || 2)),
    maxWsPerSession: Math.max(1, Math.min(5, Number(ctx.store.get(REMOTE_K.maxWsPerSession, 2)) || 2)),
    bindHost: String(ctx.store.get(REMOTE_K.bindHost, '0.0.0.0') || '0.0.0.0'),
  };
}

function buildRemoteLanUrl() {
  const ip = resolveLanIPv4(ctx.store.get(REMOTE_K.lanPreferredAddress, ''));
  const port = ctx.getRemoteConfig().port;
  if (!ip) return null;
  return `http://${ip}:${port}/`;
}

async function applyRemoteServerFromStore() {
  if (!ctx.getRemoteConfig().enabled) {
    ctx.remoteSessionStore?.revokeAll('remote disabled');
    await ctx.remoteServer?.stop();
    return { success: true };
  }
  await ctx.ensureRemoteServer().restart();
  return { success: true };
}

/** データスロット適用・設定インポート後にマネージャへ反映 */
async function syncManagersAfterStoreLayoutChange() {
  ctx.applyDesktopOverlayFromStore();
  await ctx.applySuiteFeatureFlags();
  if (!ctx.avatarManager && ctx.store.get('avatar.enabled', false)) {
    ctx.ensureAvatarManager();
  }
  if (ctx.avatarManager) {
    await ctx.avatarManager.applyEnabledState();
    if (ctx.avatarManager._server) {
      ctx.avatarManager._broadcast(ctx.avatarManager._buildOverlayInit());
    }
    const cfg = ctx.avatarManager.getConfig();
    ctx.avatarManager.emit('config-changed', cfg);
    ctx.broadcastToDashboard('avatar-config-changed', {
      p1Label: cfg.p1Label,
      p2Label: cfg.p2Label,
    });
  }
  ctx.broadcastSuiteFeaturesChanged();
}

async function refreshAfterSettingsImport(importedKeys = []) {
  ctx.applyNativeTheme(ctx.store.get(ctx.THEME_PREF_STORE_KEY, 'system'));
  if (importedKeys.includes('customCssPath')) {
    customCss.bumpCustomCssRevision(ctx.store);
  }
  if (importedKeys.some((k) => k.startsWith('remote.'))) {
    await ctx.applyRemoteServerFromStore().catch((e) => {
      console.warn('[Remote] インポート後の再起動:', e.message);
    });
  }
  suitePresets.migratePresets(ctx.store);
  if (importedKeys.includes('suite.obsLayout') || importedKeys.some((k) => k.startsWith('suite.'))) {
    suiteLayout.saveLayout(ctx.store, suiteLayout.getLayout(ctx.store));
  }
  try {
    const avatarSlotConfig = require('./avatar-slot-config');
    avatarSlotConfig.migrateStoreToSlots(ctx.store, [
      { storeKey: 'avatar.p1Slot', prefix: 'p1' },
      { storeKey: 'avatar.p2Slot', prefix: 'p2' },
    ]);
    avatarSlotConfig.migrateSlotAudioFromGlobal(
      ctx.store,
      'avatar.p1Slot',
      'avatar.p2Slot',
      'avatar.speakThreshold',
      'avatar.sensitivity',
    );
  } catch (e) {
    console.warn('[Avatar] インポート後の移行:', e.message);
  }
  await ctx.syncManagersAfterStoreLayoutChange();
  ctx.broadcastThemePreferenceChanged();
  ctx.broadcastAccentPreferenceChanged();
  const ytCfg = ctx.ytManager?.getConfig();
  if (ytCfg && ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('yt-config-changed', ytCfg);
  }
  ctx.broadcastYtConfigChanged();
}

function broadcastPresetsChanged() {
  const presets = suitePresets.listPresets(ctx.store);
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('suite-presets-changed', presets);
  }
}

function setupIpcHandlers() {
  ipcMain.handle('get-suite-features', () => ({
    ...ctx.getSuiteFeaturesSnapshot(),
    combinedObsUrl: `http://127.0.0.1:${ctx.activePorts.discordHttp}/suite`,
    suiteObsPorts: { ...ctx.activePorts },
    suiteObsLayout: suiteLayout.getLayout(ctx.store),
  }));

  ipcMain.handle('get-suite-presets', () => suitePresets.listPresets(ctx.store));

  ipcMain.handle('save-suite-preset', (event, opts) => {
    try {
      const r = suitePresets.saveCurrentAsPreset(ctx.store, opts || {});
      if (r.success) ctx.broadcastPresetsChanged();
      return r;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('apply-suite-preset', async (event, id) => {
    try {
      if (!fromSettings(event)) return { success: false, error: 'この操作は許可されていません' };
      const cssBefore = String(ctx.store.get('customCssPath', '') || '');
      const r = suitePresets.applyPreset(ctx.store, id);
      if (!r.success) return r;
      if (retainPreviousCssIfInvalid(ctx.store, cssBefore)) {
        if (r.snapshot) r.snapshot.customCssPath = cssBefore;
      }
      if (String(ctx.store.get('customCssPath', '') || '') !== cssBefore) {
        customCss.bumpCustomCssRevision(ctx.store);
      }
      await ctx.syncManagersAfterStoreLayoutChange();
      ctx.broadcastYtConfigChanged();
      ctx.broadcastPresetsChanged();
      return r;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('delete-suite-preset', (event, id) => {
    try {
      const r = suitePresets.deletePreset(ctx.store, id);
      if (r.success) ctx.broadcastPresetsChanged();
      return r;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('rename-suite-preset', (event, { id, name }) => {
    try {
      const r = suitePresets.renamePreset(ctx.store, id, name);
      if (r.success) ctx.broadcastPresetsChanged();
      return r;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('export-settings-dialog', async () => {
    try {
      const result = await dialog.showSaveDialog({
        title: '設定をエクスポート',
        defaultPath: 'streamoner-settings.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }
      const payload = settingsExport.buildExportPayload(ctx.store);
      await fs.promises.writeFile(
        result.filePath,
        JSON.stringify(payload, null, 2),
        'utf-8',
      );
      return { success: true, path: result.filePath };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('import-settings-dialog', async (event) => {
    try {
      if (!fromSettings(event)) return { success: false, error: 'この操作は許可されていません' };
      const result = await dialog.showOpenDialog({
        title: '設定をインポート',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths?.[0]) {
        return { success: false, canceled: true };
      }
      const stat = await fs.promises.stat(result.filePaths[0]);
      if (stat.size > settingsExport.MAX_IMPORT_BYTES) {
        return { success: false, error: `ファイルが大きすぎます（上限 ${settingsExport.MAX_IMPORT_BYTES} バイト）` };
      }
      const raw = JSON.parse(await fs.promises.readFile(result.filePaths[0], 'utf-8'));
      const cssBefore = String(ctx.store.get('customCssPath', '') || '');
      const r = settingsExport.importSettings(ctx.store, raw);
      if (!r.success) return r;
      if (r.importedKeys?.includes('customCssPath') && retainPreviousCssIfInvalid(ctx.store, cssBefore)) {
        r.warnings = [...(r.warnings || []), 'カスタム CSS パスを読み飛ばしました'];
      }
      await ctx.refreshAfterSettingsImport(r.importedKeys || []);
      ctx.broadcastPresetsChanged();
      return { success: true, importedKeys: r.importedKeys, warnings: r.warnings };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('save-suite-features', async (event, flags) => {
    try {
      if (flags.discordEnabled !== undefined) {
        ctx.store.set(SUITE_K.discordEnabled, !!flags.discordEnabled);
      }
      if (flags.youtubeEnabled !== undefined) {
        ctx.store.set(SUITE_K.youtubeEnabled, !!flags.youtubeEnabled);
      }
      if (flags.avatarEnabled !== undefined) {
        ctx.store.set('avatar.enabled', !!flags.avatarEnabled);
      }
      if (flags.desktopOverlayEnabled !== undefined) {
        ctx.store.set(SUITE_K.desktopOverlayEnabled, !!flags.desktopOverlayEnabled);
      }
      if (flags.dashboardChatLimit !== undefined) {
        ctx.store.set(SUITE_K.dashboardChatLimit, clampDashboardChatLimit(flags.dashboardChatLimit));
      }
      if (flags.dashboardScLimit !== undefined) {
        ctx.store.set(SUITE_K.dashboardScLimit, clampDashboardScLimit(flags.dashboardScLimit));
      }
      if (flags.suiteObsLayout !== undefined) {
        suiteLayout.saveLayout(ctx.store, flags.suiteObsLayout);
      }
      ctx.applyDesktopOverlayFromStore();
      await ctx.applySuiteFeatureFlags();
      ctx.broadcastSuiteFeaturesChanged();
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('get-settings', () => ({
    clientId:         ctx.store.get('clientId', ''),
    hasClientSecret:  !!ctx.store.getSecret('clientSecret', ''),
    customCssPath:    ctx.store.get('customCssPath', ''),
    isClickThrough:   ctx.store.get('isClickThrough', false),
    isPositionLocked: ctx.store.get('isPositionLocked', false),
    themePreference:  ctx.store.get(ctx.THEME_PREF_STORE_KEY, 'system'),
    accentPreset:     ctx.store.get(ctx.ACCENT_PREF_STORE_KEY, 'default'),
    obsUrl:           `http://127.0.0.1:${ctx.activePorts.discordHttp}/overlay`,
    suiteObsPorts:    suitePorts.getSuitePorts(ctx.store),
    suiteObsBoundPorts: { ...ctx.activePorts },
    remoteLanPreferredAddress: String(ctx.store.get(REMOTE_K.lanPreferredAddress, '') || ''),
    remoteLanCandidates: listLanIPv4Candidates(),
    obsWsHost:        ctx.store.get('obs.wsHost', '127.0.0.1'),
    obsWsPort:        Number(ctx.store.get('obs.wsPort', 4455)) || 4455,
    hasObsWsPassword: !!ctx.store.getSecret('obs.wsPassword', ''),
    remoteEnabled: ctx.store.get(REMOTE_K.enabled, false) === true,
    remotePort: Number(ctx.store.get(REMOTE_K.port, 3920)) || 3920,
    remoteSessionTtlHours: Number(ctx.store.get(REMOTE_K.sessionTtlHours, 24)) || 24,
    remoteMaxSessions: Number(ctx.store.get(REMOTE_K.maxSessions, 2)) || 2,
    hasRemotePin: !!ctx.store.getSecret('remote.pin', ''),
    remoteLanUrl: ctx.buildRemoteLanUrl(),
    remoteSessionCount: ctx.remoteSessionStore?.listSessions().length ?? 0,
  }));

  ipcMain.handle('get-runtime-info', () => ctx.getRuntimeInfo());

  ipcMain.handle('save-settings', async (event, settings) => {
    try {
      if (!fromSettings(event)) return { success: false, error: 'この操作は許可されていません' };
      if (settings.clientId      !== undefined) ctx.store.set('clientId',      settings.clientId);
      if (settings.customCssPath !== undefined) {
        if (typeof settings.customCssPath !== 'string') {
          return { success: false, error: 'CSS パスが不正です' };
        }
        const nextCss = settings.customCssPath.trim();
        const currentCss = String(ctx.store.get('customCssPath', '') || '').trim();
        if (!nextCss) {
          ctx.store.set('customCssPath', '');
          customCss.bumpCustomCssRevision(ctx.store);
        } else {
          const sameAsSaved = currentCss && localFilePolicy.pathsEqual(nextCss, currentCss);
          if (sameAsSaved) {
            // 既存の不正パスは自動削除しない。同一パスの再保存では書き換えない。
          } else {
            if (!ctx.cssPathApprovals.has(nextCss)) {
              return { success: false, error: 'CSS ファイルは参照から選んでください' };
            }
            const checked = localFilePolicy.validateCustomCssPath(nextCss);
            if (!checked.ok) return { success: false, error: checked.error };
            ctx.store.set('customCssPath', nextCss);
            ctx.cssPathApprovals.delete(nextCss);
            customCss.bumpCustomCssRevision(ctx.store);
          }
        }
      }
      if (settings.clientSecret)                ctx.store.setSecret('clientSecret',  settings.clientSecret);
      if (settings.themePreference !== undefined) {
        const tp = String(settings.themePreference);
        ctx.store.set(ctx.THEME_PREF_STORE_KEY, ctx.THEME_PREFS.has(tp) ? tp : 'system');
        ctx.applyNativeTheme(ctx.store.get(ctx.THEME_PREF_STORE_KEY, 'system'));
        ctx.broadcastThemePreferenceChanged();
      }
      if (settings.accentPreset !== undefined) {
        const ap = String(settings.accentPreset);
        ctx.store.set(ctx.ACCENT_PREF_STORE_KEY, ctx.ACCENT_PREFS.has(ap) ? ap : 'default');
        ctx.broadcastAccentPreferenceChanged();
      }
      if (settings.obsWsHost !== undefined) {
        ctx.store.set('obs.wsHost', String(settings.obsWsHost || '127.0.0.1').trim() || '127.0.0.1');
      }
      if (settings.obsWsPort !== undefined) {
        const p = Math.max(1, Math.min(65535, Number(settings.obsWsPort) || 4455));
        ctx.store.set('obs.wsPort', p);
      }
      if (settings.obsWsPassword) {
        ctx.store.setSecret('obs.wsPassword', settings.obsWsPassword);
      }
      let remoteNeedsRestart = false;
      if (settings.remoteEnabled !== undefined) {
        ctx.store.set(REMOTE_K.enabled, !!settings.remoteEnabled);
        remoteNeedsRestart = true;
      }
      if (settings.remotePort !== undefined) {
        ctx.store.set(REMOTE_K.port, Math.max(1024, Math.min(65535, Number(settings.remotePort) || 3920)));
        remoteNeedsRestart = true;
      }
      if (settings.remoteSessionTtlHours !== undefined) {
        ctx.store.set(REMOTE_K.sessionTtlHours, Math.max(1, Math.min(168, Number(settings.remoteSessionTtlHours) || 24)));
      }
      if (settings.remoteMaxSessions !== undefined) {
        ctx.store.set(REMOTE_K.maxSessions, Math.max(1, Math.min(50, Number(settings.remoteMaxSessions) || 2)));
      }
      if (settings.remoteLanPreferredAddress !== undefined) {
        ctx.store.set(REMOTE_K.lanPreferredAddress, String(settings.remoteLanPreferredAddress || '').trim());
      }
      if (settings.suiteObsPorts && typeof settings.suiteObsPorts === 'object') {
        suitePorts.saveSuitePorts(ctx.store, settings.suiteObsPorts);
      }
      if (settings.remotePin) {
        ctx.ensureRemoteCore();
        ctx.remoteSessionStore.setPin(settings.remotePin);
      }
      if (remoteNeedsRestart) {
        try {
          await ctx.applyRemoteServerFromStore();
        } catch (e) {
          console.warn('[Remote] 再起動:', e.message);
        }
      }

      if (settings.clientId) ctx.ensureRpcManager().updateClientId(settings.clientId);
      if (settings.clientSecret) ctx.ensureRpcManager().updateClientSecret(settings.clientSecret);

      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('open-css-file-dialog', async (event) => {
    if (!fromSettings(event)) return null;
    const result = await dialog.showOpenDialog(ctx.settingsWindow, {
      title: 'カスタムCSSファイルを選択',
      filters: [{ name: 'CSS Files', extensions: ['css'] }],
      properties: ['openFile'],
    });
    const picked = result.canceled ? '' : String(result.filePaths?.[0] || '');
    const checked = localFilePolicy.validateCustomCssPath(picked);
    if (!checked.ok || checked.empty) return null;
    ctx.cssPathApprovals.add(picked);
    return picked;
  });

  ipcMain.handle('load-css-file', (event) => {
    try {
      if (!fromOverlay(event)) return { success: false, error: 'この操作は許可されていません' };
      const saved = String(ctx.store.get('customCssPath', '') || '').trim();
      const checked = localFilePolicy.validateCustomCssPath(saved);
      if (!checked.ok || checked.empty) return { success: false, error: checked.error || 'ファイルが見つかりません' };
      return { success: true, css: localFilePolicy.readValidatedCss(saved) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('toggle-click-through',  () => { ctx.toggleClickThrough();  return ctx.isClickThrough; });
  ipcMain.handle('toggle-position-lock',  () => { ctx.togglePositionLock();  return ctx.isPositionLocked; });
  ipcMain.handle('reconnect-rpc', async () => {
    if (!ctx.isDiscordFeatureEnabled()) {
      return { success: false, error: 'Discord が OFF です。設定の「全般」またはダッシュボードで ON にしてください。' };
    }
    try { await ctx.ensureRpcManager().reconnect(); return { success: true }; }
    catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('clear-discord-oauth', async () => {
    try {
      if (ctx.rpcManager) ctx.rpcManager.clearSavedAuth();
      if (ctx.isDiscordFeatureEnabled()) {
        await ctx.ensureRpcManager().reconnect();
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('get-rpc-status', () => ctx.rpcManager?.getStatus() ?? { connected: false });
  ipcMain.on('open-external', (event, url) => shell.openExternal(url));

  ipcMain.handle('open-dashboard-window', () => {
    ctx.createDashboardWindow();
    return { success: true };
  });

  ipcMain.handle('open-settings-window', (event, opts) => {
    ctx.createSettingsWindow(opts && typeof opts === 'object' ? opts : {});
    return { success: true };
  });

  // YouTube チャット
  ipcMain.handle('get-yt-config', () => ({
    ...(ctx.ytManager?.getConfig() ?? { obsUrl: `http://127.0.0.1:${ctx.activePorts.youtube}/overlay` }),
    ...ctx.ensureSessionLogManager().getConfig(),
  }));
  ipcMain.handle('save-yt-config', (event, settings) => {
    try {
      ctx.ytManager?.saveConfig(settings);
      ctx.ensureSessionLogManager().saveConfig(settings || {});
      if (settings?.videoId !== undefined) {
        ctx.broadcastTimer?.onVideoIdChanged(String(settings.videoId || '').trim());
      }
      ctx.broadcastSessionLogConfig();
      return { success: true };
    }
    catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('get-session-log-status', () => ctx.ensureSessionLogManager().getStatus());
  ipcMain.handle('get-last-session-log', () => ctx.ensureSessionLogManager().getLastSession());
  ipcMain.handle('start-session-log', (event, videoId) => {
    const vid = videoId ?? ctx.ytManager?.getConfig()?.videoId ?? '';
    return ctx.ensureSessionLogManager().startSession(vid, { manual: true });
  });
  ipcMain.handle('end-session-log', () => ctx.ensureSessionLogManager().endSession({ reason: 'manual' }));
  ipcMain.handle('mark-session-highlight', (event, entryId) =>
    ctx.ensureSessionLogManager().markHighlight(entryId));
  ipcMain.handle('get-broadcast-timer', () => ctx.broadcastTimer?.getState() ?? {
    anchorVideoId: '',
    elapsedMs: 0,
    running: false,
    startedAt: null,
  });
  ipcMain.handle('start-yt-poller', () => {
    if (!ctx.isYoutubeFeatureEnabled()) {
      return { success: false, error: 'チャットが OFF です。設定の「全般」またはダッシュボードで ON にしてください。' };
    }
    return ctx.ytManager?.startPoller() ?? { success: false, error: 'ytManager未初期化' };
  });
  ipcMain.handle('stop-yt-poller',  () => { ctx.ytManager?.stopPoller(); return { success: true }; });
  ipcMain.handle('get-yt-status',   () => ctx.ytManager?.getStatus() ?? { pollerRunning: false, serverRunning: false });

  ipcMain.handle('get-youtube-oauth-status', () => ctx.ensureYtOAuthManager().getStatus());
  ipcMain.handle('start-youtube-oauth', async () => {
    try {
      return await ctx.ensureYtOAuthManager().startOAuth();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('clear-youtube-oauth', () => {
    try {
      return ctx.ensureYtOAuthManager().clearOAuth();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('cancel-youtube-oauth', () => {
    try {
      return ctx.ensureYtOAuthManager().cancelOAuth();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('set-youtube-oauth-nudge-dismissed', (event, value) => {
    try {
      return ctx.ensureYtOAuthManager().setNudgeDismissed(!!value);
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('resolve-youtube-live-broadcasts', async () => {
    try {
      return await ctx.ensureYtLiveResolver().resolveActiveBroadcasts();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('prepare-yt-chat-start', async () => {
    try {
      if (!ctx.isYoutubeFeatureEnabled()) {
        return { step: 'error', error: 'チャットが OFF です。設定の「全般」またはダッシュボードで ON にしてください。' };
      }
      ctx.ensureYtManager();
      return await ctx.ensureYtChatStartCoordinator().prepareStart();
    } catch (e) {
      return { step: 'error', error: e.message };
    }
  });
  ipcMain.handle('confirm-yt-chat-start', async (event, videoId) => {
    try {
      if (!ctx.isYoutubeFeatureEnabled()) {
        return { success: false, error: 'チャットが OFF です。' };
      }
      ctx.ensureYtManager();
      return await ctx.ensureYtChatStartCoordinator().confirmStart(videoId);
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('pin-yt-message', (event, msg) =>
    ctx.ytManager?.pinMessage(msg) ?? { success: false, error: 'ytManager未初期化' });
  ipcMain.handle('unpin-yt-message', (event, msgId) =>
    ctx.ytManager?.unpinMessage(msgId) ?? { success: false, error: 'ytManager未初期化' });
  ipcMain.handle('get-yt-pinned', () => ctx.ytManager?.getPinnedMessages() ?? []);
  ipcMain.handle('get-yt-recent-messages', () => ctx.ytManager?.getRecentMessages?.() ?? []);
  ipcMain.handle('get-yt-video-autofill', () => ctx.ytVideoAutofill?.getLast?.() ?? { status: 'idle', seq: 0, message: '' });
  ipcMain.handle('get-yt-session-participants', () =>
    ctx.ytManager?.getSessionParticipants() ?? []);
  ipcMain.handle('get-yt-viewer-detail', (event, channelId) =>
    ctx.ytManager?.getViewerDetail(channelId) ?? null);
  ipcMain.handle('clear-yt-session', () =>
    ctx.ytManager?.clearSession() ?? { success: false, error: 'ytManager未初期化' });
  ipcMain.handle('add-yt-ng-user', (event, channelId) => {
    const r = ctx.ytManager?.addNgUser(channelId) ?? { success: false, error: 'ytManager未初期化' };
    if (r.success) ctx.broadcastYtConfigChanged();
    return r;
  });
  ipcMain.handle('add-yt-ng-word', (event, word) => {
    const r = ctx.ytManager?.addNgWord(word) ?? { success: false, error: 'ytManager未初期化' };
    if (r.success) ctx.broadcastYtConfigChanged();
    return r;
  });
  ipcMain.handle('get-avatar-config', () =>
    ctx.avatarManager?.getConfig() ?? { obsUrl: `http://127.0.0.1:${ctx.activePorts.avatar}/overlay` });
  ipcMain.handle('save-avatar-config', async (event, settings) => {
    try {
      return await ctx.avatarManager?.saveConfig(settings) ?? { success: false, error: 'AvatarManager 未初期化' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('get-avatar-status', () =>
    ctx.avatarManager?.getStatus() ?? { serverRunning: false, audioRunning: false });
  ipcMain.handle('recalibrate-avatar-face', () =>
    ctx.avatarManager?.recalibrateFace() ?? { success: false, error: 'AvatarManager 未初期化' });
  ipcMain.handle('set-avatar-face-preview', (_event, enabled) =>
    ctx.avatarManager?.setFacePreviewEnabled(!!enabled) ?? { success: false, enabled: false });
  ipcMain.handle('flash-avatar-reaction', (_event, { slotId, reactionId }) =>
    ctx.avatarManager?.flashReaction?.(slotId, reactionId) ?? { success: false, error: 'AvatarManager 未初期化' });
  ipcMain.handle('clear-avatar-flash', (_event, slotId) =>
    ctx.avatarManager?.clearFlash?.(slotId) ?? { success: false, error: 'AvatarManager 未初期化' });
  ipcMain.handle('open-avatar-preview', () => ctx.createAvatarPreviewWindow());

  ipcMain.handle('obs-connect', async () => {
    try {
      return await ctx.ensureObsService().connect();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('obs-disconnect', () => {
    ctx.obsService?.disconnect();
    return { success: true };
  });
  ipcMain.handle('obs-get-status', () => ctx.obsService?.getStatus() ?? {
    connected: false,
    error: null,
    streaming: false,
    recording: false,
    currentSceneName: '',
    p1Muted: false,
    p2Muted: false,
  });
  ipcMain.handle('obs-list-audio-inputs', async () => {
    try {
      const r = await ctx.ensureObsService().listAudioInputs();
      return { success: true, ...r };
    } catch (e) {
      return { success: false, error: e.message, inputs: [], fallbackAll: false };
    }
  });
  ipcMain.handle('obs-list-scenes', async () => {
    try {
      const scenes = await ctx.ensureObsService().listScenes();
      return { success: true, scenes };
    } catch (e) {
      return { success: false, error: e.message, scenes: [] };
    }
  });
  ipcMain.handle('obs-set-current-scene', async (event, sceneName) => {
    try {
      await ctx.ensureObsService().setCurrentScene(sceneName);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('obs-set-mute', async (event, { slot, muted }) => {
    try {
      await ctx.ensureObsService().setMute(slot, muted);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('obs-get-config', () => ctx.ensureObsService().getConfig() ?? {});
  ipcMain.handle('obs-detect-suite-source', async () => {
    try {
      return await ctx.ensureObsService().detectSuiteBrowserSource();
    } catch (e) {
      return { found: false, connected: false, error: e.message };
    }
  });
  ipcMain.handle('remote-get-config', async () => {
    ctx.ensureRemoteCore();
    const remoteLanUrl = ctx.buildRemoteLanUrl();
    const pin = ctx.remoteSessionStore?.getPin() || '';
    const remoteLanQrDataUrl = await lazy.remoteLanQrDataUrl(remoteLanUrl);
    let remoteLanQrError = '';
    if (remoteLanUrl && !remoteLanQrDataUrl) {
      try {
        const qrMod = require('./remote-lan-qr');
        remoteLanQrError = qrMod.getLastQrError?.() || 'QR 生成に失敗しました';
      } catch (_) {
        remoteLanQrError = 'QR 生成に失敗しました';
      }
      console.warn('[Remote] LAN URL はあるが QR 未生成:', remoteLanUrl, remoteLanQrError);
    }
    return {
      ...ctx.getRemoteConfig(),
      hasRemotePin: !!pin,
      pinLength: pin ? pin.length : 0,
      // 設定画面ローカル表示用（マスク制御はレンダラー側）
      pin,
      lanPreferredAddress: String(ctx.store.get(REMOTE_K.lanPreferredAddress, '') || ''),
      lanCandidates: listLanIPv4Candidates(),
      remoteLanUrl,
      remoteLanQrDataUrl,
      remoteLanQrError,
      sessions: ctx.remoteSessionStore?.listSessions() ?? [],
      serverRunning: ctx.remoteServer?.isRunning() ?? false,
    };
  });
  ipcMain.handle('remote-list-sessions', () => ctx.remoteSessionStore?.listSessions() ?? []);
  ipcMain.handle('remote-revoke-session', (event, sessionId) => {
    const ok = ctx.remoteSessionStore?.revokeSession(sessionId) ?? false;
    return { success: ok };
  });
  ipcMain.handle('remote-regenerate-pin', () => {
    ctx.ensureRemoteCore();
    const pin = ctx.remoteSessionStore.regeneratePin();
    return { success: true, pin };
  });
  ipcMain.handle('remote-restart-server', async () => {
    try {
      return await ctx.applyRemoteServerFromStore();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('save-obs-event-actions', (event, rules) => {
    try {
      const svc = ctx.ensureObsService();
      const saved = svc.saveEventActions(rules || []);
      return { success: true, eventActions: saved };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('test-obs-event-action', async (event, rule) => {
    try {
      return await ctx.ensureObsService().runEventAction(rule || {});
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('open-rehearsal-preview', async () => {
    try {
      return await ctx.createRehearsalPreviewWindow();
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('obs-save-config', (event, partial) => {
    try {
      const svc = ctx.ensureObsService();
      svc.saveConfig(partial || {});
      const cfg = svc.getConfig?.() ?? {};
      ctx.broadcastToDashboard('obs-config-changed', {
        micSourceP1: cfg.micSourceP1 || '',
        micSourceP2: cfg.micSourceP2 || '',
      });
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('open-image-file-dialog', async (event) => {
    if (!fromSettings(event)) return null;
    const result = await dialog.showOpenDialog(ctx.settingsWindow, {
      title: 'アバター画像を選択',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
      properties: ['openFile'],
    });
    const picked = result.canceled ? '' : String(result.filePaths?.[0] || '');
    const checked = localFilePolicy.validateImagePath(picked);
    if (!checked.ok) return null;
    ctx.imagePathApprovals.add(picked);
    return picked;
  });

  ipcMain.handle('get-local-image-preview', async (event, filePath) => {
    try {
      if (!fromSettings(event)) return null;
      if (typeof filePath !== 'string') return null;
      const raw = filePath.trim();
      if (!raw) return null;
      if (!localFilePolicy.isApprovedImagePath(raw, {
        approvals: ctx.imagePathApprovals,
        store: ctx.store,
      })) return null;
      const checked = localFilePolicy.validateImagePath(raw);
      if (!checked.ok) return null;
      return `data:${checked.mime};base64,${checked.buf.toString('base64')}`;
    } catch (_) {
      return null;
    }
  });
}

  ctx.applySuiteFeatureFlags = applySuiteFeatureFlags;
  ctx.getSuiteFeaturesSnapshot = getSuiteFeaturesSnapshot;
  ctx.broadcastSuiteFeaturesChanged = broadcastSuiteFeaturesChanged;
  ctx.broadcastThemePreferenceChanged = broadcastThemePreferenceChanged;
  ctx.broadcastAccentPreferenceChanged = broadcastAccentPreferenceChanged;
  ctx.broadcastYtConfigChanged = broadcastYtConfigChanged;
  ctx.broadcastYoutubeOAuthChanged = broadcastYoutubeOAuthChanged;
  ctx.broadcastTimerStateChanged = broadcastTimerStateChanged;
  ctx.ensureSessionLogManager = ensureSessionLogManager;
  ctx.broadcastSessionLogConfig = broadcastSessionLogConfig;
  ctx.getRemoteConfig = getRemoteConfig;
  ctx.buildRemoteLanUrl = buildRemoteLanUrl;
  ctx.applyRemoteServerFromStore = applyRemoteServerFromStore;
  ctx.syncManagersAfterStoreLayoutChange = syncManagersAfterStoreLayoutChange;
  ctx.refreshAfterSettingsImport = refreshAfterSettingsImport;
  ctx.broadcastPresetsChanged = broadcastPresetsChanged;
  ctx.setupIpcHandlers = setupIpcHandlers;
}

module.exports = { attachIpcHandlers };
