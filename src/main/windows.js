'use strict';

const { BrowserWindow } = require('electron');
const path = require('path');
const { APP_DISPLAY_NAME, SUITE_UI_WINDOW_OPTS } = require('./app-chrome');
const { shouldHideOverlayOnClose } = require('./app-shutdown');
const rehearsalEditAuth = require('./rehearsal-edit-auth');

function attachWindows(ctx) {
function createOverlayWindow() {
  const savedBounds = ctx.store.get('overlayBounds', { x: 20, y: 20, width: 340, height: 500 });

  ctx.overlayWindow = new BrowserWindow({
    ...savedBounds,
    minWidth: 200, minHeight: 100,
    transparent: true,
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    movable: true,
    focusable: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  ctx.overlayWindow.loadFile(ctx.OVERLAY_HTML);

  ctx.overlayWindow.once('ready-to-show', () => {
    ctx.overlayWindow.show();
    if (ctx.IS_DEV) ctx.overlayWindow.webContents.openDevTools({ mode: 'detach' });
  });

  const saveBounds = () => {
    if (ctx.overlayWindow && !ctx.overlayWindow.isDestroyed())
      ctx.store.set('overlayBounds', ctx.overlayWindow.getBounds());
  };
  ctx.overlayWindow.on('moved',   saveBounds);
  ctx.overlayWindow.on('resized', saveBounds);

  ctx.overlayWindow.on('close', (e) => {
    if (!shouldHideOverlayOnClose(ctx.isAppQuitting)) return;
    e.preventDefault();
    ctx.overlayWindow.hide();
  });
  ctx.overlayWindow.on('closed', ()  => { ctx.overlayWindow = null; });

  console.log('[Main] オーバーレイウィンドウ作成完了');
}

/** 設定で無効化したときなど、透過ウィンドウを確実に破棄する */
function destroyOverlayWindow() {
  const w = ctx.overlayWindow;
  if (!w || w.isDestroyed()) return;
  try {
    w.removeAllListeners('close');
    w.destroy();
  } catch (e) {
    console.warn('[Main] オーバーレイ破棄:', e.message);
  }
  ctx.overlayWindow = null;
}

/** ストアの `suite.desktopOverlayEnabled` に合わせてウィンドウを作成 or 破棄 */
function applyDesktopOverlayFromStore() {
  if (!ctx.isDesktopOverlayStartupEnabled()) {
    ctx.destroyOverlayWindow();
    return;
  }
  if (ctx.overlayWindow && !ctx.overlayWindow.isDestroyed()) return;
  ctx.createOverlayWindow();
  const ct = ctx.store.get('isClickThrough', false);
  const pl = ctx.store.get('isPositionLocked', false);
  if (ct) ctx.overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  if (pl) {
    ctx.overlayWindow.setMovable(false);
    ctx.overlayWindow.setResizable(false);
  }
}

// ============================================================
// ダッシュボードウィンドウ
// ============================================================

function pushDashboardChatResync() {
  if (!ctx.dashboardWindow || ctx.dashboardWindow.isDestroyed()) return;
  try {
    ctx.dashboardWindow.webContents.send('yt-chat-resync', ctx.ytManager?.getRecentMessages?.() ?? []);
  } catch (_) {}
}

function updateObsDashboardPolling() {
  let visible = false;
  try {
    visible = !!(ctx.dashboardWindow && !ctx.dashboardWindow.isDestroyed()
      && ctx.dashboardWindow.isVisible() && !ctx.dashboardWindow.isMinimized());
  } catch (_) {
    visible = false;
  }
  const becameVisible = visible && !ctx.dashboardChatVisible;
  ctx.dashboardChatVisible = visible;
  if (becameVisible) ctx.pushDashboardChatResync();
  if (!visible) {
    ctx.obsService?.stopDashboardPolling();
    return;
  }
  const svc = ctx.ensureObsService();
  svc.startDashboardPolling(true);
  svc.connect().catch(() => {});
}

function wireObsDashboardLifecycle(win) {
  const tick = () => ctx.updateObsDashboardPolling();
  win.on('show', tick);
  win.on('hide', tick);
  win.on('minimize', tick);
  win.on('restore', tick);
  win.on('focus', tick);
  win.webContents.on('did-finish-load', tick);
  win.on('closed', () => {
    ctx.obsService?.stopDashboardPolling();
    ctx.dashboardWindow = null;
  });
}

function createDashboardWindow() {
  if (ctx.dashboardWindow && !ctx.dashboardWindow.isDestroyed()) {
    ctx.dashboardWindow.focus();
    ctx.updateObsDashboardPolling();
    return;
  }

  ctx.dashboardWindow = new BrowserWindow({
    width: 900, height: 700,
    title: `${APP_DISPLAY_NAME} - ダッシュボード`,
    frame: true, transparent: false, alwaysOnTop: false, resizable: true,
    ...SUITE_UI_WINDOW_OPTS,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  ctx.dashboardWindow.loadFile(ctx.DASHBOARD_HTML);
  ctx.wireObsDashboardLifecycle(ctx.dashboardWindow);
}

// ============================================================
// 設定ウィンドウ
// ============================================================

function flushSettingsRendererMessages(opts = {}) {
  if (!ctx.settingsWindow || ctx.settingsWindow.isDestroyed()) return;
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const deliver = () => {
    if (!ctx.settingsWindow || ctx.settingsWindow.isDestroyed()) return;
    if (opts.tab) ctx.settingsWindow.webContents.send('navigate-settings-tab', opts.tab);
    const sendMessages = () => {
      if (!ctx.settingsWindow || ctx.settingsWindow.isDestroyed()) return;
      for (const msg of messages) {
        if (msg?.channel) ctx.settingsWindow.webContents.send(msg.channel, msg.data);
      }
    };
    if (opts.tab && messages.length) setTimeout(sendMessages, 180);
    else sendMessages();
  };
  const wc = ctx.settingsWindow.webContents;
  if (wc.isLoadingMainFrame()) wc.once('did-finish-load', deliver);
  else deliver();
}

function createSettingsWindow(opts = {}) {
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.show();
    ctx.settingsWindow.focus();
    const wc = ctx.settingsWindow.webContents;
    wc.once('did-finish-load', () => ctx.flushSettingsRendererMessages(opts));
    wc.reloadIgnoringCache();
    return;
  }

  ctx.settingsWindow = new BrowserWindow({
    width: 600, height: 820,
    title: `設定 - ${APP_DISPLAY_NAME}`,
    frame: true, transparent: false, alwaysOnTop: false, resizable: true,
    ...SUITE_UI_WINDOW_OPTS,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  ctx.settingsWindow.webContents.session.clearCache().finally(() => {
    if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
      ctx.settingsWindow.loadFile(ctx.SETTINGS_HTML);
    }
  });
  ctx.settingsWindow.webContents.once('did-finish-load', () => {
    ctx.flushSettingsRendererMessages(opts);
  });
  const disableFacePreview = () => {
    try { ctx.avatarManager?.setFacePreviewEnabled(false); } catch (_) { /* */ }
  };
  const syncFacePreview = (reason) => {
    disableFacePreview();
    try {
      if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
        ctx.settingsWindow.webContents.send('avatar-face-preview-sync', { reason });
      }
    } catch (_) { /* */ }
  };
  ctx.settingsWindow.on('hide', () => syncFacePreview('window-hidden'));
  ctx.settingsWindow.on('minimize', () => syncFacePreview('window-minimized'));
  ctx.settingsWindow.on('show', () => {
    try {
      if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
        ctx.settingsWindow.webContents.send('avatar-face-preview-sync', { reason: 'window-shown' });
      }
    } catch (_) { /* */ }
  });
  ctx.settingsWindow.on('closed', () => {
    disableFacePreview();
    ctx.settingsWindow = null;
  });
}

async function startRehearsalPreviewServices() {
  ctx.ensureYtManager();
  const ytStarted = await ctx.ytManager.startServer();
  if (!ytStarted?.success) {
    return { success: false, error: ytStarted?.error || 'YouTube オーバーレイサーバーを起動できません' };
  }
  const av = ctx.ensureAvatarManager();
  await av.startServer().catch((e) => {
    console.warn('[Rehearsal] アバターサーバー起動:', e?.message || e);
  });
  return { success: true };
}

function fitRehearsalWindowZoom(win) {
  if (!win || win.isDestroyed()) return;
  const [cw, ch] = win.getContentSize();
  const zoom = Math.min(cw / 1920, ch / 1080);
  if (zoom > 0 && Number.isFinite(zoom)) {
    win.webContents.setZoomFactor(zoom);
  }
}

function wireRehearsalWindowChrome(win) {
  const refit = () => ctx.fitRehearsalWindowZoom(win);
  win.webContents.on('did-finish-load', refit);
  win.on('resize', refit);
}

async function grantRehearsalEditAccess(win) {
  const token = ctx.rehearsalEditToken;
  const port = ctx.activePorts.discordHttp;
  if (!token) throw new Error('リハーサル編集トークンがありません');
  await win.webContents.session.cookies.set({
    url: `http://127.0.0.1:${port}/`,
    name: rehearsalEditAuth.COOKIE_NAME,
    value: token,
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
  });
}

function createRehearsalPreviewWindow() {
  return ctx.startRehearsalPreviewServices().then(async (prep) => {
    if (!prep.success) return prep;

    const loadRehearsal = async () => {
      if (!ctx.rehearsalWindow || ctx.rehearsalWindow.isDestroyed()) return;
      await grantRehearsalEditAccess(ctx.rehearsalWindow);
      if (!ctx.rehearsalWindow || ctx.rehearsalWindow.isDestroyed()) return;
      await ctx.rehearsalWindow.loadURL(`http://127.0.0.1:${ctx.activePorts.discordHttp}/rehearsal?ts=${Date.now()}`);
    };

    if (ctx.rehearsalWindow && !ctx.rehearsalWindow.isDestroyed()) {
      ctx.rehearsalWindow.focus();
      await loadRehearsal();
      return { success: true };
    }

    ctx.rehearsalWindow = new BrowserWindow({
      width: 1280,
      height: 720,
      title: `リハーサルプレビュー — ${APP_DISPLAY_NAME}`,
      frame: true,
      resizable: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    ctx.wireRehearsalWindowChrome(ctx.rehearsalWindow);
    ctx.rehearsalWindow.on('closed', () => {
      ctx.rehearsalWindow = null;
    });
    try {
      await loadRehearsal();
    } catch (e) {
      if (ctx.rehearsalWindow && !ctx.rehearsalWindow.isDestroyed()) {
        ctx.rehearsalWindow.close();
      }
      return { success: false, error: e?.message || 'リハーサルを開けません' };
    }
    return { success: true };
  });
}

function createAvatarPreviewWindow() {
  if (ctx.avatarPreviewWindow && !ctx.avatarPreviewWindow.isDestroyed()) {
    ctx.avatarPreviewWindow.focus();
    return { success: true };
  }
  const st = ctx.avatarManager?.getStatus();
  if (!st?.serverRunning) {
    return { success: false, error: `アバターサーバーが起動していません（ポート${ctx.activePorts.avatar}）` };
  }
  ctx.avatarPreviewWindow = new BrowserWindow({
    width: 960,
    height: 520,
    title: 'アバタープレビュー',
    frame: true,
    resizable: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  ctx.avatarPreviewWindow.loadURL(`http://127.0.0.1:${ctx.activePorts.avatar}/preview`);
  ctx.avatarPreviewWindow.on('closed', () => { ctx.avatarPreviewWindow = null; });
  return { success: true };
}

  ctx.createOverlayWindow = createOverlayWindow;
  ctx.destroyOverlayWindow = destroyOverlayWindow;
  ctx.applyDesktopOverlayFromStore = applyDesktopOverlayFromStore;
  ctx.pushDashboardChatResync = pushDashboardChatResync;
  ctx.updateObsDashboardPolling = updateObsDashboardPolling;
  ctx.wireObsDashboardLifecycle = wireObsDashboardLifecycle;
  ctx.createDashboardWindow = createDashboardWindow;
  ctx.flushSettingsRendererMessages = flushSettingsRendererMessages;
  ctx.createSettingsWindow = createSettingsWindow;
  ctx.startRehearsalPreviewServices = startRehearsalPreviewServices;
  ctx.fitRehearsalWindowZoom = fitRehearsalWindowZoom;
  ctx.wireRehearsalWindowChrome = wireRehearsalWindowChrome;
  ctx.createRehearsalPreviewWindow = createRehearsalPreviewWindow;
  ctx.createAvatarPreviewWindow = createAvatarPreviewWindow;
}

module.exports = { attachWindows };
