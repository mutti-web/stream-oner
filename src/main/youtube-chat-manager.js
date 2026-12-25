'use strict';

/**
 * YouTube チャットのオーケストレーション。
 * 取得（Poller）・状態（YoutubeChatState）・配信（YoutubeOverlayServer）を束ねる。
 */

const { EventEmitter } = require('events');
const { app } = require('electron');

const YouTubeChatPoller = require('./youtube-api');
const {
  YT_K: K,
  clampMaxComments,
  clampOverlayWidth,
  clampOverlayGap,
  normalizeShowDurationMs,
} = require('./store-keys');
const normalizeChatSource = YouTubeChatPoller.normalizeChatSource;
const ViewerDB = require('./viewer-db');
const superchatTiers = require('./superchat-tiers');
const badgeIcons = require('./badge-icons');
const { YoutubeChatState } = require('./youtube-chat-state');
const { YoutubeOverlayServer } = require('./youtube-overlay-server');
const RehearsalMockFeed = require('./rehearsal-mock-feed');

const DEFAULT_BATCH_PROCESS_LIMIT = 50;

class YouTubeChatManager extends EventEmitter {
  /**
   * @param {number} port
   * @param {string} htmlPath
   * @param {object} store
   */
  constructor(port, htmlPath, store, opts = {}) {
    super();
    this._port = port;
    this._htmlPath = htmlPath;
    this._store = store;
    this._getAccessToken = typeof opts.getAccessToken === 'function' ? opts.getAccessToken : null;
    this._poller = null;
    this._rehearsalFeed = null;
    this._viewerDb = new ViewerDB(app.getPath('userData'));
    this._status = { pollerRunning: false, serverRunning: false, error: null, chatPhase: null };

    this._state = new YoutubeChatState(store);
    this._state._onSessionChanged = (participants) => this.emit('session-changed', participants);
    this._state._onBufferCleared = () => this.emit('chat-buffer-cleared');
    this._state._onPinChanged = (pins, meta) => {
      if (meta?.type === 'unpin') {
        this._broadcast({ type: 'unpin' });
      } else {
        this._broadcast({ type: 'pins', data: pins });
      }
      this.emit('pin-changed', pins);
    };

    this._overlay = new YoutubeOverlayServer({
      port,
      htmlPath,
      store,
      getInitPacket: () => ({
        config: this._buildOverlayConfig(),
        pinned: this._state.getPinnedMessages()[0] ?? null,
        pins: this._state.getPinnedMessages(),
      }),
      // リハーサルは見た目だけ本番設定を使い、本番のピン留めや履歴は渡さない。
      getRehearsalInitPacket: () => ({
        config: this._buildOverlayConfig(),
        pinned: null,
        pins: [],
      }),
      onRehearsalClientsChanged: (count) => this._syncRehearsalFeed(count),
      onError: (err) => {
        this._updateStatus({ serverRunning: false, error: err });
      },
    });
  }

  _buildOverlayConfig() {
    const s = this._store;
    return {
      youtube: {
        videoId: s.get(K.videoId, ''),
        apiKey: s.getSecret(K.apiKey, ''),
        chatSource: normalizeChatSource(s.get(K.chatSource, 'auto')),
        pollingIntervalMs: s.get(K.pollingInterval, 5000),
      },
      display: {
        maxComments: clampMaxComments(s.get(K.maxComments, 8)),
        showDurationMs: normalizeShowDurationMs(s.get(K.showDuration, 8000), 8000),
        animMode: s.get(K.animMode, 'slide-up'),
        position: s.get(K.position, 'bottom-right'),
        width: s.get(K.width, 400),
        gap: s.get(K.gap, 6),
        badgeFirst: s.get(K.badgeFirst, '🔰初見'),
        badgeRegular: s.get(K.badgeRegular, '⭐常連'),
        badgeMember: s.get(K.badgeMember, 'メンバー'),
        badgeModerator: s.get(K.badgeModerator, 'MOD'),
        badgeOwner: s.get(K.badgeOwner, '配信者'),
        badgeIcons: badgeIcons.allIconUrls(s),
        badgeThreshold: s.get(K.badgeThreshold, 10),
        superChatTiers: superchatTiers.normalizeTiers(s.get(K.superChatTiers)),
      },
      style: {
        fontFamily: "'Segoe UI', 'Hiragino Sans', 'Yu Gothic UI', 'Meiryo', sans-serif",
        fontSize: 14,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        textColor: '#f0f0f0',
        usernameColor: '#7dd3fc',
        superChatColor: '#fbbf24',
        ownerColor: '#f87171',
        moderatorColor: '#86efac',
        borderRadius: 8,
        padding: '6px 10px',
        avatarSize: 22,
      },
      animation: {
        enterDurationMs: 350,
        exitDurationMs: 220,
        easingEnter: 'cubic-bezier(0.25, 0.8, 0.25, 1)',
        easingExit: 'ease-in',
      },
      filter: {
        ngWords: s.get(K.ngWords, []),
        ngUserIds: s.get(K.ngUserIds, []),
        allowMembersOnly: s.get(K.allowMembers, false),
        showSuperChatOnly: s.get(K.superChatOnly, false),
        hideBotCommands: s.get(K.hideBotCmds, true),
        botCommandPrefix: s.get(K.botPrefix, '!'),
      },
    };
  }

