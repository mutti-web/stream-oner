'use strict';

let cfg = null;
let ws  = null;
let reconnectTimer  = null;
let reconnectDelay  = 1000;

const container = document.getElementById('chat-container');
const pinContainer = document.getElementById('pinned-container');
const membershipBanner = document.getElementById('membership-banner');
const statusDot = document.getElementById('status-dot');
const pinnedIds = new Set();

// ============================================================
// 設定を CSS 変数に反映
// ============================================================
function applyConfig(config) {
  cfg = config;
  const { display, animation } = config;
  const root = document.documentElement;

  // 見た目トークン（--font-size / 色など）は HTML 既定 :root とカスタム CSS に任せる。
  // JS でインライン設定すると custom-user-css が上書きできないため触らない。
  if (display) {
    root.style.setProperty('--width', (display.width || 400) + 'px');
    root.style.setProperty('--gap',   (display.gap   || 6)   + 'px');
  }
  if (animation) {
    root.style.setProperty('--enter-duration', (animation.enterDurationMs || 350) + 'ms');
    root.style.setProperty('--exit-duration',  (animation.exitDurationMs  || 220) + 'ms');
    root.style.setProperty('--easing-enter',   animation.easingEnter || 'cubic-bezier(0.25,0.8,0.25,1)');
    root.style.setProperty('--easing-exit',    animation.easingExit  || 'ease-in');
  }

  container.className = '';
  container.classList.add(display?.position || 'bottom-right');
  if (display?.animMode === 'fade-in') container.classList.add('anim-fade-in');
  // 表示中コメントの残り時間も新しい表示秒数に合わせる
  rescheduleVisibleItems();
}

function resolveSuperChatTier(msg) {
  if (!msg?.superChat) return null;
  const tiers = cfg?.display?.superChatTiers;
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const micros = Number(msg.superChat.amountMicros);
  let amountYen = 0;
  if (Number.isFinite(micros) && micros > 0) amountYen = Math.floor(micros / 1_000_000);
  else {
    const digits = String(msg.superChat.amountDisplayString || '').replace(/[^\d]/g, '');
    amountYen = Number(digits) || 0;
  }
  let tier = tiers[0];
  for (const t of tiers) {
    if (amountYen >= (Number(t.minAmount) || 0)) tier = t;
  }
  return tier;
}

function applySuperChatTierStyle(item, msg) {
  const tier = resolveSuperChatTier(msg);
  if (!tier) return null;
  item.style.setProperty('--sc-tier-color', tier.color || '#fbbf24');
  item.style.setProperty('--sc-tier-scale', String(tier.scale || 1));
  return tier;
}

// 表示開始時刻と元メッセージ。設定変更時に残り時間を計算し直す。
const liveItems = new WeakMap();

function durationForMessage(msg) {
  // 0 以下 = 時間では消さない（件数溢れのみ）。未設定時のみ既定 8000。
  let showDuration = Number(cfg?.display?.showDurationMs);
  if (!Number.isFinite(showDuration)) showDuration = 8000;
  if (showDuration < 0) showDuration = 0;
  // 案A: 全体が永久表示のときは tier 時間を無視。時間指定時のみスパチャ tier を適用。
  if (showDuration > 0 && msg?.superChat) {
    const tier = resolveSuperChatTier(msg);
    const tierMs = Number(tier?.durationMs);
    if (Number.isFinite(tierMs) && tierMs > 0) showDuration = tierMs;
  }
  if (showDuration > 0 && msg?.gift) {
    const giftMs = parseGiftDurationMs(msg.gift);
    if (giftMs > 0) showDuration = giftMs;
  }
  return showDuration;
}

