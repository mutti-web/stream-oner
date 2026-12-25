'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { syncYoutubePollerWithDisplayFlag } = require('../src/main/youtube-feature-sync');

function fakeManager() {
  return {
    startCalls: 0,
    stopCalls: 0,
    startPoller() { this.startCalls += 1; },
    stopPoller() { this.stopCalls += 1; },
  };
}

describe('syncYoutubePollerWithDisplayFlag', () => {
  it('leaves a stopped poller stopped when display stays on', () => {
    const yt = fakeManager();
    syncYoutubePollerWithDisplayFlag(true, yt);
    assert.equal(yt.startCalls, 0);
    assert.equal(yt.stopCalls, 0);
  });

  it('does not restart a running poller when display stays on', () => {
    const yt = fakeManager();
    yt.running = true;
    syncYoutubePollerWithDisplayFlag(true, yt);
    assert.equal(yt.startCalls, 0);
    assert.equal(yt.stopCalls, 0);
  });

  it('stops the poller when display is turned off', () => {
    const yt = fakeManager();
    syncYoutubePollerWithDisplayFlag(false, yt);
    assert.equal(yt.startCalls, 0);
    assert.equal(yt.stopCalls, 1);
  });

  it('does not throw when the manager is missing', () => {
    assert.doesNotThrow(() => syncYoutubePollerWithDisplayFlag(false, null));
    assert.doesNotThrow(() => syncYoutubePollerWithDisplayFlag(true, undefined));
  });
});

describe('applySuiteFeatureFlags YouTube path', () => {
  it('uses display-flag sync and does not start the poller', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../src/main/ipc-handlers.js'),
      'utf8',
    );
    const start = src.indexOf('async function applySuiteFeatureFlags()');
    const end = src.indexOf('function getSuiteFeaturesSnapshot()');
    assert.ok(start >= 0 && end > start);
    const body = src.slice(start, end);
    assert.match(body, /syncYoutubePollerWithDisplayFlag/);
    assert.doesNotMatch(body, /startPoller/);
  });
});