  getConfig() {
    const s = this._store;
    return {
      videoId: s.get(K.videoId, ''),
      hasApiKey: !!s.getSecret(K.apiKey, ''),
      chatSource: normalizeChatSource(s.get(K.chatSource, 'auto')),
      pollingIntervalMs: s.get(K.pollingInterval, 5000),
      maxComments: clampMaxComments(s.get(K.maxComments, 8)),
      showDurationMs: normalizeShowDurationMs(s.get(K.showDuration, 8000), 8000),
      animMode: s.get(K.animMode, 'slide-up'),
      position: s.get(K.position, 'bottom-right'),
      width: s.get(K.width, 400),
      gap: s.get(K.gap, 6),
      badgeFirst: s.get(K.badgeFirst, '🔰初見'),
      badgeRegular: s.get(K.badgeRegular, '⭐常連'),
      badgeMember: s.get(K.badgeMember, 'メンバー'),
      badgeModerator: s.get(K.badgeModerator, 'MOD'),
      badgeOwner: s.get(K.badgeOwner, '配信者'),
      badgeIconFirst: s.get(K.badgeIconFirst, '') || '',
      badgeIconRegular: s.get(K.badgeIconRegular, '') || '',
      badgeIconMember: s.get(K.badgeIconMember, '') || '',
      badgeIconModerator: s.get(K.badgeIconModerator, '') || '',
      badgeIconOwner: s.get(K.badgeIconOwner, '') || '',
      badgeThreshold: s.get(K.badgeThreshold, 10),
      ngWords: s.get(K.ngWords, []),
      ngUserIds: s.get(K.ngUserIds, []),
      allowMembersOnly: s.get(K.allowMembers, false),
      showSuperChatOnly: s.get(K.superChatOnly, false),
      hideBotCommands: s.get(K.hideBotCmds, true),
      botCommandPrefix: s.get(K.botPrefix, '!'),
      obsUrl: `http://127.0.0.1:${this._port}/overlay`,
      batchProcessLimit: this._store.get(K.batchProcessLimit, DEFAULT_BATCH_PROCESS_LIMIT),
      superChatTiers: superchatTiers.normalizeTiers(s.get(K.superChatTiers)),
    };
  }

  getFilterSettings() {
    return this._state.getFilter();
  }

