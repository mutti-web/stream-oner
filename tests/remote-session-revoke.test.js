'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RemoteSessionStore } = require('../src/main/remote-session-store');
const RemoteDashboardServer = require('../src/main/remote-dashboard-server');
const { isPortAvailable } = require('../src/main/port-utils');

function waitFor(predicate, timeoutMs = 800) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('timeout'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function freePort() {
  for (let port = 39300; port < 39400; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error('no free test port');
}

function memoryStore(pin = '123456') {
  const secrets = { 'remote.pin': pin };
  return {
    getSecret: (key, fallback = '') => (secrets[key] != null ? secrets[key] : fallback),
    setSecret: (key, value) => { secrets[key] = value; },
    get: (_key, fallback) => fallback,
  };
}

describe('RemoteSessionStore revoke notifications', () => {
  it('notifies one session end and drops the token', () => {
    const ended = [];
    const store = new RemoteSessionStore(memoryStore(), {
      onSessionEnded: (payload) => ended.push(payload),
    });
    const created = store.createSession('123456', 'phone', '127.0.0.1', 'test');
    assert.equal(created.success, true);
    assert.equal(store.revokeSession(created.sessionId), true);
    assert.equal(store.validateToken(created.token), null);
    assert.deepEqual(ended, [{ sessionId: created.sessionId, reason: 'session revoked' }]);
  });

  it('notifies all sessions on PIN change', () => {
    const all = [];
    const store = new RemoteSessionStore(memoryStore(), {
      onAllSessionsEnded: (payload) => all.push(payload),
    });
    const created = store.createSession('123456', 'phone', '127.0.0.1', 'test');
    store.setPin('654321');
    assert.equal(store.validateToken(created.token), null);
    assert.deepEqual(all, [{ reason: 'pin changed' }]);
  });

  it('purges expired sessions without touching lastSeenAt on peek', () => {
    const ended = [];
    const store = new RemoteSessionStore(memoryStore(), {
      sessionTtlHours: 24,
      onSessionEnded: (payload) => ended.push(payload),
    });
    const created = store.createSession('123456', 'phone', '127.0.0.1', 'test');
    const rec = store.peekToken(created.token);
    const seen = rec.lastSeenAt;
    store.peekToken(created.token);
    store.isTokenActive(created.token);
    assert.equal(store.peekToken(created.token).lastSeenAt, seen);
    rec.expiresAt = Date.now() - 1;
    assert.equal(store.peekToken(created.token), null);
    assert.equal(store.isTokenActive(created.token), false);
    assert.equal(ended[0].reason, 'session expired');
    assert.equal(seen > 0, true);
  });

  it('unregisters a websocket after the session is already gone', () => {
    const store = new RemoteSessionStore(memoryStore());
    const created = store.createSession('123456', 'phone', '127.0.0.1', 'test');
    assert.equal(store.registerWs(created.token).ok, true);
    store.revokeSession(created.sessionId);
    assert.doesNotThrow(() => store.unregisterWs(created.token));
  });
});

describe('RemoteDashboardServer session revoke', () => {
  let port;
  let store;
  let server;
  let pin;

  before(async () => {
    port = await freePort();
    pin = '123456';
    const mem = memoryStore(pin);
    store = new RemoteSessionStore(mem, { maxSessions: 4, maxWsPerSession: 2 });
    server = new RemoteDashboardServer({
      store: mem,
      sessionStore: store,
      hub: { addRemoteSender: () => () => {} },
      api: { getState: async () => ({ ok: true }) },
      getConfig: () => ({
        enabled: true,
        port,
        bindHost: '127.0.0.1',
        sessionTtlHours: 24,
        maxSessions: 4,
        maxWsPerSession: 2,
      }),
      heartbeatMs: 40,
      stopWaitMs: 200,
    });
    store._onSessionEnded = ({ sessionId, reason }) => {
      server.closeSocketsForSession(sessionId, {
        error: reason === 'session expired' ? '認証が無効です' : 'セッションが無効です',
        reason,
      });
    };
    store._onAllSessionsEnded = ({ reason }) => {
      server.closeAllAuthenticatedSockets({
        error: 'セッションが無効です',
        reason,
      });
    };
    const started = await server.start();
    assert.equal(started.success, true);
  });

  after(async () => {
    await server.stop();
  });

  async function login() {
    const body = await fetch(`http://127.0.0.1:${port}/remote/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, deviceLabel: 'test-phone' }),
    }).then((res) => res.json());
    assert.equal(body.success, true);
    return body;
  }

  function openAuthedSocket(token) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/remote/ws`);
    const messages = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(String(raw)));
    });
    return once(ws, 'open').then(() => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      return waitFor(() => messages.some((m) => m.type === 'auth-ok')).then(() => ({ ws, messages }));
    });
  }

  it('closes the websocket after revoke and rejects the old token', async () => {
    const session = await login();
    const { ws, messages } = await openAuthedSocket(session.token);
    const closed = once(ws, 'close');
    store.revokeSession(session.sessionId);
    const [code] = await closed;
    assert.equal(code, 4003);
    assert.equal(messages.some((m) => m.type === 'auth-fail'), true);

    const state = await fetch(`http://127.0.0.1:${port}/remote/state`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(state.status, 401);

    const retry = new WebSocket(`ws://127.0.0.1:${port}/remote/ws`);
    const retryMessages = [];
    retry.on('message', (raw) => retryMessages.push(JSON.parse(String(raw))));
    await once(retry, 'open');
    retry.send(JSON.stringify({ type: 'auth', token: session.token }));
    const [retryCode] = await once(retry, 'close');
    assert.equal(retryCode, 4003);
    assert.equal(retryMessages.some((m) => m.type === 'auth-fail'), true);
  });

  it('closes every websocket when the PIN changes', async () => {
    const session = await login();
    const { ws } = await openAuthedSocket(session.token);
    const closed = once(ws, 'close');
    pin = store.regeneratePin();
    const [code] = await closed;
    assert.equal(code, 4003);
    const state = await fetch(`http://127.0.0.1:${port}/remote/state`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(state.status, 401);
  });

  it('closes an expired websocket on heartbeat', async () => {
    const session = await login();
    const { ws } = await openAuthedSocket(session.token);
    for (const rec of store._byToken.values()) {
      rec.expiresAt = Date.now() - 1;
    }
    const [code] = await once(ws, 'close');
    assert.equal(code, 4003);
  });

  it('does not deliver broadcasts after revoke even before close finishes', async () => {
    const session = await login();
    const { ws, messages } = await openAuthedSocket(session.token);
    store.revokeSession(session.sessionId);
    server.broadcastEvent('yt-message', { id: 'late' });
    await waitFor(() => ws.readyState === WebSocket.CLOSED || messages.some((m) => m.type === 'auth-fail'));
    assert.equal(messages.some((m) => m.type === 'yt-message'), false);
  });

  it('drops live sockets and tokens when the dashboard is disabled', async () => {
    const session = await login();
    const { ws } = await openAuthedSocket(session.token);
    const closed = once(ws, 'close');
    store.revokeAll('remote disabled');
    const [code] = await closed;
    assert.equal(code, 4003);
    assert.equal(store.validateToken(session.token), null);
    const state = await fetch(`http://127.0.0.1:${port}/remote/state`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(state.status, 401);
  });

  it('releases the port after disable revoke and stop', async () => {
    const session = await login();
    const { ws } = await openAuthedSocket(session.token);
    store.revokeAll('remote disabled');
    const started = Date.now();
    await server.stop();
    assert.equal(Date.now() - started < 2000, true);
    assert.equal(server.isRunning(), false);
    assert.equal(ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING, true);
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${port}/remote/ui-prefs`),
    );
    const restarted = await server.start();
    assert.equal(restarted.success, true);
    const state = await fetch(`http://127.0.0.1:${port}/remote/state`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(state.status, 401);
  });
});

describe('remote PIN rate limit ignores forwarded headers', () => {
  it('counts attempts by socket address even when X-Forwarded-For changes', async () => {
    const port = await freePort();
    const pin = '123456';
    const mem = memoryStore(pin);
    const store = new RemoteSessionStore(mem, { maxSessions: 4, maxWsPerSession: 2 });
    const server = new RemoteDashboardServer({
      store: mem,
      sessionStore: store,
      hub: { addRemoteSender: () => () => {} },
      api: { getState: async () => ({ ok: true }) },
      getConfig: () => ({
        enabled: true,
        port,
        bindHost: '127.0.0.1',
        sessionTtlHours: 24,
        maxSessions: 4,
        maxWsPerSession: 2,
      }),
      heartbeatMs: 40,
      stopWaitMs: 200,
    });
    const started = await server.start();
    assert.equal(started.success, true);
    try {
      let last;
      for (let i = 0; i < 6; i += 1) {
        last = await fetch(`http://127.0.0.1:${port}/remote/auth`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `203.0.113.${i + 1}`,
          },
          body: JSON.stringify({ pin: '000000', deviceLabel: 'xff-test' }),
        }).then((res) => res.json());
      }
      assert.match(String(last.error || ''), /試行回数/);
      const ok = await fetch(`http://127.0.0.1:${port}/remote/auth`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.20',
        },
        body: JSON.stringify({ pin, deviceLabel: 'xff-ok' }),
      }).then((res) => res.json());
      assert.equal(ok.success, false);
      assert.match(String(ok.error || ''), /試行回数/);
    } finally {
      await server.stop();
    }
  });
});

describe('remote disable and phone logout contracts', () => {
  it('applies the remote server when enabled or port changes even if a PIN is also saved', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/main/ipc-handlers.js'), 'utf8');
    const start = src.indexOf("ipcMain.handle('save-settings'");
    const end = src.indexOf("ipcMain.handle('open-css-file-dialog'");
    const body = src.slice(start, end);
    assert.match(body, /await ctx\.applyRemoteServerFromStore\(\)/);
    assert.doesNotMatch(body, /setPin\(settings\.remotePin\);\s*remoteNeedsRestart = false/);
    const applyStart = src.indexOf('async function applyRemoteServerFromStore()');
    const applyEnd = src.indexOf('async function syncManagersAfterStoreLayoutChange()');
    const applyBody = src.slice(applyStart, applyEnd);
    assert.match(applyBody, /revokeAll\('remote disabled'\)/);
    assert.match(applyBody, /await ctx\.remoteServer\?\.stop\(\)/);
  });

  it('logs the phone out on websocket close 4003', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/remote/remote-dashboard.js'), 'utf8');
    assert.match(src, /ev\.code === 4003/);
    assert.match(src, /logout\(\)/);
  });
});
