'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  uniqueMessagesById,
  capOldestFirst,
  mergeChatSnapshot,
  takeAutofillSeq,
  formatRemoteActionToast,
  clampDashboardChatLimit,
} = require('../src/renderer/shared/dashboard-chat.js');

describe('dashboard-chat shared helpers', () => {
  it('drops duplicate ids keeping the first', () => {
    const list = uniqueMessagesById([
      { id: 'a', text: '1' },
      { id: 'b', text: '2' },
      { id: 'a', text: 'dup' },
    ]);
    assert.deepEqual(list.map((m) => m.text), ['1', '2']);
  });

  it('caps oldest-first lists from the tail', () => {
    const capped = capOldestFirst([{ id: '1' }, { id: '2' }, { id: '3' }], 2);
    assert.deepEqual(capped.map((m) => m.id), ['2', '3']);
  });

  it('merges snapshot with extras that are not in incoming', () => {
    const { snapshot, extras } = mergeChatSnapshot(
      [{ id: 'a' }, { id: 'b' }],
      [{ id: 'b' }, { id: 'c' }],
      50,
    );
    assert.deepEqual(snapshot.map((m) => m.id), ['a', 'b']);
    assert.deepEqual(extras.map((m) => m.id), ['c']);
  });

  it('ignores stale autofill seq and idle', () => {
    assert.equal(takeAutofillSeq({ status: 'idle' }, 0).skip, true);
    assert.equal(takeAutofillSeq({ status: 'filled', seq: 2 }, 2).skip, true);
    assert.equal(takeAutofillSeq({ status: 'filled', seq: 3 }, 2).skip, false);
  });

  it('formats remote action toasts', () => {
    assert.equal(
      formatRemoteActionToast({ deviceLabel: 'iPhone', action: 'obs-mute', detail: 'p1=true' }),
      'iPhoneが1人目をミュート',
    );
    assert.equal(
      formatRemoteActionToast({ deviceLabel: 'iPhone', action: 'yt-start' }),
      'iPhoneがチャット取得を開始',
    );
  });

  it('clamps dashboard chat limit', () => {
    assert.equal(clampDashboardChatLimit(''), 500);
    assert.equal(clampDashboardChatLimit(10), 50);
    assert.equal(clampDashboardChatLimit(9999), 2000);
  });
});
