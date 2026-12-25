'use strict';

const { YT_K: K, SUITE_K, clampDashboardChatLimit } = require('./store-keys');

const MAX_PINNED = 3;

function isMembershipEvent(msg) {
  const t = msg?.type || '';
  return t.includes('memberMilestone')
    || t === 'newSponsorEvent'
    || t === 'membershipGiftingEvent'
    || t === 'giftMembershipReceivedEvent';
}

function isSystemEvent(msg) {
  if (msg?.isSystemEvent) return true;
  const t = String(msg?.type || '');
  return t === 'chatModeChangeEvent' || t.includes('sponsorOnlyMode');
}

function isGiftEvent(msg) {
  return msg?.type === 'giftEvent' || !!msg?.gift;
}

function buildFilterCache(store) {
  const ngWords = store.get(K.ngWords, []);
  const ngUserIds = store.get(K.ngUserIds, []);
  return {
    ngWords: Array.isArray(ngWords) ? ngWords : [],
    ngUserIds: Array.isArray(ngUserIds) ? ngUserIds : [],
    allowMembersOnly: store.get(K.allowMembers, false),
    showSuperChatOnly: store.get(K.superChatOnly, false),
    hideBotCommands: store.get(K.hideBotCmds, true),
    botCommandPrefix: String(store.get(K.botPrefix, '!') || '!'),
  };
}

function passesFilter(msg, filter) {
  if (!msg || typeof msg !== 'object') return false;
  if (isMembershipEvent(msg)) return true;
  if (isSystemEvent(msg)) return true;
  const f = filter;
  const author = msg.author || {};
  const text = String(msg.text ?? '');
  if (author.id && f.ngUserIds.includes(author.id)) return false;
  if (f.ngWords.length > 0) {
    const lower = text.toLowerCase();
    if (f.ngWords.some((w) => lower.includes(String(w || '').toLowerCase()))) return false;
  }
  if (f.allowMembersOnly && !author.isMember && !author.isOwner) return false;
  if (f.showSuperChatOnly && !msg.superChat && !isGiftEvent(msg)) return false;
  if (f.hideBotCommands && text.startsWith(f.botCommandPrefix)) return false;
  return true;
}

class YoutubeChatState {
  constructor(store) {
    this._store = store;
    this._pinnedMessages = [];
    this._recentMessages = [];
    this._sessionUsers = new Map();
    this._sessionEmitTimer = null;
    this._filterCache = buildFilterCache(store);
    this._onSessionChanged = null;
    this._onPinChanged = null;
    this._onBufferCleared = null;
  }

  refreshFilter() {
    this._filterCache = buildFilterCache(this._store);
    return this._filterCache;
  }

  getFilter() {
    return { ...this._filterCache };
  }

  passesFilter(msg) {
    return passesFilter(msg, this._filterCache);
  }

  isMembershipEvent(msg) {
    return isMembershipEvent(msg);
  }

  isSystemEvent(msg) {
    return isSystemEvent(msg);
  }

  isGiftEvent(msg) {
    return isGiftEvent(msg);
  }

  _recentLimit() {
    return clampDashboardChatLimit(this._store.get(SUITE_K.dashboardChatLimit, 500));
  }

  rememberMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id) {
      const idx = this._recentMessages.findIndex((m) => m.id === msg.id);
      if (idx >= 0) this._recentMessages.splice(idx, 1);
    }
    this._recentMessages.push(msg);
    const limit = this._recentLimit();
    if (this._recentMessages.length > limit) {
      this._recentMessages.splice(0, this._recentMessages.length - limit);
    }
  }

  getRecentMessages() {
    const limit = this._recentLimit();
    if (this._recentMessages.length > limit) {
      this._recentMessages.splice(0, this._recentMessages.length - limit);
    }
    return this._recentMessages.slice();
  }

  forgetMessage(msgId) {
    const id = String(msgId || '');
    if (!id) return [];
    const before = this._recentMessages.length;
    this._recentMessages = this._recentMessages.filter((m) => m.id !== id);
    const pinChanged = this._pinnedMessages.some((m) => m.id === id);
    if (pinChanged) this.unpinMessage(id);
    return before === this._recentMessages.length && !pinChanged ? [] : [id];
  }

  forgetAuthor(authorId) {
    const id = String(authorId || '');
    if (!id) return [];
    const removedIds = this._recentMessages
      .filter((m) => m?.author?.id === id)
      .map((m) => m.id)
      .filter(Boolean);
    this._recentMessages = this._recentMessages.filter((m) => m?.author?.id !== id);
    const pinnedIds = this._pinnedMessages
      .filter((m) => m?.author?.id === id)
      .map((m) => m.id)
      .filter(Boolean);
    for (const pinId of pinnedIds) this.unpinMessage(pinId);
    return [...new Set([...removedIds, ...pinnedIds])];
  }

  clearRecentMessages() {
    this._recentMessages = [];
    this._onBufferCleared?.();
  }

  getPinnedMessages() {
    return [...this._pinnedMessages];
  }

  pinMessage(msg) {
    if (!msg?.id) {
      return { success: false, error: 'ピン留めできないメッセージです' };
    }
    const idx = this._pinnedMessages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      this._pinnedMessages.splice(idx, 1);
      this._onPinChanged?.(this.getPinnedMessages(), { type: 'pins' });
      return { success: true, toggledOff: true };
    }
    if (this._pinnedMessages.length >= MAX_PINNED) {
      this._pinnedMessages.shift();
    }
    this._pinnedMessages.push(msg);
    this._onPinChanged?.(this.getPinnedMessages(), { type: 'pins' });
    return { success: true };
  }

  unpinMessage(msgId) {
    if (msgId) {
      const before = this._pinnedMessages.length;
      this._pinnedMessages = this._pinnedMessages.filter((m) => m.id !== msgId);
      if (before !== this._pinnedMessages.length) {
        this._onPinChanged?.(this.getPinnedMessages(), { type: 'pins' });
      }
      return { success: true };
    }
    if (!this._pinnedMessages.length) return { success: true };
    this._pinnedMessages = [];
    this._onPinChanged?.([], { type: 'unpin' });
    return { success: true };
  }

  clearSession() {
    this._sessionUsers.clear();
    this._onSessionChanged?.([]);
    return { success: true };
  }

  getSessionParticipants() {
    return Array.from(this._sessionUsers.values())
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  trackSessionUser(msg) {
    const id = msg.author?.id;
    if (!id) return;
    let u = this._sessionUsers.get(id);
    if (!u) {
      u = {
        id,
        name: msg.author.name,
        iconUrl: msg.author.iconUrl || '',
        sessionComments: 0,
        lastSeen: 0,
      };
      this._sessionUsers.set(id, u);
    }
    u.name = msg.author.name;
    if (msg.author.iconUrl) u.iconUrl = msg.author.iconUrl;
    u.sessionComments += 1;
    u.lastSeen = Date.now();
  }

  scheduleSessionEmit() {
    if (this._sessionEmitTimer) return;
    this._sessionEmitTimer = setTimeout(() => {
      this._sessionEmitTimer = null;
      this._onSessionChanged?.(this.getSessionParticipants());
    }, 250);
  }

  getSessionUser(channelId) {
    return this._sessionUsers.get(channelId);
  }
}

module.exports = {
  YoutubeChatState,
  isMembershipEvent,
  isSystemEvent,
  isGiftEvent,
  passesFilter,
  buildFilterCache,
  MAX_PINNED,
};
