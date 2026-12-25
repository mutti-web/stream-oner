'use strict';

const obsEventDispatcher = require('./obs-event-dispatcher');
const { YT_K } = require('./store-keys');

function attachAppBridges(ctx) {
function ensureYtVideoAutofill() {
  if (!ctx.ytVideoAutofill) {
    const { createYoutubeVideoIdAutofill } = require('./youtube-video-id-autofill');
    ctx.ytVideoAutofill = createYoutubeVideoIdAutofill({
      isEnabled: ctx.isYoutubeFeatureEnabled,
      getOAuthStatus: () => ctx.ensureYtOAuthManager().getStatus(),
      resolveActiveBroadcasts: () => ctx.ensureYtLiveResolver().resolveActiveBroadcasts(),
      getCurrentVideoId: () => ctx.ytManager?.getConfig?.()?.videoId || ctx.store.get(YT_K.videoId, ''),
      saveVideoId: (videoId) => {
        ctx.ensureYtManager().saveConfig({ videoId });
        ctx.broadcastTimer?.onVideoIdChanged?.(videoId);
        ctx.broadcastYtConfigChanged();
      },
      isPollerRunning: () => !!ctx.ytManager?.getStatus?.()?.pollerRunning,
      notify: (result) => ctx.broadcastToDashboard('yt-video-autofill', result),
    });
  }
  return ctx.ytVideoAutofill;
}

function handleObsStreamingForVideoId(data) {
  const streaming = !!data?.streaming;
  if (streaming && !ctx.obsWasStreaming) {
    ctx.ensureYtVideoAutofill().onStreamingStarted().catch((err) => {
      console.warn('[YT] 動画 ID の自動入力に失敗:', err?.message || err);
    });
  } else if (!streaming && ctx.obsWasStreaming) {
    ctx.ytVideoAutofill?.onStreamingStopped();
  }
  ctx.obsWasStreaming = streaming;
}

function broadcastToOverlay(channel, data) {
  if (ctx.overlayWindow  && !ctx.overlayWindow.isDestroyed())  ctx.overlayWindow.webContents.send(channel, data);
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) ctx.settingsWindow.webContents.send(channel, data);
}

function attachObsBridge(service) {
  const forward = (channel) => (data) => ctx.broadcastToDashboard(channel, data);
  service.on('connection-changed', (data) => {
    ctx.broadcastToDashboard('obs-connection-changed', data);
    if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
      ctx.settingsWindow.webContents.send('obs-connection-changed', data);
    }
  });
  service.on('output-state-changed', (data) => {
    forward('obs-output-state-changed')(data);
    ctx.handleObsStreamingForVideoId(data);
  });
  service.on('scene-changed', forward('obs-scene-changed'));
  service.on('mute-state-changed', forward('obs-mute-state-changed'));
}

function setupAvatarBridge() {
  ctx.avatarManager.on('status-changed', (data) => {
    ctx.broadcastToDashboard('avatar-status-changed', data);
    if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
      ctx.settingsWindow.webContents.send('avatar-status-changed', data);
    }
    ctx.updateTrayMenu();
  });
  ctx.avatarManager.on('config-changed', (cfg) => {
    ctx.broadcastToDashboard('avatar-config-changed', {
      p1Label: cfg.p1Label,
      p2Label: cfg.p2Label,
    });
  });
  ctx.avatarManager.on('audio-levels', (levels) => {
    ctx.broadcastToDashboard('avatar-audio-levels', levels);
    if (!ctx.settingsWindow || ctx.settingsWindow.isDestroyed()) return;
    try {
      if (!ctx.settingsWindow.isVisible() || ctx.settingsWindow.isMinimized()) return;
    } catch (_) {
      return;
    }
    ctx.settingsWindow.webContents.send('avatar-audio-levels', levels);
  });
  ctx.avatarManager.on('face-preview', (preview) => {
    if (!ctx.settingsWindow || ctx.settingsWindow.isDestroyed()) return;
    try {
      if (!ctx.settingsWindow.isVisible() || ctx.settingsWindow.isMinimized()) return;
    } catch (_) {
      return;
    }
    ctx.settingsWindow.webContents.send('avatar-face-preview', preview);
  });
}

function sendToDashboardWindowOnly(channel, data) {
  if (!ctx.dashboardWindow || ctx.dashboardWindow.isDestroyed()) return;
  const throttleWhenHidden = channel === 'yt-message' || channel === 'yt-session-changed';
  if (throttleWhenHidden) {
    try {
      if (!ctx.dashboardWindow.isVisible() || ctx.dashboardWindow.isMinimized()) return;
    } catch (_) {
      return;
    }
  }
  try {
    ctx.dashboardWindow.webContents.send(channel, data);
  } catch (_) {}
}

