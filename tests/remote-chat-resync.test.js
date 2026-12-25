'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const WebSocket = require('ws');
const { RemoteSessionStore } = require('../src/main/remote-session-store');
const RemoteDashboardServer = require('../src/main/remote-dashboard-server');
const RemoteDashboardApi = require('../src/main/remote-dashboard-api');
const RemoteEventHub = require('../src/main/remote-event-hub');
const { YoutubeChatState } = require('../src/main/youtube-chat-state');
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
  for (let port = 39500; port < 39600; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error('no free test port');
}

function memoryStore(pin = '123456') {
  const data = {};
  const secrets = { 'remote.pin': pin };
  return {
    getSecret: (key, fallback = '') => (secrets[key] != null ? secrets[key] : fallback),
    setSecret: (key, value) => { secrets[key] = value; },
    get: (key, fallback) => (Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback),
    set: (key, value) => { data[key] = value; },
  };
}

describe('Remote chat buffer clear resync', () => {
  let port;
  let hub;
  let chatState;
  let server;
  const pin = '123456';

  before(async () => {
    port = await freePort();
    const mem = memoryStore(pin);
    const store = new RemoteSessionStore(mem, { maxSessions: 4, maxWsPerSession: 2 });
    hub = new RemoteEventHub();
    chatState = new YoutubeChatState(mem);
    chatState._onBufferCleared = () => hub.publish('yt-chat-resync', []);
    const api = new RemoteDashboardApi(() => ({
      store: mem,
      hub,
      ytManager: {
        getStatus: () => ({ pollerRunning: false, serverRunning: true }),
        getConfig: () => ({ videoId: '', hasApiKey: false }),
        getPinnedMessages: () => [],
        getRecentMessages: () => chatState.getRecentMessages(),
        getSessionParticipants: () => [],
      },
      getSuiteFeaturesSnapshot: () => ({ dashboardChatLimit: 500 }),
      getVideoAutofill: () => ({ status: 'idle', seq: 0, message: '' }),
    }));
    server = new RemoteDashboardServer({
      store: mem,
      sessionStore: store,
      hub,
      api,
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
    await server.stop();
  });

  it('drops queued chat and sends an empty resync after the buffer is cleared', async () => {
    chatState.rememberMessage({ id: 'old-1' });
    const auth = await fetch(`http://127.0.0.1:${port}/remote/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, deviceLabel: 'test-phone' }),
    }).then((res) => res.json());
    assert.equal(auth.success, true);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/remote/ws`);
    const messages = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(String(raw)));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', token: auth.token }));
    await waitFor(() => messages.some((m) => m.type === 'state-snapshot'));
    const snapshot = messages.find((m) => m.type === 'state-snapshot');
    assert.deepEqual(snapshot.data.recentMessages.map((m) => m.id), ['old-1']);

    hub.publish('yt-message', { id: 'queued-1' });
    chatState.clearRecentMessages();
    hub.flushRemoteChatNow();
    await waitFor(() => messages.some((m) => m.type === 'yt-chat-resync'));

    const resyncIndex = messages.findIndex((m) => m.type === 'yt-chat-resync');
    assert.equal(Array.isArray(messages[resyncIndex].data), true);
    assert.equal(messages[resyncIndex].data.length, 0);
    assert.equal(
      messages.slice(resyncIndex + 1).some((m) => m.type === 'yt-message' && m.data?.id === 'queued-1'),
      false,
    );

    const state = await fetch(`http://127.0.0.1:${port}/remote/state`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    }).then((res) => res.json());
    assert.equal(state.success, true);
    assert.equal(state.state.recentMessages.length, 0);
    ws.close();
  });
});
