'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RemoteSessionStore } = require('../src/main/remote-session-store');
const RemoteDashboardServer = require('../src/main/remote-dashboard-server');
const RemoteEventHub = require('../src/main/remote-event-hub');
const { isPortAvailable } = require('../src/main/port-utils');

function waitFor(predicate, timeoutMs = 1500) {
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
  for (let port = 39400; port < 39500; port += 1) {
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

describe('RemoteDashboardServer chat handshake hold', () => {
  let port;
  let hub;
  let server;
  let pin;
  let releaseState;
  let failNextState;

  before(async () => {
    port = await freePort();
    pin = '123456';
    const mem = memoryStore(pin);
    const store = new RemoteSessionStore(mem, { maxSessions: 4, maxWsPerSession: 2 });
    hub = new RemoteEventHub();
    failNextState = false;
    server = new RemoteDashboardServer({
      store: mem,
      sessionStore: store,
      hub,
      api: {
        getState: async () => {
          if (failNextState) {
            failNextState = false;
            throw new Error('state unavailable');
          }
          if (releaseState) await new Promise((resolve) => { releaseState.resolve = resolve; });
          return { recentMessages: [{ id: 'snap-1' }] };
        },
      },
      getConfig: () => ({
        enabled: true,
        port,
        bindHost: '127.0.0.1',
        sessionTtlHours: 24,
        maxSessions: 4,
        maxWsPerSession: 2,
      }),
      heartbeatMs: 60_000,
      stopWaitMs: 200,
    });
    const started = await server.start();
    assert.equal(started.success, true);
  });

  after(async () => {
    if (releaseState?.resolve) releaseState.resolve();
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

  function openSocket() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/remote/ws`);
    const messages = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(String(raw)));
    });
    return once(ws, 'open').then(() => ({ ws, messages }));
  }

  it('holds live events until the snapshot, then sends them in order', async () => {
    releaseState = {};
    const session = await login();
    const { ws, messages } = await openSocket();
    ws.send(JSON.stringify({ type: 'auth', token: session.token }));
    await waitFor(() => messages.some((m) => m.type === 'auth-ok'));
    assert.equal(messages.some((m) => m.type === 'state-snapshot'), false);
    assert.equal(messages.some((m) => m.type === 'yt-message'), false);

    hub.publish('yt-message', { id: 'live-1' });
    hub.flushRemoteChatNow();
    hub.publish('obs-mute-state-changed', { p1Muted: true });
    await waitFor(() => messages.some((m) => m.type === 'auth-ok'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(messages.map((m) => m.type), ['auth-ok']);

    releaseState.resolve();
    releaseState = null;
    await waitFor(() => messages.some((m) => m.type === 'yt-message'));
    assert.deepEqual(messages.map((m) => m.type), [
      'auth-ok',
      'state-snapshot',
      'yt-message',
      'obs-mute-state-changed',
    ]);
    assert.deepEqual(messages[1].data.recentMessages.map((m) => m.id), ['snap-1']);
    assert.equal(messages[2].data.id, 'live-1');
    ws.close();
  });

  it('closes the socket when the snapshot cannot be loaded', async () => {
    failNextState = true;
    const session = await login();
    const { ws, messages } = await openSocket();
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ type: 'auth', token: session.token }));
    const [code] = await closed;
    assert.equal(code, 4003);
    assert.equal(messages.some((m) => m.type === 'state-snapshot'), false);
    assert.equal(messages.some((m) => m.type === 'auth-fail'), true);
  });
});