  saveConfig(settings) {
    const s = this._store;
    const prevChatSource = normalizeChatSource(s.get(K.chatSource, 'auto'));
    if (settings.videoId !== undefined) s.set(K.videoId, settings.videoId);
    if (settings.apiKey) s.setSecret(K.apiKey, settings.apiKey);
    if (settings.chatSource !== undefined) s.set(K.chatSource, normalizeChatSource(settings.chatSource));
    if (settings.pollingIntervalMs !== undefined) s.set(K.pollingInterval, settings.pollingIntervalMs);
    if (settings.maxComments !== undefined) {
      s.set(K.maxComments, clampMaxComments(settings.maxComments));
    }
    if (settings.showDurationMs !== undefined) {
      s.set(K.showDuration, normalizeShowDurationMs(settings.showDurationMs, 0));
    }
    if (settings.animMode !== undefined) s.set(K.animMode, settings.animMode);
    if (settings.position !== undefined) s.set(K.position, settings.position);
    if (settings.width !== undefined) {
      s.set(K.width, clampOverlayWidth(settings.width));
    }
    if (settings.gap !== undefined) {
      s.set(K.gap, clampOverlayGap(settings.gap));
    }
    if (settings.badgeFirst !== undefined) s.set(K.badgeFirst, settings.badgeFirst);
    if (settings.badgeRegular !== undefined) s.set(K.badgeRegular, settings.badgeRegular);
    if (settings.badgeMember !== undefined) s.set(K.badgeMember, String(settings.badgeMember ?? ''));
    if (settings.badgeModerator !== undefined) s.set(K.badgeModerator, String(settings.badgeModerator ?? ''));
    if (settings.badgeOwner !== undefined) s.set(K.badgeOwner, String(settings.badgeOwner ?? ''));
    let badgeIconChanged = false;
    const iconSettingToStore = {
      badgeIconFirst: K.badgeIconFirst,
      badgeIconRegular: K.badgeIconRegular,
      badgeIconMember: K.badgeIconMember,
      badgeIconModerator: K.badgeIconModerator,
      badgeIconOwner: K.badgeIconOwner,
    };
    for (const [settingKey, storeKey] of Object.entries(iconSettingToStore)) {
      if (settings[settingKey] !== undefined) {
        s.set(storeKey, String(settings[settingKey] || '').trim());
        badgeIconChanged = true;
      }
    }
    if (badgeIconChanged) badgeIcons.bumpRevision(s);
    if (settings.badgeThreshold !== undefined) s.set(K.badgeThreshold, settings.badgeThreshold);
    if (settings.ngWords !== undefined) s.set(K.ngWords, settings.ngWords);
    if (settings.ngUserIds !== undefined) s.set(K.ngUserIds, settings.ngUserIds);
    if (settings.allowMembersOnly !== undefined) s.set(K.allowMembers, settings.allowMembersOnly);
    if (settings.showSuperChatOnly !== undefined) s.set(K.superChatOnly, settings.showSuperChatOnly);
    if (settings.hideBotCommands !== undefined) s.set(K.hideBotCmds, settings.hideBotCommands);
    if (settings.botCommandPrefix !== undefined) s.set(K.botPrefix, settings.botCommandPrefix);
    if (settings.batchProcessLimit !== undefined) {
      const n = Math.max(1, Math.min(200, Number(settings.batchProcessLimit) || DEFAULT_BATCH_PROCESS_LIMIT));
      s.set(K.batchProcessLimit, n);
    }
    if (settings.superChatTiers !== undefined) {
      s.set(K.superChatTiers, superchatTiers.normalizeTiers(settings.superChatTiers));
    }

    this._state.refreshFilter();
    this._broadcast({ type: 'config', data: this._buildOverlayConfig() });

    const chatSourceChanged = settings.chatSource !== undefined
      && normalizeChatSource(settings.chatSource) !== prevChatSource;
    if (chatSourceChanged && this._status.pollerRunning) {
      this.stopPoller();
      this.startPoller();
    }
  }

  getStatus() {
    return {
      ...this._status,
      chatSource: normalizeChatSource(this._store.get(K.chatSource, 'auto')),
      activeChatBackend: this._poller?.activeBackend || null,
    };
  }

  clearSession() {
    return this._state.clearSession();
  }

  getSessionParticipants() {
    return this._state.getSessionParticipants();
  }

  getViewerDetail(channelId) {
    if (!channelId) return null;
    const db = this._viewerDb.getUser(channelId);
    const session = this._state.getSessionUser(channelId);
    const threshold = this._store.get(K.badgeThreshold, 10);
    const total = db?.commentCount ?? 0;
    return {
      channelId,
      name: session?.name || db?.name || '不明',
      iconUrl: session?.iconUrl || '',
      firstSeen: db?.firstSeen ?? null,
      lastSeen: db?.lastSeen ?? session?.lastSeen ?? null,
      totalComments: total,
      sessionComments: session?.sessionComments ?? 0,
      isRegular: total >= threshold,
      inSession: !!session,
    };
  }

  addNgUser(channelId) {
    if (!channelId) return { success: false, error: 'channelId が空です' };
    const ids = [...this._store.get(K.ngUserIds, [])];
    if (!ids.includes(channelId)) {
      ids.push(channelId);
      this._store.set(K.ngUserIds, ids);
      this._state.refreshFilter();
      this._broadcast({ type: 'config', data: this._buildOverlayConfig() });
    }
    return { success: true };
  }

  addNgWord(word) {
    const w = (word || '').trim();
    if (!w) return { success: false, error: 'NGワードが空です' };
    const words = [...this._store.get(K.ngWords, [])];
    const lower = w.toLowerCase();
    if (!words.some((x) => x.toLowerCase() === lower)) {
      words.push(w);
      this._store.set(K.ngWords, words);
      this._state.refreshFilter();
      this._broadcast({ type: 'config', data: this._buildOverlayConfig() });
    }
    return { success: true };
  }

