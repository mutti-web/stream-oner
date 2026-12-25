/**
 * main.js - Electron メインプロセスの配線
 *
 * 窓・トレイ・IPC・Discord HTTP/WS・橋渡しは個別モジュール。
 */

const {
  app, dialog, shell, nativeTheme,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

/** パッケージ済みビルドでは DevTools を開かない */
const IS_DEV = process.env.NODE_ENV === 'development'
  || (process.env.NODE_ENV !== 'production' && !app.isPackaged);
const OVERLAY_HTML = path.join(__dirname, '../renderer/overlay.html');
const SETTINGS_HTML = path.join(__dirname, '../renderer/settings.html');
const DASHBOARD_HTML = path.join(__dirname, '../renderer/dashboard.html');
const OBS_HTML = path.join(__dirname, '../renderer/obs-overlay.html');
const SUITE_COMBINED_HTML = path.join(__dirname, '../renderer/suite-combined-overlay.html');
const REHEARSAL_HTML = path.join(__dirname, '../renderer/rehearsal-preview.html');
const DISCORD_CSS = path.join(__dirname, '../renderer/discord-overlay.css');
const ICON_PATH = path.join(__dirname, '../../assets/tray-icon.png');
const YT_OVERLAY_HTML = path.join(__dirname, '../renderer/youtube-overlay.html');
const AVATAR_PREVIEW_HTML = path.join(__dirname, '../renderer/avatar-preview.html');

const lazy = require('./lazy-modules');
const { shouldAutostartYoutubeChat } = require('./youtube-api');
const { APP_DISPLAY_NAME, configureApplicationMenu } = require('./app-chrome');
const { installProcessGuards } = require('./process-guards');
const { SimpleStore, adoptLegacyUserDataIfNeeded } = require('./simple-store');
const suitePorts = require('./suite-ports');
const { isPortAvailable } = require('./port-utils');
const suitePresets = require('./suite-presets');
const BroadcastTimer = require('./broadcast-timer');
const {
  SUITE_K,
  REMOTE_K,
  UI_K,
  YT_K,
} = require('./store-keys');
const { attachWindows } = require('./windows');
const { attachTray } = require('./tray');
const { attachIpcHandlers } = require('./ipc-handlers');
const { attachDiscordOverlayServer } = require('./discord-overlay-server');
const { attachAppBridges } = require('./app-bridges');
const { attachAppShutdown } = require('./app-shutdown');

function readGitRevision() {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: path.join(__dirname, '../..'),
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
  } catch (_) {
    return null;
  }
}

const UI_REVISION = readGitRevision() || require('../../package.json').version;

function getRuntimeInfo() {
  let settingsMtime = null;
  try {
    settingsMtime = fs.statSync(SETTINGS_HTML).mtimeMs;
  } catch (_) { /* */ }
  return {
    uiRevision: UI_REVISION,
    version: require('../../package.json').version,
    settingsPath: SETTINGS_HTML,
    settingsMtime,
    packaged: app.isPackaged,
    isDev: IS_DEV,
    cwd: process.cwd(),
  };
}

adoptLegacyUserDataIfNeeded();
installProcessGuards(APP_DISPLAY_NAME);
const store = new SimpleStore();

const THEME_PREF_STORE_KEY = UI_K.themePreference;
const THEME_PREFS = new Set(['system', 'light', 'dark']);
const ACCENT_PREF_STORE_KEY = UI_K.accentPreset;
const ACCENT_PREFS = new Set(['default', 'neutral', 'green', 'yellow', 'red', 'pink']);

