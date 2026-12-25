'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');
const { YoutubeOverlayServer } = require('../src/main/youtube-overlay-server');
const RehearsalMockFeed = require('../src/main/rehearsal-mock-feed');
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
  for (let port = 39100; port < 39200; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error('no free test port');
}

function openSocket(url) {
  const ws = new WebSocket(url);
  const messages = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(String(raw)));
  });
  return once(ws, 'open').then(() => ({ ws, messages }));
}

describe('rehearsal isolation', () => {
  let server;
  let port;

  before(async () => {
    port = await freePort();
    server = new YoutubeOverlayServer({
      port,
      htmlPath: path.join(__dirname, '../src/renderer/youtube-overlay.html'),
      store: { get: () => undefined },
      getInitPacket: () => ({ config: { display: { width: 400 } }, pins: [{ id: 'live-pin' }] }),
      getRehearsalInitPacket: () => ({ config: { display: { width: 400 } }, pins: [] }),
    });
    const started = await server.start();
    assert.equal(started.success, true);
  });

  after(() => {
    server?.stop();
  });

  it('keeps production chat off the rehearsal socket and mocks off the live overlay', async () => {
    const live = await openSocket(`ws://127.0.0.1:${port}`);
    const rehearsal = await openSocket(`ws://127.0.0.1:${port}/?rehearsal=1`);
    await waitFor(() => live.messages.length > 0 && rehearsal.messages.length > 0);

    assert.equal(live.messages[0].pins[0].id, 'live-pin');
    assert.deepEqual(rehearsal.messages[0].pins, []);

    server.broadcast({ type: 'message', data: { id: 'live-1' } });
    server.broadcastRehearsal({ type: 'message', data: { id: 'rehearsal-1' } });
    await waitFor(() => live.messages.some((m) => m.data?.id === 'live-1')
      && rehearsal.messages.some((m) => m.data?.id === 'rehearsal-1'));

    assert.equal(live.messages.some((m) => m.data?.id === 'rehearsal-1'), false);
    assert.equal(rehearsal.messages.some((m) => m.data?.id === 'live-1'), false);

    live.ws.close();
    rehearsal.ws.close();
  });

  it('reports rehearsal client count on connect and disconnect', async () => {
    const counts = [];
    const isolatedPort = await freePort();
    const isolated = new YoutubeOverlayServer({
      port: isolatedPort,
      htmlPath: path.join(__dirname, '../src/renderer/youtube-overlay.html'),
      store: { get: () => undefined },
      getInitPacket: () => ({ config: {}, pins: [] }),
      onRehearsalClientsChanged: (count) => counts.push(count),
    });
    const started = await isolated.start();
    assert.equal(started.success, true);
    try {
      const rehearsal = await openSocket(`ws://127.0.0.1:${isolatedPort}/?rehearsal=1`);
      await waitFor(() => counts.includes(1));
      rehearsal.ws.close();
      await waitFor(() => counts.at(-1) === 0);
    } finally {
      isolated.stop();
    }
  });

  it('loads the rehearsal YouTube frame with the rehearsal query before scripts run', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/renderer/rehearsal-preview.html'), 'utf8');
    assert.match(html, /id="layer-youtube"[^>]*src="[^"]*\/overlay\?rehearsal=1"/);
  });

  it('delivers mock messages only to the rehearsal sink', async () => {
    const delivered = [];
    const feed = new RehearsalMockFeed({
      deliverRehearsalMessage: (msg) => delivered.push(msg?.id),
    });
    feed.start();
    await waitFor(() => delivered.length > 0, 1500);
    feed.stop();
    assert.ok(delivered[0]);
  });
});
