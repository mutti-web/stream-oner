'use strict';

const { dialog } = require('electron');
const path = require('path');
const http = require('http');
const { WebSocketServer } = require('ws');
const { isPortAvailable } = require('./port-utils');
const staticFileCache = require('./static-file-cache');
const suiteLayout = require('./suite-layout');
const customCss = require('./custom-css');
const suitePorts = require('./suite-ports');
const rehearsalEditAuth = require('./rehearsal-edit-auth');

const SPEAKING_WS_THROTTLE_MS = 100;
const WS_HEARTBEAT_MS = 30_000;

function attachDiscordOverlayServer(ctx) {
function startWsHeartbeat() {
  if (ctx.wsHeartbeatTimer) return;
  ctx.wsHeartbeatTimer = setInterval(() => {
    ctx.wsClients.forEach((ws) => {
      if (ws.isAlive === false) {
        ws.terminate();
        ctx.wsClients.delete(ws);
        return;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) { /* ignore */ }
    });
  }, WS_HEARTBEAT_MS);
  if (typeof ctx.wsHeartbeatTimer.unref === 'function') ctx.wsHeartbeatTimer.unref();
}

function stopWsHeartbeat() {
  if (ctx.wsHeartbeatTimer) {
    clearInterval(ctx.wsHeartbeatTimer);
    ctx.wsHeartbeatTimer = null;
  }
}
function showPortConflictDialog(lines) {
  if (!lines.length) return;
  dialog.showMessageBox({
    type: 'warning',
    title: 'ポート競合',
    message: '設定したポートが既に使用されているため、一部の OBS 連携を開始できませんでした。',
    detail: suitePorts.formatPortConflictDetail(lines, ctx.activePorts),
    buttons: ['OK'],
  });
}

function startWebSocketServer(port) {
  if (ctx.wsServer) return;

  ctx.wsServer = new WebSocketServer({ port, host: '127.0.0.1' });

  ctx.wsServer.on('error', (e) => {
    console.error('[WS] サーバーエラー:', e.message);
    ctx.discordServerStatus.ws = { ok: false, error: e.message };
    try { ctx.wsServer?.close(); } catch (_) { /* ignore */ }
    ctx.wsServer = null;
    ctx.updateTrayMenu();
  });

  ctx.wsServer.on('listening', () => {
    console.log(`[WS] WebSocketサーバー起動: ws://127.0.0.1:${port}`);
    ctx.discordServerStatus.ws = { ok: true, error: null };
    ctx.startWsHeartbeat();
    ctx.updateTrayMenu();
  });

  ctx.wsServer.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ctx.wsClients.add(ws);
    console.log(`[WS] クライアント接続 (合計: ${ctx.wsClients.size})`);

    ws.on('close', () => {
      ctx.wsClients.delete(ws);
      console.log(`[WS] クライアント切断 (合計: ${ctx.wsClients.size})`);
    });

    ws.on('error', () => ctx.wsClients.delete(ws));

    // 接続直後に現在の状態を送信
    const status = ctx.isDiscordFeatureEnabled()
      ? (ctx.rpcManager?.getStatus() ?? { connected: false, state: 'disconnected' })
      : { connected: false, state: 'disconnected' };
    const users = ctx.isDiscordFeatureEnabled() ? (ctx.rpcManager?.getVoiceUsers() ?? []) : [];
    ws.send(JSON.stringify({ type: 'init', status, users }));
  });
}

/**
 * 全WebSocketクライアントにブロードキャストする
 * @param {Object} data
 */
function wsBroadcast(data) {
  if (data?.type === 'speaking-update' && data.data?.userId != null) {
    const uid = data.data.userId;
    const now = Date.now();
    const last = ctx.speakingWsLastSent.get(uid) || 0;
    if (now - last < SPEAKING_WS_THROTTLE_MS) return;
    ctx.speakingWsLastSent.set(uid, now);
  }
  const json = JSON.stringify(data);
  ctx.wsClients.forEach((ws) => {
    if (ws.readyState === 1 /* ws.OPEN */) {
      ws.send(json);
    }
  });
}

// ============================================================
// HTTPサーバー（OBSブラウザソース用HTML配信）
// ============================================================

function readHttpJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 65536) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function notifySuiteLayoutChanged() {
  const layout = suiteLayout.getLayout(ctx.store);
  if (ctx.settingsWindow && !ctx.settingsWindow.isDestroyed()) {
    ctx.settingsWindow.webContents.send('suite-layout-changed', layout);
  }
  ctx.broadcastSuiteFeaturesChanged();
}

function rejectUnauthorizedRehearsalEdit(req, res) {
  const auth = rehearsalEditAuth.authorizeRehearsalEdit(req, {
    boundPort: ctx.activePorts.discordHttp,
    token: ctx.rehearsalEditToken,
  });
  if (auth.ok) return false;
  req.resume();
  res.writeHead(auth.status);
  res.end(auth.error);
  return true;
}

