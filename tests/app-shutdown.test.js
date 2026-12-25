'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHUTDOWN_TIMEOUT_MS,
  shouldHideOverlayOnClose,
  runAppShutdown,
  attachAppShutdown,
} = require('../src/main/app-shutdown');
const { SimpleStore } = require('../src/main/simple-store');
const http = require('node:http');
const { RemoteSessionStore } = require('../src/main/remote-session-store');
const RemoteDashboardServer = require('../src/main/remote-dashboard-server');
const { isPortAvailable } = require('../src/main/port-utils');

describe('app shutdown', () => {
  it('hides the overlay on close only while the app stays running', () => {
    assert.equal(shouldHideOverlayOnClose(false), true);
    assert.equal(shouldHideOverlayOnClose(true), false);
  });

  it('uses a 4000 ms shutdown timeout', () => {
    assert.equal(SHUTDOWN_TIMEOUT_MS, 4000);
  });

  it('saves overlay bounds, stops services, ends the session, then flushes', async () => {
    const order = [];
    const bounds = { x: 8, y: 12, width: 320, height: 480 };
    const ctx = {
      overlayWindow: {
        isDestroyed: () => false,
        getBounds: () => bounds,
      },
      store: {
        set(key, val) {
          order.push(['store.set', key, val]);
        },
        async flush() {
          order.push(['store.flush']);
        },
      },
      rpcManager: {
        async disconnect() {
          order.push(['rpc']);
        },
      },
      stopWsHeartbeat() {
        order.push(['heartbeat']);
      },
      httpServer: {
        close(cb) {
          order.push(['http']);
          cb();
        },
      },
      wsServer: {
        close(cb) {
          order.push(['ws']);
          cb();
        },
      },
      wsClients: new Set(),
      ytManager: {
        stopServer() {
          order.push(['youtube']);
        },
      },
      avatarManager: {
        stopServer() {
          order.push(['avatar']);
        },
      },
      obsService: {
        disconnect() {
          order.push(['obs']);
        },
      },
      remoteServer: {
        async stop() {
          order.push(['remote']);
        },
      },
      sessionLogManager: {
        endSession(opts) {
          order.push(['session', opts.reason]);
        },
      },
    };

    await runAppShutdown(ctx);

    assert.deepEqual(order.map((item) => item[0]), [
      'store.set',
      'rpc',
      'heartbeat',
      'http',
      'ws',
      'youtube',
      'avatar',
      'obs',
      'remote',
      'session',
      'store.flush',
    ]);
    assert.deepEqual(order[0], ['store.set', 'overlayBounds', bounds]);
    assert.deepEqual(order.at(-2), ['session', 'quit']);
  });

  it('continues shutdown after a step fails', async () => {
    const order = [];
    await runAppShutdown({
      rpcManager: {
        disconnect() {
          throw new Error('rpc failed');
        },
      },
      remoteServer: {
        async stop() {
          order.push('remote');
        },
      },
      store: {
        async flush() {
          order.push('flush');
        },
      },
    });
    assert.deepEqual(order, ['remote', 'flush']);
  });

  it('lets a second instance quit without running shutdown', async () => {
    const handlers = [];
    const app = {
      on(name, handler) {
        if (name === 'before-quit') handlers.push(handler);
      },
      exit() {
        throw new Error('second instance must not force exit');
      },
    };
    const ctx = { isAppQuitting: false };
    attachAppShutdown(ctx, { app, ownsInstance: () => false });

    let prevented = false;
    handlers[0]({ preventDefault() { prevented = true; } });
    await Promise.resolve();

    assert.equal(prevented, false);
    assert.equal(ctx.isAppQuitting, false);
  });

  it('runs shutdown once and exits after the owner quits', async () => {
    const handlers = [];
    let exits = 0;
    const app = {
      on(name, handler) {
        if (name === 'before-quit') handlers.push(handler);
      },
      exit(code) {
        assert.equal(code, 0);
        exits += 1;
      },
    };
    const ctx = {
      isAppQuitting: false,
      store: {
        async flush() {},
      },
    };
    attachAppShutdown(ctx, { app, ownsInstance: () => true });

    let prevented = 0;
    const event = { preventDefault() { prevented += 1; } };
    handlers[0](event);
    handlers[0](event);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(prevented, 2);
    assert.equal(ctx.isAppQuitting, true);
    assert.equal(exits, 1);
  });

  it('waits for an in-flight store save before flush resolves', async () => {
    const store = Object.create(SimpleStore.prototype);
    let saved = false;
    store._saveChain = new Promise((resolve) => {
      setTimeout(() => {
        saved = true;
        resolve();
      }, 20);
    });

    await store.flush();
    assert.equal(saved, true);
  });

  it('stops the remote dashboard while a keep-alive request is open', async () => {
    let port = 0;
    for (let candidate = 39400; candidate < 39500; candidate += 1) {
      if (await isPortAvailable(candidate)) {
        port = candidate;
        break;
      }
    }
    assert.ok(port);
    const mem = {
      getSecret: (_key, fallback = '') => fallback,
      setSecret() {},
      get: (_key, fallback) => fallback,
    };
    const server = new RemoteDashboardServer({
      store: mem,
      sessionStore: new RemoteSessionStore(mem),
      hub: { addRemoteSender: () => () => {} },
      api: { getState: async () => ({ ok: true }) },
      getConfig: () => ({
        enabled: true,
        port,
        bindHost: '127.0.0.1',
        sessionTtlHours: 24,
        maxSessions: 2,
        maxWsPerSession: 1,
      }),
    });
    const started = await server.start();
    assert.equal(started.success, true);

    const agent = new http.Agent({ keepAlive: true });
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });

    const startedAt = Date.now();
    await server.stop();
    agent.destroy();
    assert.ok(Date.now() - startedAt < 1500);
  });

  it('keeps tray quit on the shared quit path', () => {
    const tray = fs.readFileSync(path.join(__dirname, '../src/main/tray.js'), 'utf8');
    const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
    assert.match(tray, /label: '終了', click: \(\) => app\.quit\(\)/);
    assert.doesNotMatch(tray, /app\.exit\(0\)/);
    assert.match(main, /attachAppShutdown\(ctx,/);
    assert.doesNotMatch(main, /app\.on\('before-quit'/);
  });
});
