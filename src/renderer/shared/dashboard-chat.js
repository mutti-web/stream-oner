/**
 * PC ダッシュボードとスマホリモートで共有するチャット履歴・トースト・autofill の純関数。
 * 描画順（PC は新しいものが下、スマホは上）は呼び出し側で扱う。
 */
'use strict';

(function (root) {
  const REMOTE_ACTION_LABELS = {
    'obs-connect': 'OBS に接続',
    'obs-mute': 'ミュートを変更',
    'obs-scene': 'シーンを変更',
    'yt-start': 'チャット取得を開始',
    'yt-confirm-start': 'チャット取得を開始',
    'yt-set-video-id': '動画 ID を更新',
    'yt-stop': 'チャット取得を停止',
    'yt-nudge-dismiss': '案内を非表示に設定',
    'suite-flags': '配信表示を変更',
    'yt-pin': 'コメントをピン留め',
    'yt-unpin': 'ピン留めを解除',
    'yt-ng-user': 'NGユーザーを追加',
    'yt-ng-word': 'NGワードを追加',
    'session-log-start': 'セッションログを開始',
    'session-log-end': 'セッションログを終了',
    'session-log-highlight': 'ハイライトを追加',
    'avatar-flash': 'リアクションを表示',
    'avatar-flash-clear': '通常アバターに戻す',
  };

  const CHAT_LIMIT_FALLBACK = 500;
  const CHAT_LIMIT_MIN = 50;
  const CHAT_LIMIT_MAX = 2000;

  function clampDashboardChatLimit(raw, fallback = CHAT_LIMIT_FALLBACK) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(CHAT_LIMIT_MIN, Math.min(CHAT_LIMIT_MAX, Math.round(n)));
  }

  function uniqueMessagesById(list) {
    const out = [];
    const seen = new Set();
    for (const msg of Array.isArray(list) ? list : []) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.id) {
        const id = String(msg.id);
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(msg);
    }
    return out;
  }

  function capOldestFirst(list, cap) {
    const arr = Array.isArray(list) ? list : [];
    const n = Math.max(1, Number(cap) || CHAT_LIMIT_FALLBACK);
    return arr.length > n ? arr.slice(-n) : arr.slice();
  }

  /**
   * 本体の直近コメント（古い順）と、接続後に届いた extras をマージする。
   * extras は incoming に無い id だけ残す。
   */
  function mergeChatSnapshot(incoming, extras, cap) {
    const snapshot = capOldestFirst(uniqueMessagesById(incoming), cap);
    const seen = new Set(snapshot.map((m) => m?.id).filter(Boolean).map(String));
    const extraKept = (Array.isArray(extras) ? extras : []).filter((m) => {
      if (!m?.id) return false;
      return !seen.has(String(m.id));
    });
    return { snapshot, extras: extraKept };
  }

  /**
   * 正本の直近コメントに、正本より後に届いたライブだけを足す。
   * pending は到着順（古い順）。
   */
  function applyAuthoritativeChat(incoming, pending, cap) {
    const snapshot = capOldestFirst(uniqueMessagesById(incoming), cap);
    const seen = new Set(snapshot.map((m) => m?.id).filter(Boolean).map(String));
    const extras = [];
    for (const msg of Array.isArray(pending) ? pending : []) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.id) {
        const id = String(msg.id);
        if (seen.has(id)) continue;
        seen.add(id);
      }
      extras.push(msg);
    }
    return { snapshot, extras };
  }

  /**
   * HTTP 初期状態のチャットは、WS 接続前だけ正本にする。
   * CONNECTING / OPEN のあとに届いた HTTP は、適用済み snapshot を上書きしない。
   */
  function httpChatIsAuthoritative(wsReadyState) {
    return wsReadyState !== 0 && wsReadyState !== 1;
  }

  function formatRemoteActionToast(data = {}) {
    const who = String(data.deviceLabel || 'リモート').trim() || 'リモート';
    const base = REMOTE_ACTION_LABELS[data.action] || '操作を実行';
    const detail = String(data.detail || '').trim();
    if (data.action === 'obs-mute' && detail) {
      const [slot, muted] = detail.split('=');
      const slotLabel = slot === 'p2' ? '2人目' : '1人目';
      return `${who}が${slotLabel}を${muted === 'true' ? 'ミュート' : 'ミュート解除'}`;
    }
    if (data.action === 'obs-scene' && detail) {
      return `${who}がシーンを「${detail}」に変更`;
    }
    return `${who}が${base}`;
  }

  /**
   * @returns {{ skip: boolean, nextSeq: number }}
   */
  function takeAutofillSeq(result, seenSeq) {
    if (!result?.status || result.status === 'idle') {
      return { skip: true, nextSeq: seenSeq };
    }
    const seq = Number(result.seq) || 0;
    if (seq && seq <= seenSeq) return { skip: true, nextSeq: seenSeq };
    return { skip: false, nextSeq: seq || seenSeq };
  }

  const api = {
    REMOTE_ACTION_LABELS,
    CHAT_LIMIT_FALLBACK,
    clampDashboardChatLimit,
    uniqueMessagesById,
    capOldestFirst,
    mergeChatSnapshot,
    applyAuthoritativeChat,
    httpChatIsAuthoritative,
    formatRemoteActionToast,
    takeAutofillSeq,
  };

  root.DashboardChat = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