const ctx = {
  store,
  activePorts: suitePorts.getSuitePorts(store),
  overlayWindow: null,
  settingsWindow: null,
  dashboardWindow: null,
  rehearsalWindow: null,
  obsService: null,
  broadcastTimer: null,
  remoteHub: null,
  remoteSessionStore: null,
  remoteServer: null,
  ytPollerWasRunning: false,
  tray: null,
  rpcManager: null,
  httpServer: null,
  wsServer: null,
  ytManager: null,
  avatarManager: null,
  avatarPreviewWindow: null,
  sessionLogManager: null,
  ytOAuthManager: null,
  ytLiveResolver: null,
  ytChatStartCoordinator: null,
  isAppQuitting: false,
  obsBridgeAttached: false,
  rpcBridgeAttached: false,
  ytBridgeAttached: false,
  avatarBridgeAttached: false,
  remoteCoreReady: false,
  isClickThrough: false,
  isPositionLocked: false,
  dashboardChatVisible: false,
  obsWasStreaming: false,
  ytVideoAutofill: null,
  wsClients: new Set(),
  wsHeartbeatTimer: null,
  speakingWsLastSent: new Map(),
  discordServerStatus: {
    http: { ok: null, error: null },
    ws: { ok: null, error: null },
  },
  THEME_PREF_STORE_KEY,
  THEME_PREFS,
  ACCENT_PREF_STORE_KEY,
  ACCENT_PREFS,
  IS_DEV,
  OVERLAY_HTML,
  SETTINGS_HTML,
  DASHBOARD_HTML,
  OBS_HTML,
  SUITE_COMBINED_HTML,
  REHEARSAL_HTML,
  DISCORD_CSS,
  ICON_PATH,
  YT_OVERLAY_HTML,
  AVATAR_PREVIEW_HTML,
};

function isDiscordFeatureEnabled() {
  return ctx.store.get(SUITE_K.discordEnabled, true) !== false;
}

function isYoutubeFeatureEnabled() {
  return ctx.store.get(SUITE_K.youtubeEnabled, true) !== false;
}

function isDesktopOverlayStartupEnabled() {
  return ctx.store.get(SUITE_K.desktopOverlayEnabled, true) !== false;
}

function applyNativeTheme(pref) {
  const p = ctx.THEME_PREFS.has(pref) ? pref : 'system';
  nativeTheme.themeSource = p;
}

function ensureObsService() {
  if (!ctx.obsService) {
    const ObsService = lazy.getObsServiceClass();
    ctx.obsService = new ObsService(ctx.store, () => ctx.avatarManager);
    if (!ctx.obsBridgeAttached) {
      ctx.attachObsBridge(ctx.obsService);
      ctx.obsBridgeAttached = true;
    }
  }
  return ctx.obsService;
}

function ensureRpcManager() {
  if (!ctx.rpcManager) {
    const DiscordRPCManager = lazy.getDiscordRPCManagerClass();
    const clientId = ctx.store.get('clientId', '');
    const clientSecret = ctx.store.getSecret('clientSecret', '');
    ctx.rpcManager = new DiscordRPCManager(
      clientId,
      clientSecret,
      lazy.getCreateOAuthSession()(ctx.store),
    );
    if (!ctx.rpcBridgeAttached) {
      ctx.setupRpcBridge();
      ctx.rpcBridgeAttached = true;
    }
  }
  return ctx.rpcManager;
}

function ensureYtManager() {
  if (!ctx.ytManager) {
    const YouTubeChatManager = lazy.getYouTubeChatManagerClass();
    ctx.ytManager = new YouTubeChatManager(ctx.activePorts.youtube, ctx.YT_OVERLAY_HTML, ctx.store, {
      getAccessToken: async () => {
        try {
          return await ctx.ensureYtOAuthManager().getValidAccessToken();
        } catch (_) {
          return '';
        }
      },
    });
    if (!ctx.ytBridgeAttached) {
      ctx.setupYtBridge();
      ctx.ytBridgeAttached = true;
    }
  }
  return ctx.ytManager;
}

function ensureYtOAuthManager() {
  if (!ctx.ytOAuthManager) {
    const createYoutubeOAuthManager = lazy.getCreateYoutubeOAuthManager();
    ctx.ytOAuthManager = createYoutubeOAuthManager({
      store: ctx.store,
      appRoot: path.join(__dirname, '../..'),
      userDataPath: app.getPath('userData'),
      openExternal: (url) => shell.openExternal(url),
      onStatusChanged: () => ctx.broadcastYoutubeOAuthChanged(),
    });
  }
  return ctx.ytOAuthManager;
}

