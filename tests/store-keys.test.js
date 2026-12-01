'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  YT_K,
  SUITE_K,
  clampMaxComments,
  clampOverlayWidth,
  clampOverlayGap,
  normalizeShowDurationMs,
  clampDashboardChatLimit,
} = require('../src/main/store-keys.js');

describe('store-keys clamps', () => {
  it('treats empty, NaN, and 0 duration as permanent (0)', () => {
    assert.equal(normalizeShowDurationMs('', 0), 0);
    assert.equal(normalizeShowDurationMs('abc', 0), 0);
    assert.equal(normalizeShowDurationMs(0, 8000), 0);
    assert.equal(normalizeShowDurationMs(-10, 8000), 0);
    assert.equal(normalizeShowDurationMs(undefined, 8000), 8000);
    assert.equal(normalizeShowDurationMs(null, 8000), 8000);
    assert.equal(normalizeShowDurationMs(4500), 4500);
  });

  it('clamps overlay max comments to 1–20', () => {
    assert.equal(clampMaxComments(0), 1);
    assert.equal(clampMaxComments(NaN), 8);
    assert.equal(clampMaxComments(99), 20);
    assert.equal(clampMaxComments(6), 6);
  });

  it('clamps overlay width and gap', () => {
    assert.equal(clampOverlayWidth(10), 200);
    assert.equal(clampOverlayWidth(4000), 1200);
    assert.equal(clampOverlayGap(-1), 0);
    assert.equal(clampOverlayGap(100), 48);
  });

  it('clamps dashboard chat limit', () => {
    assert.equal(clampDashboardChatLimit(''), 50);
    assert.equal(clampDashboardChatLimit(10), 50);
    assert.equal(clampDashboardChatLimit(9999), 2000);
    assert.equal(clampDashboardChatLimit(500), 500);
  });

  it('exposes stable store key strings', () => {
    assert.equal(YT_K.videoId, 'yt.videoId');
    assert.equal(YT_K.showDuration, 'yt.showDurationMs');
    assert.equal(SUITE_K.dashboardChatLimit, 'suite.dashboardChatLimit');
  });
});