function broadcastToDashboard(channel, data) {
  if (ctx.remoteHub) {
    ctx.remoteHub.publish(channel, data);
  } else {
    ctx.sendToDashboardWindowOnly(channel, data);
    ctx.remoteServer?.broadcastEvent(channel, data);
  }
}

function setupRpcBridge() {
  const ifDiscord = (handler) => (data) => {
    if (!ctx.isDiscordFeatureEnabled()) return;
    handler(data);
  };

  ctx.rpcManager.on('status-changed', (data) => {
    ctx.broadcastToDashboard('rpc-status-changed', data);
    if (!ctx.isDiscordFeatureEnabled()) return;
    ctx.broadcastToOverlay('rpc-status-changed', data);
    ctx.wsBroadcast({ type: 'status', data });
    ctx.updateTrayMenu();
  });

  ctx.rpcManager.on('channel-update', ifDiscord((data) => {
    ctx.broadcastToOverlay('channel-update', data);
    ctx.wsBroadcast({ type: 'channel-update', data });
  }));

  ctx.rpcManager.on('voice-state-update', ifDiscord((data) => {
    ctx.broadcastToOverlay('voice-state-update', data);
    ctx.wsBroadcast({ type: 'voice-state-update', data });
  }));

  ctx.rpcManager.on('speaking-update', ifDiscord((data) => {
    ctx.broadcastToOverlay('speaking-update', data);
    ctx.wsBroadcast({ type: 'speaking-update', data });
  }));
}

function setupYtBridge() {
  ctx.ytManager.on('status-changed', (data) => {
    const running = !!data.pollerRunning;
    if (running && !ctx.ytPollerWasRunning) {
      const vid = ctx.ytManager.getConfig()?.videoId || '';
      ctx.broadcastTimer?.onPollerStart(vid);
      ctx.ensureSessionLogManager().startSession(vid);
    } else if (!running && ctx.ytPollerWasRunning) {
      ctx.broadcastTimer?.onPollerStop();
      ctx.ensureSessionLogManager().endSession({ reason: 'poller-stop' });
    }
    ctx.ytPollerWasRunning = running;

    ctx.broadcastToOverlay('yt-status-changed', data);
    ctx.broadcastToDashboard('yt-status-changed', data);
    ctx.updateTrayMenu();
  });
  ctx.ytManager.on('message', (msg) => {
    try {
      if (!ctx.isYoutubeFeatureEnabled()) return;
      ctx.ensureSessionLogManager().recordMessage(msg);
      ctx.broadcastToDashboard('yt-message', msg);
      const rules = ctx.store.get(obsEventDispatcher.STORE_KEY, []);
      obsEventDispatcher.dispatchObsEventActions(rules, ctx.ensureObsService(), { type: 'message', msg });
    } catch (e) {
      console.warn('[YT] message 配信エラー:', e?.message || e);
    }
  });
  ctx.ytManager.on('message-deleted', (payload) => {
    try {
      if (!ctx.isYoutubeFeatureEnabled()) return;
      ctx.broadcastToDashboard('yt-message-deleted', payload);
    } catch (e) {
      console.warn('[YT] 削除配信エラー:', e?.message || e);
    }
  });
  ctx.ytManager.on('membership-event', (msg) => {
    try {
      if (!ctx.isYoutubeFeatureEnabled()) return;
      ctx.broadcastToDashboard('yt-membership', msg);
      const rules = ctx.store.get(obsEventDispatcher.STORE_KEY, []);
      obsEventDispatcher.dispatchObsEventActions(rules, ctx.ensureObsService(), { type: 'membership', msg });
    } catch (e) {
      console.warn('[YT] membership 配信エラー:', e?.message || e);
    }
  });
  ctx.ytManager.on('pin-changed', (list) => {
    if (!ctx.isYoutubeFeatureEnabled()) return;
    ctx.broadcastToDashboard('yt-pin-changed', list);
  });
  ctx.ytManager.on('session-changed', (participants) => {
    if (!ctx.isYoutubeFeatureEnabled()) return;
    ctx.broadcastToDashboard('yt-session-changed', participants);
  });
  ctx.ytManager.on('chat-buffer-cleared', () => {
    ctx.broadcastToDashboard('yt-chat-resync', []);
  });
}

  ctx.ensureYtVideoAutofill = ensureYtVideoAutofill;
  ctx.handleObsStreamingForVideoId = handleObsStreamingForVideoId;
  ctx.broadcastToOverlay = broadcastToOverlay;
  ctx.attachObsBridge = attachObsBridge;
  ctx.setupAvatarBridge = setupAvatarBridge;
  ctx.sendToDashboardWindowOnly = sendToDashboardWindowOnly;
  ctx.broadcastToDashboard = broadcastToDashboard;
  ctx.setupRpcBridge = setupRpcBridge;
  ctx.setupYtBridge = setupYtBridge;
}

module.exports = { attachAppBridges };
