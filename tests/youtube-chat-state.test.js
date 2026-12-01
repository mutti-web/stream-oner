'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { YoutubeChatState, passesFilter, buildFilterCache } = require('../src/main/youtube-chat-state.js');
const { YT_K, SUITE_K } = require('../src/main/store-keys.js');

function memStore(init = {}) {
  const data = { ...init };
  return {
    get(k, d) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : d; },
    set(k, v) { data[k] = v; },
  };
}

function msg(partial) {
  return {
    id: 'm1',
    text: 'hello',
    type: 'textMessageEvent',
    author: { id: 'UC1', name: 'A', isMember: false, isOwner: false },
    ...partial,
    author: { id: 'UC1', name: 'A', isMember: false, isOwner: false, ...(partial.author || {}) },
  };
}

describe('YoutubeChatState filter', () => {
  it('drops NG words, NG users, bot commands, and non-members when required', () => {
    const store = memStore({
      [YT_K.ngWords]: ['spam'],
      [YT_K.ngUserIds]: ['UCbad'],
      [YT_K.hideBotCmds]: true,
      [YT_K.botPrefix]: '!',
      [YT_K.allowMembers]: true,
    });
    const f = buildFilterCache(store);
    assert.equal(passesFilter(msg({ text: 'hello SPAM there', author: { isMember: true } }), f), false);
    assert.equal(passesFilter(msg({ author: { id: 'UCbad', isMember: true } }), f), false);
    assert.equal(passesFilter(msg({ text: '!cmd', author: { isMember: true } }), f), false);
    assert.equal(passesFilter(msg({ author: { isMember: false } }), f), false);
    assert.equal(passesFilter(msg({ author: { isMember: true } }), f), true);
  });

  it('always lets membership events through', () => {
    const f = buildFilterCache(memStore({ [YT_K.superChatOnly]: true }));
    assert.equal(passesFilter(msg({ type: 'newSponsorEvent', text: 'joined' }), f), true);
  });
});

describe('YoutubeChatState history and pins', () => {
  it('caps recent messages and drops duplicate ids', () => {
    const store = memStore({ [SUITE_K.dashboardChatLimit]: 50 });
    const state = new YoutubeChatState(store);
    for (let i = 0; i < 52; i++) state.rememberMessage(msg({ id: `id-${i}`, text: String(i) }));
    assert.equal(state.getRecentMessages().length, 50);
    assert.equal(state.getRecentMessages()[0].id, 'id-2');
    state.rememberMessage(msg({ id: 'id-51', text: 'again' }));
    const last = state.getRecentMessages().find((m) => m.id === 'id-51');
    assert.equal(last.text, 'again');
    assert.equal(state.getRecentMessages().filter((m) => m.id === 'id-51').length, 1);
  });

  it('clears the buffer on restart-style clear', () => {
    const state = new YoutubeChatState(memStore());
    let cleared = 0;
    state._onBufferCleared = () => { cleared += 1; };
    state.rememberMessage(msg({ id: 'a' }));
    state.clearRecentMessages();
    assert.deepEqual(state.getRecentMessages(), []);
    assert.equal(cleared, 1);
  });

  it('pins up to 3 and toggling the same id unpins', () => {
    const state = new YoutubeChatState(memStore());
    const pins = [];
    state._onPinChanged = (list) => { pins.push(list.map((m) => m.id)); };
    assert.equal(state.pinMessage(msg({ id: 'p1' })).success, true);
    assert.equal(state.pinMessage(msg({ id: 'p2' })).success, true);
    assert.equal(state.pinMessage(msg({ id: 'p3' })).success, true);
    assert.equal(state.pinMessage(msg({ id: 'p4' })).success, true);
    assert.deepEqual(state.getPinnedMessages().map((m) => m.id), ['p2', 'p3', 'p4']);
    const toggle = state.pinMessage(msg({ id: 'p3' }));
    assert.equal(toggle.toggledOff, true);
    assert.deepEqual(state.getPinnedMessages().map((m) => m.id), ['p2', 'p4']);
  });
});