function startHttpServer(port) {
  if (ctx.httpServer) return;
  if (!ctx.rehearsalEditToken) ctx.rehearsalEditToken = rehearsalEditAuth.createToken();

  ctx.httpServer = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];

    if (url === '/' || url === '/overlay') {
      staticFileCache.readUtf8(ctx.OBS_HTML, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('obs-overlay.html not found');
        } else {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          });
          res.end(suitePorts.injectDiscordWsPort(data, ctx.activePorts.discordWs));
        }
      });
      return;
    }

    if (url === '/suite' || url === '/rehearsal') {
      const htmlPath = url === '/rehearsal' ? ctx.REHEARSAL_HTML : ctx.SUITE_COMBINED_HTML;
      staticFileCache.readUtf8(htmlPath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('overlay html not found');
        } else {
          const isRehearsal = url === '/rehearsal';
          const html = suitePorts.injectOverlayFramePorts(
            suiteLayout.injectLayoutIntoHtml(
              data,
              suiteLayout.getLayout(ctx.store),
              { rehearsal: isRehearsal },
            ),
            ctx.activePorts,
            { rehearsal: isRehearsal },
          );
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          });
          res.end(html);
        }
      });
      return;
    }

    if (url === '/rehearsal-preview.js') {
      staticFileCache.readUtf8(path.join(__dirname, '../renderer/rehearsal-preview.js'), (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('not found');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(data);
        }
      });
      return;
    }

    if (url === '/rehearsal/layout' && req.method === 'GET') {
      const layout = suiteLayout.getLayout(ctx.store);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(layout));
      return;
    }

    if (url === '/rehearsal/layout' && req.method === 'POST') {
      if (rejectUnauthorizedRehearsalEdit(req, res)) return;
      ctx.readHttpJsonBody(req).then((body) => {
        const panel = String(body.panel || '');
        const patch = body.layout;
        if (!['discord', 'youtube', 'avatar'].includes(panel) || !patch || typeof patch !== 'object') {
          res.writeHead(400);
          res.end('invalid panel');
          return;
        }
        const current = suiteLayout.getLayout(ctx.store);
        current[panel] = suiteLayout.normalizeLayout({ [panel]: patch })[panel];
        suiteLayout.saveLayout(ctx.store, current);
        ctx.notifySuiteLayoutChanged();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      }).catch(() => {
        res.writeHead(400);
        res.end('bad json');
      });
      return;
    }

    if (url === '/rehearsal/focus' && req.method === 'POST') {
      if (rejectUnauthorizedRehearsalEdit(req, res)) return;
      ctx.readHttpJsonBody(req).then((body) => {
        const panel = String(body.panel || '');
        const map = { discord: 'suite-layout-discord', youtube: 'suite-layout-youtube', avatar: 'suite-layout-avatar' };
        ctx.createSettingsWindow({
          tab: 'overlay',
          messages: [{
            channel: 'focus-suite-layout-panel',
            data: { panel, sectionId: map[panel] },
          }],
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      }).catch(() => {
        res.writeHead(400);
        res.end('bad json');
      });
      return;
    }

    if (url === '/suite-flags') {
      const flags = ctx.getSuiteFeaturesSnapshot();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      });
      res.end(JSON.stringify(flags));
      return;
    }

    if (url === '/discord-overlay.css') {
      staticFileCache.readUtf8(ctx.DISCORD_CSS, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('discord-overlay.css not found');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
          res.end(data);
        }
      });
      return;
    }

    if (customCss.tryHandleCustomCssRoutes(url, res, ctx.store, staticFileCache)) return;

    res.writeHead(404);
    res.end('Not found');
  });

  ctx.httpServer.on('error', (e) => {
    console.error('[HTTP] サーバーエラー:', e.message);
    ctx.discordServerStatus.http = { ok: false, error: e.message };
    ctx.httpServer = null;
    ctx.updateTrayMenu();
  });

  ctx.httpServer.listen(port, '127.0.0.1', () => {
    console.log(`[HTTP] OBSオーバーレイ配信: http://127.0.0.1:${port}/overlay`);
    ctx.discordServerStatus.http = { ok: true, error: null };
    ctx.updateTrayMenu();
  });
}

  ctx.startWsHeartbeat = startWsHeartbeat;
  ctx.stopWsHeartbeat = stopWsHeartbeat;
  ctx.showPortConflictDialog = showPortConflictDialog;
  ctx.startWebSocketServer = startWebSocketServer;
  ctx.wsBroadcast = wsBroadcast;
  ctx.readHttpJsonBody = readHttpJsonBody;
  ctx.notifySuiteLayoutChanged = notifySuiteLayoutChanged;
  ctx.startHttpServer = startHttpServer;
}

module.exports = { attachDiscordOverlayServer };