function ensureYtLiveResolver() {
  if (!ctx.ytLiveResolver) {
    const createYoutubeLiveResolver = lazy.getCreateYoutubeLiveResolver();
    const oauth = ctx.ensureYtOAuthManager();
    ctx.ytLiveResolver = createYoutubeLiveResolver({
      getAccessToken: () => oauth.getValidAccessToken(),
      getApiKey: () => oauth.getConfig().apiKey,
    });
  }
  return ctx.ytLiveResolver;
}

function ensureYtChatStartCoordinator() {
  if (!ctx.ytChatStartCoordinator) {
    const createYoutubeChatStartCoordinator = lazy.getCreateYoutubeChatStartCoordinator();
    ctx.ytChatStartCoordinator = createYoutubeChatStartCoordinator({
      getStore: () => ctx.store,
      getOAuthManager: () => ctx.ensureYtOAuthManager(),
      getLiveResolver: () => ctx.ensureYtLiveResolver(),
      getYtManager: () => ctx.ytManager,
      getBroadcastTimer: () => ctx.broadcastTimer,
      broadcastYtConfigChanged: () => ctx.broadcastYtConfigChanged(),
    });
  }
  return ctx.ytChatStartCoordinator;
}

function ensureAvatarManager() {
  if (!ctx.avatarManager) {
    const AvatarManager = lazy.getAvatarManagerClass();
    ctx.avatarManager = new AvatarManager(ctx.activePorts.avatar, ctx.store, ctx.AVATAR_PREVIEW_HTML);
    if (!ctx.avatarBridgeAttached) {
      ctx.setupAvatarBridge();
      ctx.avatarBridgeAttached = true;
    }
  }
  return ctx.avatarManager;
}

function ensureRemoteCore() {
  if (ctx.remoteCoreReady) return;
  const RemoteEventHub = lazy.getRemoteEventHubClass();
  ctx.remoteHub = new RemoteEventHub();
  ctx.remoteHub.setDashboardSender((channel, data) => {
    ctx.sendToDashboardWindowOnly(channel, data);
  });

  const RemoteSessionStore = lazy.getRemoteSessionStoreClass();
  ctx.remoteSessionStore = new RemoteSessionStore(ctx.store, {
    sessionTtlHours: ctx.getRemoteConfig().sessionTtlHours,
    maxSessions: ctx.getRemoteConfig().maxSessions,
    maxWsPerSession: ctx.getRemoteConfig().maxWsPerSession,
    onSessionsChanged: () => {
      const list = ctx.remoteSessionStore?.listSessions() ?? [];
      if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
        ctx.settingsWindow.webContents.send('remote-sessions-changed', list);
      }
    },
    onSessionEnded: ({ sessionId, reason }) => {
      ctx.remoteServer?.closeSocketsForSession(sessionId, {
        error: reason === 'session expired' ? '認証が無効です' : 'セッションが無効です',
        reason,
      });
    },
    onAllSessionsEnded: ({ reason }) => {
      ctx.remoteServer?.closeAllAuthenticatedSockets({
        error: 'セッションが無効です',
        reason,
      });
    },
  });
  ctx.remoteCoreReady = true;
}

function ensureRemoteServer() {
  ctx.ensureRemoteCore();
  if (!ctx.remoteServer) {
    const RemoteDashboardApi = lazy.getRemoteDashboardApiClass();
    const RemoteDashboardServer = lazy.getRemoteDashboardServerClass();
    const api = new RemoteDashboardApi(() => ({
      store: ctx.store,
      hub: ctx.remoteHub,
      obsService: ctx.obsService,
      ytManager: ctx.ytManager,
      avatarManager: ctx.avatarManager,
      broadcastTimer: ctx.broadcastTimer,
      rpcManager: ctx.rpcManager,
      getSuiteFeaturesSnapshot: ctx.getSuiteFeaturesSnapshot,
      getSessionLogManager: () => ctx.ensureSessionLogManager(),
      SUITE_K,
      applySuiteFeatureFlags: ctx.applySuiteFeatureFlags,
      broadcastSuiteFeaturesChanged: ctx.broadcastSuiteFeaturesChanged,
      broadcastYtConfigChanged: ctx.broadcastYtConfigChanged,
      getYoutubeChatStartCoordinator: () => ctx.ensureYtChatStartCoordinator(),
      getOAuthManager: () => ctx.ensureYtOAuthManager(),
      getVideoAutofill: () => ctx.ytVideoAutofill?.getLast?.() ?? { status: 'idle', seq: 0, message: '' },
    }));
    ctx.remoteServer = new RemoteDashboardServer({
      store: ctx.store,
      api,
      sessionStore: ctx.remoteSessionStore,
      hub: ctx.remoteHub,
      getConfig: ctx.getRemoteConfig,
    });
  }
  return ctx.remoteServer;
}

