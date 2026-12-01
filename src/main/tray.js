'use strict';

const { Tray, Menu, nativeImage, app } = require('electron');
const fs = require('fs');
const { APP_DISPLAY_NAME } = require('./app-chrome');

function attachTray(ctx) {
function refreshTrayToolTip() {
  if (!ctx.tray) return;
  ctx.tray.setToolTip(`${APP_DISPLAY_NAME}\nダブルクリック: ダッシュボードを開く`);
}

function handleTrayDoubleClick() {
  ctx.createDashboardWindow();
}

function createTray() {
  const icon = fs.existsSync(ctx.ICON_PATH)
    ? nativeImage.createFromPath(ctx.ICON_PATH)
    : nativeImage.createEmpty();
  ctx.tray = new Tray(icon);
  ctx.refreshTrayToolTip();
  ctx.updateTrayMenu();
  ctx.tray.on('double-click', ctx.handleTrayDoubleClick);
}

function getPortWarningMenuItems() {
  const items = [];
  if (ctx.discordServerStatus.http.ok === false) {
    items.push({
      label: `注意: ポート ${ctx.activePorts.discordHttp} 使用中 (Discord OBS)`,
      enabled: false,
    });
  }
  if (ctx.discordServerStatus.ws.ok === false) {
    items.push({
      label: `注意: ポート ${ctx.activePorts.discordWs} 使用中 (Discord WS)`,
      enabled: false,
    });
  }
  const ytSt = ctx.ytManager?.getStatus();
  if (ytSt && !ytSt.serverRunning && ytSt.error) {
    items.push({
      label: `注意: ポート ${ctx.activePorts.youtube} — ${ytSt.error}`,
      enabled: false,
    });
  }
  const avSt = ctx.avatarManager?.getStatus();
  if (avSt && !avSt.serverRunning && avSt.error) {
    items.push({
      label: `注意: ポート ${ctx.activePorts.avatar} — ${avSt.error}`,
      enabled: false,
    });
  }
  if (items.length) items.push({ type: 'separator' });
  return items;
}

function copyTrayUrlToClipboard(url, tooltipMessage) {
  const { clipboard } = require('electron');
  clipboard.writeText(url);
  ctx.tray.setToolTip(tooltipMessage || 'URLをコピーしました！');
  setTimeout(() => ctx.refreshTrayToolTip(), 2000);
}

function buildObsUrlSubmenu() {
  return [
    {
      label: '統合 URL（推奨）',
      click: () => ctx.copyTrayUrlToClipboard(`http://127.0.0.1:${ctx.activePorts.discordHttp}/suite`, '統合 URL をコピーしました！'),
    },
    { type: 'separator' },
    {
      label: 'Discord 個別',
      click: () => ctx.copyTrayUrlToClipboard(`http://127.0.0.1:${ctx.activePorts.discordHttp}/overlay`),
    },
    {
      label: 'YouTube 個別',
      click: () => ctx.copyTrayUrlToClipboard(`http://127.0.0.1:${ctx.activePorts.youtube}/overlay`),
    },
    {
      label: 'アバター 個別',
      click: () => ctx.copyTrayUrlToClipboard(`http://127.0.0.1:${ctx.activePorts.avatar}/overlay`),
    },
  ];
}

function buildDesktopOverlaySubmenu() {
  const overlayVisible = !!(ctx.overlayWindow && !ctx.overlayWindow.isDestroyed() && ctx.overlayWindow.isVisible());
  return [
    {
      label: overlayVisible ? '隠す' : '表示',
      click: ctx.toggleOverlayVisibility,
    },
    {
      label: ctx.isClickThrough ? 'クリック透過: ON' : 'クリック透過: OFF',
      click: ctx.toggleClickThrough,
    },
    {
      label: ctx.isPositionLocked ? '位置ロック: ON' : '位置ロック: OFF',
      click: ctx.togglePositionLock,
    },
  ];
}

async function trayToggleYtPoller() {
  ctx.ensureYtManager();
  const running = !!ctx.ytManager?.getStatus()?.pollerRunning;
  if (running) {
    ctx.ytManager.stopPoller();
    ctx.updateTrayMenu();
    return;
  }
  try {
    const coord = ctx.ensureYtChatStartCoordinator();
    const prep = await coord.prepareStart();
    if (prep.step === 'start_manual' && prep.videoId) {
      await coord.confirmStart(prep.videoId);
      ctx.updateTrayMenu();
      return;
    }
    if (prep.step === 'confirm_single' && prep.broadcast?.videoId) {
      const { dialog } = require('electron');
      const title = prep.broadcast.title || prep.broadcast.videoId;
      const res = await dialog.showMessageBox({
        type: 'question',
        buttons: ['開始', 'キャンセル'],
        defaultId: 0,
        cancelId: 1,
        title: 'チャット取得',
        message: 'この配信のチャットを取得しますか？',
        detail: title,
      });
      if (res.response === 0) {
        await coord.confirmStart(prep.broadcast.videoId);
      }
      ctx.updateTrayMenu();
      return;
    }
    // 確認 UI が必要な場合はダッシュボードへ
    ctx.createDashboardWindow();
  } catch (e) {
    console.warn('[Tray] チャット取得開始失敗:', e.message);
    ctx.createDashboardWindow();
  }
  ctx.updateTrayMenu();
}

function updateTrayMenu() {
  if (!ctx.tray) return;
  const ytSt = ctx.ytManager?.getStatus() ?? { pollerRunning: false };
  const ytRunning = !!ytSt.pollerRunning;
  const discordOn = ctx.isDiscordFeatureEnabled();

  ctx.tray.setContextMenu(Menu.buildFromTemplate([
    ...ctx.getPortWarningMenuItems(),
    { label: APP_DISPLAY_NAME, enabled: false },
    { label: 'ダブルクリック: ダッシュボードを開く', enabled: false },
    { type: 'separator' },
    { label: 'ダッシュボード', click: ctx.createDashboardWindow },
    { label: '設定', click: () => ctx.createSettingsWindow() },
    { label: 'リハーサル', click: () => { ctx.createRehearsalPreviewWindow().catch(() => {}); } },
    { type: 'separator' },
    {
      label: ytRunning ? 'チャット取得を停止' : 'チャット取得を開始',
      click: () => { ctx.trayToggleYtPoller(); },
    },
    {
      label: 'OBS URL をコピー',
      submenu: ctx.buildObsUrlSubmenu(),
    },
    { type: 'separator' },
    {
      label: 'デスクトップ透過',
      submenu: ctx.buildDesktopOverlaySubmenu(),
      visible: discordOn,
    },
    {
      label: 'Discord RPC を再接続',
      click: () => { if (discordOn) ctx.ensureRpcManager().reconnect(); },
      visible: discordOn,
    },
    { type: 'separator' },
    { label: '終了', click: () => app.exit(0) },
  ]));
}

function toggleOverlayVisibility() {
  if (!ctx.overlayWindow || ctx.overlayWindow.isDestroyed()) {
    ctx.createOverlayWindow();
    if (ctx.overlayWindow && !ctx.overlayWindow.isDestroyed()) ctx.overlayWindow.show();
    ctx.updateTrayMenu();
    return;
  }
  ctx.overlayWindow.isVisible() ? ctx.overlayWindow.hide() : ctx.overlayWindow.show();
  ctx.updateTrayMenu();
}

function toggleClickThrough() {
  ctx.isClickThrough = !ctx.isClickThrough;
  ctx.overlayWindow?.setIgnoreMouseEvents(ctx.isClickThrough, { forward: true });
  ctx.overlayWindow?.webContents.send('click-through-changed', ctx.isClickThrough);
  ctx.updateTrayMenu();
  ctx.store.set('isClickThrough', ctx.isClickThrough);
}

function togglePositionLock() {
  ctx.isPositionLocked = !ctx.isPositionLocked;
  ctx.overlayWindow?.setMovable(!ctx.isPositionLocked);
  ctx.overlayWindow?.setResizable(!ctx.isPositionLocked);
  ctx.overlayWindow?.webContents.send('position-lock-changed', ctx.isPositionLocked);
  ctx.updateTrayMenu();
  ctx.store.set('isPositionLocked', ctx.isPositionLocked);
}

  ctx.refreshTrayToolTip = refreshTrayToolTip;
  ctx.handleTrayDoubleClick = handleTrayDoubleClick;
  ctx.createTray = createTray;
  ctx.getPortWarningMenuItems = getPortWarningMenuItems;
  ctx.copyTrayUrlToClipboard = copyTrayUrlToClipboard;
  ctx.buildObsUrlSubmenu = buildObsUrlSubmenu;
  ctx.buildDesktopOverlaySubmenu = buildDesktopOverlaySubmenu;
  ctx.trayToggleYtPoller = trayToggleYtPoller;
  ctx.updateTrayMenu = updateTrayMenu;
  ctx.toggleOverlayVisibility = toggleOverlayVisibility;
  ctx.toggleClickThrough = toggleClickThrough;
  ctx.togglePositionLock = togglePositionLock;
}

module.exports = { attachTray };