  getRecentMessages() {
    return this._state.getRecentMessages();
  }

  getPinnedMessages() {
    return this._state.getPinnedMessages();
  }

  /** @deprecated 互換用 */
  getPinnedMessage() {
    return this._state.getPinnedMessages()[0] ?? null;
  }

  pinMessage(msg) {
    const r = this._state.pinMessage(msg);
    if (r.success && msg?.id) {
      if (r.toggledOff) console.log('[YT] ピン留め解除:', msg.id);
      else console.log('[YT] ピン留め:', msg.author?.name, msg.text?.slice(0, 40));
    }
    return { success: r.success, error: r.error };
  }

  unpinMessage(msgId) {
    const r = this._state.unpinMessage(msgId);
    if (r.success && !msgId) console.log('[YT] ピン留め全解除');
    return r;
  }

  _broadcast(data) {
    this._overlay.broadcast(data);
    // 表示設定の変更はリハーサルの YouTube パネルにも反映する。チャット本文は送らない。
    if (data?.type === 'config') this._overlay.broadcastRehearsal(data);
  }

  _syncRehearsalFeed(count) {
    if (count > 0) {
      if (!this._rehearsalFeed) this._rehearsalFeed = new RehearsalMockFeed(this);
      if (!this._rehearsalFeed.running) this._rehearsalFeed.start();
      return;
    }
    if (this._rehearsalFeed) {
      this._rehearsalFeed.stop();
      this._rehearsalFeed = null;
    }
  }

  _applyChatDeletion(ev) {
    try {
      if (ev?.kind === 'deleteAuthor') {
        const authorId = String(ev.authorId || '');
        if (!authorId) return;
        this._state.forgetAuthor(authorId);
        this._broadcast({ type: 'deleteAuthor', data: { authorId } });
        this.emit('message-deleted', { authorId });
        return;
      }
      const id = String(ev?.id || '');
      if (!id) return;
      this._state.forgetMessage(id);
      this._broadcast({ type: 'delete', data: { id } });
      this.emit('message-deleted', { id });
    } catch (e) {
      console.error('[YT-Poller] 削除反映に失敗:', e.message);
    }
  }

  /**
   * リハーサル専用。本番の履歴・参加者・ログ・OBS 演出・通常オーバーレイには入れない。
   */
  deliverRehearsalMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const normalized = {
      ...msg,
      author: { ...(msg.author || {}) },
    };

    if (this._state.isMembershipEvent(normalized)) {
      this._overlay.broadcastRehearsal({ type: 'membership', data: normalized });
      return;
    }

    if (!this._state.isSystemEvent(normalized)) {
      const threshold = this._store.get(K.badgeThreshold, 10);
      if (normalized.isEmojiOnly === undefined) {
        const text = String(normalized.text || '').trim();
        normalized.isEmojiOnly = text.length > 0 && /^[\p{Extended_Pictographic}\s]+$/u.test(text);
      }
      normalized.author.isFirstTime = !!normalized.author.isFirstTime;
      normalized.author.isRegular = !!normalized.author.isRegular
        || (Number(normalized.author.commentCount) || 0) >= threshold;
    }

