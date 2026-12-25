'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const { isPortAvailable } = require('./port-utils');
const staticFileCache = require('./static-file-cache');
const customCss = require('./custom-css');
const badgeIcons = require('./badge-icons');
const { createRendererStaticHandler } = require('./serve-renderer-static');

/**
 * YouTube オーバーレイ向け HTTP + WebSocket（取得ループとは独立）
 */
function isRehearsalSocket(req) {
  try {
    const url = new URL(req?.url || '/', 'http://127.0.0.1');
    return url.searchParams.has('rehearsal');
  } catch (_) {
    return false;
  }
}

class YoutubeOverlayServer {
  constructor({ port, htmlPath, store, getInitPacket, getRehearsalInitPacket, onRehearsalClientsChanged, onError }) {
    this._port = port;
    this._htmlPath = htmlPath;
    this._store = store;
    this._getInitPacket = getInitPacket;
    this._getRehearsalInitPacket = typeof getRehearsalInitPacket === 'function' ? getRehearsalInitPacket : getInitPacket;
    this._onRehearsalClientsChanged = typeof onRehearsalClientsChanged === 'function' ? onRehearsalClientsChanged : null;
    this._onError = onError;
    this._rendererDir = path.dirname(htmlPath);
    this._sharedDir = path.join(this._rendererDir, 'shared');
    this._tryStatic = createRendererStaticHandler(this._rendererDir, {
      '/youtube-overlay.js': 'youtube-overlay.js',
      '/shared/custom-css-loader.js': 'shared/custom-css-loader.js',
    });
    this._server = null;
    this._wss = null;
    this._clients = new Set();
    this._rehearsalClients = new Set();
  }

  get clients() {
    return this._clients;
  }

  get rehearsalClientCount() {
    return this._rehearsalClients.size;
  }

  isRunning() {
    return !!this._server;
  }

  _send(clients, data) {
    let json;
    try {
      json = JSON.stringify(data);
    } catch (e) {
      console.warn('[YT-WS] 送信データのシリアライズに失敗:', e.message);
      return;
    }
    for (const ws of clients) {
      if (ws.readyState !== ws.OPEN) continue;
      try {
        ws.send(json);
      } catch (e) {
        console.warn('[YT-WS] 送信失敗:', e.message);
      }
    }
  }

  broadcast(data) {
    this._send(this._clients, data);
  }

  /** リハーサル画面の YouTube パネルだけへ送る。本番オーバーレイには届かない。 */
  broadcastRehearsal(data) {
    this._send(this._rehearsalClients, data);
  }

  _notifyRehearsalClients() {
    this._onRehearsalClientsChanged?.(this._rehearsalClients.size);
  }

  async start() {
    if (this._server) return { success: true };

    if (!(await isPortAvailable(this._port))) {
      const err = `ポート ${this._port} は既に使用されています`;
      console.warn('[YT-HTTP]', err);
      return { success: false, error: err };
    }

    this._server = http.createServer((req, res) => {
      const url = req.url.split('?')[0];
      if (url === '/' || url === '/overlay') {
        staticFileCache.readUtf8(this._htmlPath, (err, data) => {
          if (err) {
            res.writeHead(404);
            res.end('youtube-overlay.html not found');
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
          }
        });
        return;
      }
      if (this._tryStatic(url, res)) return;
      if (url.startsWith('/shared/')) {
        const rel = path.normalize(url.slice('/shared/'.length));
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        const filePath = path.join(this._sharedDir, rel);
        if (!filePath.startsWith(this._sharedDir) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        staticFileCache.readUtf8(filePath, (err, data) => {
          if (err) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          const ext = path.extname(filePath).toLowerCase();
          const mime = ext === '.css' ? 'text/css; charset=utf-8'
            : ext === '.js' ? 'application/javascript; charset=utf-8'
              : 'text/plain; charset=utf-8';
          res.writeHead(200, { 'Content-Type': mime });
          res.end(data);
        });
        return;
      }
      if (customCss.tryHandleCustomCssRoutes(url, res, this._store, staticFileCache)) return;
      if (badgeIcons.tryHandleBadgeIconRoute(url, res, this._store, staticFileCache)) return;
      res.writeHead(404);
      res.end('Not Found');
    });

    this._wss = new WebSocketServer({ server: this._server });
    this._wss.on('connection', (ws, req) => {
      const rehearsal = isRehearsalSocket(req);
      const bucket = rehearsal ? this._rehearsalClients : this._clients;
      bucket.add(ws);
      console.log(`[YT-WS] ${rehearsal ? 'リハーサル' : '本番'}クライアント接続 (合計: ${bucket.size})`);
      try {
        const packet = rehearsal ? this._getRehearsalInitPacket() : this._getInitPacket();
        ws.send(JSON.stringify({ type: 'init', ...packet }));
      } catch (e) {
        console.warn('[YT-WS] init 送信失敗:', e.message);
      }
      if (rehearsal) this._notifyRehearsalClients();
      const drop = () => {
        if (!bucket.delete(ws)) return;
        console.log(`[YT-WS] クライアント切断 (合計: ${bucket.size})`);
        if (rehearsal) this._notifyRehearsalClients();
      };
      ws.on('close', drop);
      ws.on('error', drop);
    });

    this._server.on('error', (e) => {
      console.error('[YT-HTTP] サーバーエラー:', e.message);
      this.stop();
      this._onError?.(e.message);
    });

    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => {
          this._server.removeListener('listening', onListening);
          reject(e);
        };
        const onListening = () => {
          this._server.removeListener('error', onError);
          resolve();
        };
        this._server.once('error', onError);
        this._server.once('listening', onListening);
        this._server.listen(this._port, '127.0.0.1');
      });
    } catch (e) {
      this.stop();
      return { success: false, error: e.message || String(e) };
    }

    console.log(`[YT-HTTP] YouTube オーバーレイ: http://127.0.0.1:${this._port}/overlay`);
    return { success: true };
  }

  stop() {
    if (this._wss) {
      try { this._wss.close(); } catch (_) { /* ignore */ }
      this._wss = null;
    }
    if (this._server) {
      try { this._server.close(); } catch (_) { /* ignore */ }
      this._server = null;
    }
    this._clients.clear();
    this._rehearsalClients.clear();
    this._notifyRehearsalClients();
  }
}

module.exports = { YoutubeOverlayServer };
