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
    assert.equal(passesFilter(msg({ type: 'membershipGiftingEvent', text: '5 gifts' }), f), true);
  });

  it('always lets system mode-change rows through', () => {
    const f = buildFilterCache(memStore({
      [YT_K.superChatOnly]: true,
      [YT_K.allowMembers]: true,
    }));
    assert.equal(passesFilter(msg({
      type: 'chatModeChangeEvent',
      isSystemEvent: true,
      text: 'メンバー限定モードが開始されました',
      author: { id: '', isMember: false },
    }), f), true);
  });

  it('keeps gifts when only super chats are shown', () => {
    const f = buildFilterCache(memStore({ [YT_K.superChatOnly]: true }));
    assert.equal(passesFilter(msg({ text: 'hello' }), f), false);
    assert.equal(passesFilter(msg({ type: 'giftEvent', text: 'sent Heart', gift: { name: 'Heart' } }), f), true);
  });

  it('keeps super stickers when only super chats are shown', () => {
    const f = buildFilterCache(memStore({ [YT_K.superChatOnly]: true }));
    assert.equal(passesFilter(msg({
      type: 'superStickerEvent',
      text: 'sparkle cat',
      superChat: { amountDisplayString: '¥200' },
      sticker: { altText: 'sparkle cat' },
    }), f), true);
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

  it('forgets a deleted message and its pin', () => {
    const state = new YoutubeChatState(memStore());
    const pins = [];
    state._onPinChanged = (list) => { pins.push(list.map((m) => m.id)); };
    state.rememberMessage(msg({ id: 'keep' }));
    state.rememberMessage(msg({ id: 'gone' }));
    state.pinMessage(msg({ id: 'gone' }));
    assert.deepEqual(state.forgetMessage('gone'), ['gone']);
    assert.deepEqual(state.getRecentMessages().map((m) => m.id), ['keep']);
    assert.deepEqual(state.getPinnedMessages(), []);
    assert.deepEqual(pins.at(-1), []);
  });

  it('forgets every recent message from a banned author', () => {
    const state = new YoutubeChatState(memStore());
    state.rememberMessage(msg({ id: 'a1', author: { id: 'UCban' } }));
    state.rememberMessage(msg({ id: 'b1', author: { id: 'UCok' } }));
    state.rememberMessage(msg({ id: 'a2', author: { id: 'UCban' } }));
    assert.deepEqual(state.forgetAuthor('UCban').sort(), ['a1', 'a2']);
    assert.deepEqual(state.getRecentMessages().map((m) => m.id), ['b1']);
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