    this._overlay.broadcastRehearsal({ type: 'message', data: normalized });
  }

  async startServer() {
    if (this._overlay.isRunning()) return { success: true };
    const r = await this._overlay.start();
    if (!r.success) {
      this._updateStatus({ serverRunning: false, error: r.error });
      return r;
    }
    this._updateStatus({ serverRunning: true, error: null });
    return { success: true };
  }

  stopServer() {
    this.stopPoller();
    this._syncRehearsalFeed(0);
    this._overlay.stop();
    this._updateStatus({ serverRunning: false });
    console.log('[YT] サーバー停止');
  }

  startPoller() {
    this.stopPoller();
    this._state.clearSession();

    const cfg = this._buildOverlayConfig();
    const { videoId } = cfg.youtube;

    if (!videoId) {
      const err = 'videoId が未設定です。ダッシュボードで入力してください。';
      console.warn('[YT-Poller]', err);
      this._updateStatus({ pollerRunning: false, error: err, chatPhase: null });
      return { success: false, error: err };
    }

    this._state.clearRecentMessages();

    const batchLimit = Math.max(
      1,
      Math.min(200, Number(this._store.get(K.batchProcessLimit, DEFAULT_BATCH_PROCESS_LIMIT)) || DEFAULT_BATCH_PROCESS_LIMIT),
    );

    this._poller = new YouTubeChatPoller({
      ...cfg.youtube,
      getAccessToken: this._getAccessToken
        ? () => this._getAccessToken()
        : null,
      onBackendChange: () => this._updateStatus({}),
      onPhaseChange: (phase) => {
        if (!this._poller) return;
        this._updateStatus({ pollerRunning: true, chatPhase: phase || null });
      },
    }, (events) => {
      const list = Array.isArray(events) ? events : [];
      const threshold = this._store.get(K.badgeThreshold, 10);
      let sessionUpdated = false;

      const accepted = [];
      for (const ev of list) {
        if (ev?.kind === 'delete' || ev?.kind === 'deleteAuthor') {
          accepted.push(ev);
          continue;
        }
        const msg = ev?.kind === 'message' ? ev.message : ev;
        if (!msg || typeof msg !== 'object') continue;
        try {
          if (!this._state.passesFilter(msg)) continue;
        } catch (e) {
          console.error('[YT-Poller] フィルタ処理エラー:', e.message);
          continue;
        }
        accepted.push({ kind: 'message', message: msg });
      }

      const messageCount = accepted.filter((ev) => ev.kind === 'message').length;
      let skipMessages = Math.max(0, messageCount - batchLimit);

      for (const ev of accepted) {
        if (ev.kind === 'delete' || ev.kind === 'deleteAuthor') {
          this._applyChatDeletion(ev);
          continue;
        }
        if (skipMessages > 0) {
          skipMessages -= 1;
          continue;
        }
        const msg = ev.message;
        try {
          if (this._state.isMembershipEvent(msg)) {
            this._broadcast({ type: 'membership', data: msg });
            this.emit('membership-event', msg);
            continue;
          }

          if (!msg.author || typeof msg.author !== 'object') {
            msg.author = { name: '—', id: '', isModerator: false, isMember: false, isOwner: false, iconUrl: '' };
          }

          if (this._state.isSystemEvent(msg)) {
            this._state.rememberMessage(msg);
            this._broadcast({ type: 'message', data: msg });
            this.emit('message', msg);
            continue;
          }

          if (!msg.superChat && !msg.gift && !msg.sticker && !String(msg.text || '').trim()) {
            continue;
          }

          const stats = this._viewerDb.trackUser(msg.author.id, msg.author.name);
          msg.author.isFirstTime = stats.isFirstTime;
          msg.author.commentCount = stats.commentCount;
          msg.author.isRegular = stats.commentCount >= threshold;

          this._state.trackSessionUser(msg);
          sessionUpdated = true;

          this._state.rememberMessage(msg);
          this._broadcast({ type: 'message', data: msg });
          this.emit('message', msg);
        } catch (e) {
          console.error('[YT-Poller] 1件のメッセージ処理に失敗:', e.message);
        }
      }
      if (sessionUpdated) this._state.scheduleSessionEmit();
    }, (reason) => {
      this._poller = null;
      const error = reason === 'quota'
        ? 'YouTube Data API の利用上限に達しました'
        : reason === 'error'
          ? 'チャット取得の再試行上限に達しました'
          : 'ライブチャットが終了しました';
      this._updateStatus({ pollerRunning: false, error, chatPhase: null });
    });

    const poller = this._poller;
    poller.start()
      .then(() => {
        if (this._poller !== poller || !poller.running) return;
        console.log('[YT-Poller] ポーリング開始');
        this._updateStatus({
          pollerRunning: true,
          error: null,
          chatPhase: poller.phase || 'running',
        });
      })
      .catch((e) => {
        if (this._poller !== poller) return;
        console.error('[YT-Poller] 起動エラー:', e.message);
        this._poller = null;
        this._updateStatus({ pollerRunning: false, error: e.message, chatPhase: null });
      });

    this._updateStatus({ pollerRunning: true, error: null, chatPhase: 'connecting' });
    return { success: true };
  }

  stopPoller() {
    if (this._poller) {
      this._poller.stop();
      this._poller = null;
      this._updateStatus({ pollerRunning: false, chatPhase: null });
      console.log('[YT-Poller] ポーリング停止');
    }
  }

  _updateStatus(updates) {
    this._status = { ...this._status, ...updates };
    this.emit('status-changed', this.getStatus());
  }
}

module.exports = YouTubeChatManager;
