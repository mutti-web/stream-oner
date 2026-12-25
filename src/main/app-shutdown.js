'use strict';

const SHUTDOWN_TIMEOUT_MS = 4000;

function shouldHideOverlayOnClose(isAppQuitting) {
  return !isAppQuitting;
}

function closeWithCallback(target, label) {
  if (!target || typeof target.close !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    try {
      target.close(() => resolve());
    } catch (e) {
      console.warn(`[Main] 終了処理 ${label}:`, e.message);
      resolve();
    }
  });
}

function closeHttpServer(server) {
  if (!server) return Promise.resolve();
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch (e) {
    console.warn('[Main] 終了処理 Discord HTTP 接続:', e.message);
  }
  return closeWithCallback(server, 'Discord HTTP');
}

function closeWsServer(wss, clients) {
  if (clients && typeof clients.forEach === 'function') {
    clients.forEach((ws) => {
      try { ws.terminate(); } catch (_) { /* ignore */ }
    });
    if (typeof clients.clear === 'function') clients.clear();
  }
  return closeWithCallback(wss, 'Discord WS');
}

async function runStep(label, step) {
  try {
    await step();
  } catch (e) {
    console.warn(`[Main] 終了処理 ${label}:`, e.message);
  }
}

async function runAppShutdown(ctx) {
  await runStep('オーバーレイ位置', async () => {
    if (ctx.overlayWindow && !ctx.overlayWindow.isDestroyed()) {
      ctx.store?.set?.('overlayBounds', ctx.overlayWindow.getBounds());
    }
  });

  await runStep('RPC', () => ctx.rpcManager?.disconnect?.());
  await runStep('Discord WS ハートビート', () => ctx.stopWsHeartbeat?.());
  await runStep('Discord HTTP', () => closeHttpServer(ctx.httpServer));
  await runStep('Discord WS', () => closeWsServer(ctx.wsServer, ctx.wsClients));
  await runStep('YouTube', () => ctx.ytManager?.stopServer?.());
  await runStep('Avatar', () => ctx.avatarManager?.stopServer?.());
  await runStep('OBS', () => ctx.obsService?.disconnect?.());
  await runStep('Remote', () => ctx.remoteServer?.stop?.());
  await runStep('SessionLog', () => ctx.sessionLogManager?.endSession?.({ reason: 'quit' }));
  await runStep('Store', () => ctx.store?.flush?.());
}

function attachAppShutdown(ctx, { app, ownsInstance }) {
  let shutdownStarted = false;
  let exitScheduled = false;

  const finish = () => {
    if (exitScheduled) return;
    exitScheduled = true;
    app.exit(0);
  };

  app.on('before-quit', (event) => {
    if (!ownsInstance()) return;

    event.preventDefault();
    if (shutdownStarted) return;
    shutdownStarted = true;
    ctx.isAppQuitting = true;

    const timer = setTimeout(() => {
      console.warn('[Main] 終了処理が時間内に終わらなかったため終了します');
      // 停止待ちが長引いても、進行中ログと設定保存は残してから終了する
      try {
        ctx.sessionLogManager?.endSession?.({ reason: 'quit' });
      } catch (e) {
        console.warn('[Main] 終了処理 SessionLog:', e.message);
      }
      const flushCap = setTimeout(() => finish(), 1000);
      Promise.resolve()
        .then(() => ctx.store?.flush?.())
        .catch((e) => {
          console.warn('[Main] 終了処理 Store:', e.message);
        })
        .finally(() => {
          clearTimeout(flushCap);
          finish();
        });
    }, SHUTDOWN_TIMEOUT_MS);

    runAppShutdown(ctx)
      .catch((e) => {
        console.warn('[Main] 終了処理:', e.message);
      })
      .finally(() => {
        clearTimeout(timer);
        finish();
      });
  });
}

module.exports = {
  SHUTDOWN_TIMEOUT_MS,
  shouldHideOverlayOnClose,
  runAppShutdown,
  attachAppShutdown,
};