function parseGiftDurationMs(gift) {
  const raw = String(gift?.duration || '').trim();
  const m = raw.match(/^(\d+(?:\.\d+)?)s$/i);
  if (!m) return 0;
  const ms = Math.round(Number(m[1]) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function giftMetaText(gift) {
  if (!gift) return '';
  const parts = [];
  if (Number(gift.comboCount) > 1) parts.push(`x${Number(gift.comboCount)}`);
  if (Number.isFinite(Number(gift.jewelsAmount)) && gift.jewelsAmount != null && gift.jewelsAmount !== '') {
    parts.push(`${Number(gift.jewelsAmount)} Jewels`);
  }
  return parts.join(' · ');
}

function findVisibleChatItem(msgId) {
  const id = String(msgId || '');
  if (!id) return null;
  return [...container.querySelectorAll('.chat-item:not(.removing)')]
    .find((el) => el.dataset.msgId === id) || null;
}

function clearItemTimer(el) {
  const meta = liveItems.get(el);
  if (!meta?.timerId) return;
  clearTimeout(meta.timerId);
  meta.timerId = 0;
}

function scheduleItem(el) {
  const meta = liveItems.get(el);
  if (!meta || el.classList.contains('removing')) return;
  clearItemTimer(el);
  const duration = durationForMessage(meta.msg);
  if (!(duration > 0)) return;
  const remaining = duration - (Date.now() - meta.shownAt);
  if (remaining <= 0) {
    removeItem(el);
    return;
  }
  meta.timerId = setTimeout(() => removeItem(el), remaining);
}

function rescheduleVisibleItems() {
  container.querySelectorAll('.chat-item:not(.removing)').forEach(scheduleItem);
}

// ============================================================
// コメント追加
// ============================================================
function isDisplayableChat(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.superChat || msg.gift || msg.sticker || msg.isSystemEvent) return true;
  return String(msg.text || '').trim().length > 0;
}

function addMessage(msg) {
  if (!isDisplayableChat(msg)) return;
  const maxComments  = Math.max(1, Number(cfg?.display?.maxComments) || 8);
  const existing = findVisibleChatItem(msg?.id);
  if (existing) {
    const next = createChatItem(msg);
    existing.replaceWith(next);
    liveItems.set(next, { shownAt: Date.now(), msg, timerId: 0 });
    scheduleItem(next);
    return;
  }

  const el = createChatItem(msg);
  liveItems.set(el, { shownAt: Date.now(), msg, timerId: 0 });
  container.appendChild(el);

  const items = container.querySelectorAll('.chat-item:not(.removing)');
  if (items.length > maxComments) {
    const overflow = items.length - maxComments;
    for (let i = 0; i < overflow; i++) removeItem(items[i]);
  }

  scheduleItem(el);
}

function setPins(list) {
  pinContainer.innerHTML = '';
  pinnedIds.clear();
  const pins = Array.isArray(list) ? list : (list ? [list] : []);
  if (!pins.length) {
    pinContainer.classList.add('hidden');
    return;
  }
  pinContainer.classList.remove('hidden');
  const wrap = document.createElement('div');
  wrap.className = 'pinned-wrap';
  const label = document.createElement('div');
  label.className = 'pinned-label';
  label.textContent = pins.length > 1 ? `📌 ピン留め (${pins.length})` : '📌 ピン留め';
  wrap.appendChild(label);
  for (const msg of pins) {
    if (msg?.id) pinnedIds.add(msg.id);
    const item = createChatItem(msg);
    item.classList.add('pinned-item');
    wrap.appendChild(item);
  }
  pinContainer.appendChild(wrap);
}

function showMembershipBanner(msg) {
  if (!membershipBanner) return;
  membershipBanner.classList.remove('hidden');
  const el = document.createElement('div');
  el.className = 'membership-item';
  const name = msg.author?.name || 'メンバー';
  const text = (msg.text || '').trim() || 'メンバーシップの更新';
  el.textContent = `🎉 ${name}: ${text}`;
  membershipBanner.appendChild(el);
  setTimeout(() => {
    el.remove();
    if (!membershipBanner.children.length) membershipBanner.classList.add('hidden');
  }, 12000);
}

function createChatItem(msg) {
  const item = document.createElement('div');
  item.className = 'chat-item'
    + (msg.superChat ? ' superchat' : '')
    + (msg.gift || msg.type === 'giftEvent' ? ' gift' : '')
    + (msg.isSystemEvent || String(msg.type || '').includes('sponsorOnlyMode') || msg.type === 'chatModeChangeEvent' ? ' system' : '');
  if (msg?.id) item.dataset.msgId = String(msg.id);
  if (msg?.author?.id) item.dataset.authorId = String(msg.author.id);
  if (msg.superChat) applySuperChatTierStyle(item, msg);

  const avatar = document.createElement('img');
  avatar.className = 'avatar';
  avatar.src = msg.author?.iconUrl || '';
  avatar.alt = msg.author?.name || '';
  avatar.loading = 'lazy';
  avatar.onerror = () => { avatar.style.display = 'none'; };

  const body   = document.createElement('div');
  body.className = 'msg-body';

  const header = document.createElement('div');
  header.className = 'msg-header';

  const username = document.createElement('span');
  username.className = 'username';
  username.textContent = msg.author?.name || '—';
  header.appendChild(username);

  if (msg.author?.isOwner) {
    appendRoleBadge(header, 'owner');
  } else if (msg.author?.isModerator) {
    appendRoleBadge(header, 'moderator');
  } else if (msg.author?.isMember) {
    appendRoleBadge(header, 'member');
  }

  if (msg.author?.isFirstTime) {
    appendRoleBadge(header, 'first');
  } else if (msg.author?.isRegular) {
    appendRoleBadge(header, 'regular');
  }

  body.appendChild(header);

  const text = document.createElement('div');
  text.className   = 'msg-text' + (msg.isEmojiOnly ? ' emoji-only' : '');
  text.textContent = msg.text;
  body.appendChild(text);

  if (msg.gift?.imageUrl) {
    const giftImg = document.createElement('img');
    giftImg.className = 'gift-image';
    giftImg.src = msg.gift.imageUrl;
    giftImg.alt = msg.gift.altText || msg.gift.name || 'ギフト';
    giftImg.decoding = 'async';
    giftImg.onerror = () => { giftImg.remove(); };
    body.appendChild(giftImg);
  }

  if (msg.sticker?.imageUrl) {
    const stickerImg = document.createElement('img');
    stickerImg.className = 'sticker-image';
    stickerImg.src = msg.sticker.imageUrl;
    stickerImg.alt = msg.sticker.altText || msg.text || 'Super Sticker';
    stickerImg.decoding = 'async';
    stickerImg.onerror = () => { stickerImg.remove(); };
    body.appendChild(stickerImg);
  }

  const giftMeta = giftMetaText(msg.gift);
  if (giftMeta) {
    const meta = document.createElement('div');
    meta.className = 'gift-meta';
    meta.textContent = giftMeta;
    body.appendChild(meta);
  }

  if (msg.superChat) {
    const amount = document.createElement('div');
    amount.className   = 'superchat-amount';
    amount.textContent = msg.superChat.amountDisplayString ?? '';
    body.appendChild(amount);
  }

  item.appendChild(avatar);
  item.appendChild(body);
  return item;
}

function roleBadgeDefaults(type) {
  if (type === 'owner') return { labelKey: 'badgeOwner', label: '配信者' };
  if (type === 'moderator') return { labelKey: 'badgeModerator', label: 'MOD' };
  if (type === 'member') return { labelKey: 'badgeMember', label: 'メンバー' };
  if (type === 'first') return { labelKey: 'badgeFirst', label: '🔰初見' };
  if (type === 'regular') return { labelKey: 'badgeRegular', label: '⭐常連' };
  return { labelKey: '', label: '' };
}

function appendRoleBadge(header, type) {
  const defaults = roleBadgeDefaults(type);
  const rawLabel = defaults.labelKey ? cfg?.display?.[defaults.labelKey] : undefined;
  const label = rawLabel !== undefined && rawLabel !== null
    ? String(rawLabel)
    : defaults.label;
  const iconUrl = cfg?.display?.badgeIcons?.[type] || '';
  const b = makeBadge(label, type, iconUrl);
  if (b) header.appendChild(b);
}

function makeBadge(label, type, iconUrl) {
  const text = String(label || '');
  const icon = String(iconUrl || '');
  if (!text && !icon) return null;
  const b = document.createElement('span');
  b.className   = `badge badge-${type}`;
  if (icon) {
    const img = document.createElement('img');
    img.className = 'badge-icon';
    img.src = icon;
    img.alt = '';
    img.decoding = 'async';
    b.appendChild(img);
  }
  if (text) {
    const span = document.createElement('span');
    span.className = 'badge-label';
    span.textContent = text;
    b.appendChild(span);
  }
  return b;
}

function removeItem(item) {
  if (!item || item.classList.contains('removing')) return;
  clearItemTimer(item);
  item.classList.add('removing');
  item.addEventListener('animationend', () => item.remove(), { once: true });
}

function removeMessagesById(msgId) {
  const id = String(msgId || '');
  if (!id) return;
  container.querySelectorAll('.chat-item').forEach((el) => {
    if (el.dataset.msgId === id) removeItem(el);
  });
}

function removeMessagesByAuthor(authorId) {
  const id = String(authorId || '');
  if (!id) return;
  container.querySelectorAll('.chat-item').forEach((el) => {
    if (el.dataset.authorId === id) removeItem(el);
  });
}

// ============================================================
// WebSocket 接続（Electron アプリ内から ws://127.0.0.1:3002 で配信）
// ============================================================
function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
return;
  }
  const rehearsal = new URLSearchParams(window.location.search).has('rehearsal');
  const wsUrl = `ws://${window.location.host}${rehearsal ? '/?rehearsal=1' : ''}`;

  try { ws = new WebSocket(wsUrl); }
  catch { scheduleReconnect(); return; }

  ws.addEventListener('open', () => {
    statusDot.className = 'connected';
    reconnectDelay = 1000;
  });

  ws.addEventListener('message', ({ data }) => {
    let packet;
    try { packet = JSON.parse(data); } catch { return; }

    switch (packet.type) {
      case 'init':
        applyConfig(packet.config);
        setPins(packet.pins ?? (packet.pinned ? [packet.pinned] : []));
        break;
      case 'message': addMessage(packet.data); break;
      case 'delete': removeMessagesById(packet.data?.id); break;
      case 'deleteAuthor': removeMessagesByAuthor(packet.data?.authorId); break;
      case 'membership': showMembershipBanner(packet.data); break;
      case 'config':  applyConfig(packet.data); break;
      case 'pins':    setPins(packet.data); break;
      case 'pin':     setPins(packet.data ? [packet.data] : []); break;
      case 'unpin':   setPins([]); break;
    }
  });

  ws.addEventListener('close', () => {
    statusDot.className = 'reconnecting';
    ws = null;
    scheduleReconnect();
  });

  ws.addEventListener('error', () => { statusDot.className = 'disconnected'; });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
    connect();
  }, reconnectDelay);
}

connect();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) connect();
});
