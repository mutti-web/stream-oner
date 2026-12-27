'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const YouTubeChatPoller = require('../src/main/youtube-api.js');
const { classifyChatConnectError } = YouTubeChatPoller;

function waitFor(predicate, timeoutMs = 500) {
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
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe('A4 chat lifecycle', () => {
  it('classifies not-live, missing video, quota, and auth errors', () => {
    assert.equal(classifyChatConnectError({ message: 'ライブ配信中の動画ではありません（または既に終了）' }), 'not_live');
    assert.equal(classifyChatConnectError({ message: '動画が見つかりません: abc' }), 'not_found');
    assert.equal(classifyChatConnectError({ statusCode: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' }), 'quota');
    assert.equal(classifyChatConnectError({ statusCode: 401, message: 'unauthorized' }), 'auth');
  });

  it('waits while the video is not live, then starts', async () => {
    const phases = [];
    const poller = new YouTubeChatPoller({
      chatSource: 'dataapi',
      apiKey: 'test-key',
      videoId: 'vid',
      connectWaitMinMs: 5,
      connectWaitStepMs: 5,
      connectWaitMaxMs: 10,
      onPhaseChange: (phase) => phases.push(phase),
    }, () => {}, () => {});
    let calls = 0;
    poller._fetchLiveChatIdDataApi = async () => {
      calls += 1;
      if (calls < 3) throw new Error('ライブ配信中の動画ではありません（または既に終了）');
      return 'chat-1';
    };
    poller._poll = async () => {};
    await poller.start();
    assert.equal(poller.liveChatId, 'chat-1');
    assert.equal(poller.phase, 'running');
    assert.equal(phases.includes('waiting'), true);
    poller.stop();
  });

  it('stops waiting when the user stops the poller', async () => {
    const poller = new YouTubeChatPoller({
      chatSource: 'dataapi',
      apiKey: 'test-key',
      videoId: 'vid',
      connectWaitMinMs: 30,
      connectWaitStepMs: 30,
      connectWaitMaxMs: 30,
    }, () => {}, () => {});
    poller._fetchLiveChatIdDataApi = async () => {
      throw new Error('ライブ配信中の動画ではありません（または既に終了）');
    };
    const started = poller.start();
    await waitFor(() => poller.phase === 'waiting');
    poller.stop();
    await started;
    assert.equal(poller.running, false);
    assert.equal(poller.phase, null);
  });

  it('gives up after repeated missing videos', async () => {
    const poller = new YouTubeChatPoller({
      chatSource: 'dataapi',
      apiKey: 'test-key',
      videoId: 'missing',
      connectWaitMinMs: 5,
      connectWaitStepMs: 5,
      connectWaitMaxMs: 5,
      videoNotFoundLimit: 3,
    }, () => {}, () => {});
    let calls = 0;
    poller._fetchLiveChatIdDataApi = async () => {
      calls += 1;
      throw new Error('動画が見つかりません: missing');
    };
    await assert.rejects(() => poller.start(), /動画が見つかりません/);
    assert.equal(calls, 3);
    assert.equal(poller.running, false);
  });

  it('marks reconnecting, then notifies the manager when retries are exhausted', async () => {
    let ended = null;
    const phases = [];
    const poller = new YouTubeChatPoller({
      onPhaseChange: (phase) => phases.push(phase),
    }, () => {}, (reason) => { ended = reason; });
    poller.running = true;
    poller.useDataApi = true;
    poller.useStream = true;
    poller.MAX_RETRY = 1;
    poller.retryCount = 1;
    await poller._handlePollError({ statusCode: 500, message: 'stream failed' });
    assert.equal(ended, 'error');
    assert.equal(poller.running, false);
    assert.equal(phases.includes('reconnecting'), true);
  });

  it('does not resume after chat end', async () => {
    let ended = null;
    const poller = new YouTubeChatPoller({}, () => {}, (reason) => { ended = reason; });
    poller.running = true;
    await poller._handlePollError({
      statusCode: 403,
      body: '{"error":{"errors":[{"reason":"liveChatEnded"}]}}',
    });
    assert.equal(ended, 'ended');
    assert.equal(poller.running, false);
    assert.equal(poller.timer, null);
  });
});

describe('A4 chat phase labels', () => {
  it('shows waiting and reconnecting on the shared badge helpers', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/renderer/shared/app-state-ui.js'), 'utf8');
    const context = { window: {}, global: {} };
    context.global = context;
    vm.runInNewContext(source, context);
    const ui = context.window.AppStateUI;
    const waiting = ui.ytBadge({
      ytCfg: { videoId: 'vid' },
      pollerRunning: true,
      chatPhase: 'waiting',
    });
    const reconnecting = ui.youtubeLamp({
      featureOn: true,
      ytCfg: { videoId: 'vid' },
      pollerRunning: true,
      chatPhase: 'reconnecting',
    });
    assert.equal(waiting.text, '待機中');
    assert.equal(reconnecting.title, 'チャット取得：再接続中');
    assert.equal(reconnecting.kind, 'warn');
    const runningWithoutId = ui.ytBadge({
      ytCfg: {},
      pollerRunning: true,
      chatPhase: 'running',
    });
    assert.equal(runningWithoutId.text, '稼働中');
    assert.notEqual(runningWithoutId.text, 'ID未設定');
  });
});