Object.assign(ctx, {
  isDiscordFeatureEnabled,
  isYoutubeFeatureEnabled,
  isDesktopOverlayStartupEnabled,
  applyNativeTheme,
  getRuntimeInfo,
  ensureObsService,
  ensureRpcManager,
  ensureYtManager,
  ensureYtOAuthManager,
  ensureYtLiveResolver,
  ensureYtChatStartCoordinator,
  ensureAvatarManager,
  ensureRemoteCore,
  ensureRemoteServer,
});

attachAppBridges(ctx);
attachDiscordOverlayServer(ctx);
attachWindows(ctx);
attachTray(ctx);
attachIpcHandlers(ctx);

let gotSingleInstanceLock = false;
attachAppShutdown(ctx, {
  app,
  ownsInstance: () => gotSingleInstanceLock,
});

gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win =
      (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed() && ctx.settingsWindow) ||
      (ctx.dashboardWindow && !ctx.dashboardWindow.isDestroyed() && ctx.dashboardWindow) ||
      (ctx.overlayWindow && !ctx.overlayWindow.isDestroyed() && ctx.overlayWindow) ||
      null;
    if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
      ctx.settingsWindow.show();
      if (ctx.settingsWindow.isMinimized()) ctx.settingsWindow.restore();
      ctx.settingsWindow.focus();
      ctx.settingsWindow.webContents.reloadIgnoringCache();
    } else if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else {
      ctx.createSettingsWindow();
    }
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    console.log('[Main] アプリケーション起動');
    const runtime = getRuntimeInfo();
    console.log(`[Main] UI revision=${runtime.uiRevision} packaged=${runtime.packaged}`);
    console.log(`[Main] cwd=${runtime.cwd}`);
    console.log(`[Main] settings.html=${runtime.settingsPath}`);

    if (ctx.store.loadRecoveredFromBackup) {
      dialog.showMessageBox({
        type: 'warning',
        title: `${APP_DISPLAY_NAME} — 設定の復元`,
        message: 'settings.json の読み込みに失敗したため、バックアップ（settings.json.bak）から復元しました。',
        detail: '設定画面から内容を確認し、必要なら設定のエクスポートでバックアップを取ってください。',
        buttons: ['OK'],
      }).catch(() => {});
    }

    suitePresets.migratePresets(ctx.store);
    ctx.applyNativeTheme(ctx.store.get(THEME_PREF_STORE_KEY, 'system'));

    configureApplicationMenu();
    ctx.setupIpcHandlers();
    if (ctx.isDesktopOverlayStartupEnabled()) {
      ctx.createOverlayWindow();
    } else {
      console.log('[Main] デスクトップ Discord オーバーレイは設定で無効のため起動時は作成しません');
    }
    ctx.createTray();

    ctx.isClickThrough = ctx.store.get('isClickThrough', false);
    ctx.isPositionLocked = ctx.store.get('isPositionLocked', false);
    if (ctx.isClickThrough) ctx.overlayWindow?.setIgnoreMouseEvents(true, { forward: true });
    if (ctx.isPositionLocked) {
      ctx.overlayWindow?.setMovable(false);
      ctx.overlayWindow?.setResizable(false);
    }

    const portConflicts = [];

    if (await isPortAvailable(ctx.activePorts.discordHttp)) {
      ctx.startHttpServer(ctx.activePorts.discordHttp);
    } else {
      ctx.discordServerStatus.http = { ok: false, error: 'ポート使用中' };
      portConflicts.push(`・${ctx.activePorts.discordHttp} — Discord OBS（HTTP）`);
      console.warn(`[Main] ポート ${ctx.activePorts.discordHttp} は使用中のため HTTP サーバーを起動しません`);
    }

    if (await isPortAvailable(ctx.activePorts.discordWs)) {
      ctx.startWebSocketServer(ctx.activePorts.discordWs);
    } else {
      ctx.discordServerStatus.ws = { ok: false, error: 'ポート使用中' };
      portConflicts.push(`・${ctx.activePorts.discordWs} — Discord OBS（WebSocket）`);
      console.warn(`[Main] ポート ${ctx.activePorts.discordWs} は使用中のため WebSocket サーバーを起動しません`);
    }

    const clientId = ctx.store.get('clientId', '');
    const clientSecret = ctx.store.getSecret('clientSecret', '');

    if (ctx.isDiscordFeatureEnabled() && clientId && clientSecret) {
      await ctx.ensureRpcManager().connect();
    } else if (!clientId || !clientSecret) {
      console.log('[Main] 未設定のため設定画面を開きます');
      ctx.createSettingsWindow();
    } else {
      console.log('[Main] Discord 表示は OFF のため RPC に接続しません');
    }

    ctx.broadcastTimer = new BroadcastTimer(ctx.store, ctx.broadcastTimerStateChanged);
    ctx.ensureSessionLogManager();
    const ytMgr = ctx.ensureYtManager();
    const ytServerResult = await ytMgr.startServer();
    if (!ytServerResult.success) {
      portConflicts.push(`・${ctx.activePorts.youtube} — YouTube OBS（${ytServerResult.error}）`);
      console.warn(`[Main] YouTube サーバー起動失敗:`, ytServerResult.error);
    }

    if (portConflicts.length) {
      ctx.showPortConflictDialog(portConflicts);
      ctx.updateTrayMenu();
    }

    const ytVideoId = ctx.store.get(YT_K.videoId, '');
    const hasYtApiKey = !!ctx.store.getSecret(YT_K.apiKey, '');
    const ytOAuthLinked = !!ctx.ensureYtOAuthManager().getStatus()?.linked;
    if (shouldAutostartYoutubeChat({
      featureEnabled: ctx.isYoutubeFeatureEnabled(),
      videoId: ytVideoId,
      hasApiKey: hasYtApiKey,
      oauthLinked: ytOAuthLinked,
    })) {
      ytMgr.startPoller();
      ctx.ytPollerWasRunning = !!ytMgr.getStatus().pollerRunning;
    } else if (!ctx.isYoutubeFeatureEnabled()) {
      console.log('[Main] YouTube コメント表示は OFF のためポーラーを開始しません');
    } else {
      console.log('[Main] YouTube設定未完了。設定画面の YouTube タブから入力してください。');
    }

    const avMgr = ctx.ensureAvatarManager();
    avMgr.migrateLegacy();
    const avServerResult = await avMgr.startServer();
    if (!avServerResult.success) {
      portConflicts.push(`・${ctx.activePorts.avatar} — アバター OBS（${avServerResult.error}）`);
      console.warn('[Main] アバターサーバー起動失敗:', avServerResult.error);
    }

    if (ctx.getRemoteConfig().enabled) {
      const remoteStart = await ctx.ensureRemoteServer().start();
      if (!remoteStart.success) {
        console.warn('[Remote] 起動失敗:', remoteStart.error);
      }
    }
  });
}

app.on('window-all-closed', () => {});
if (gotSingleInstanceLock) {
  app.on('activate', () => {
    if (!ctx.isDesktopOverlayStartupEnabled()) return;
    if (!ctx.overlayWindow || ctx.overlayWindow.isDestroyed()) ctx.createOverlayWindow();
    else ctx.overlayWindow.show();
  });
}
