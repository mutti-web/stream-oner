'use strict';

const https = require('https');

const INNERTUBE_HOST = 'www.youtube.com';
/** watch ページから取れないときだけ使うフォールバック（常に HTML の版を優先） */
const INNERTUBE_CLIENT_VERSION_FALLBACK = '2.20261012.01.00';
const INNERTUBE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CHAT_SOURCES = new Set(['auto', 'innertube', 'dataapi']);

function normalizeChatSource(raw) {
  const v = String(raw || 'auto').toLowerCase();
  return CHAT_SOURCES.has(v) ? v : 'auto';
}

/**
 * watch ページ HTML から InnerTube 用キーを取り出す（リポジトリにキーを直書きしない）。
 * @param {string} html
 * @returns {string}
 */
function extractInnertubeApiKeyFromHtml(html) {
  if (!html) return '';
  const patterns = [
    /"INNERTUBE_API_KEY"\s*:\s*"([A-Za-z0-9_-]+)"/,
    /'INNERTUBE_API_KEY'\s*:\s*'([A-Za-z0-9_-]+)'/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return m[1];
  }
  return '';
}

/**
 * @param {string} html
 * @returns {string}
 */
function extractInnertubeClientVersionFromHtml(html) {
  if (!html) return '';
  const patterns = [
    /"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/,
    /'INNERTUBE_CLIENT_VERSION'\s*:\s*'([^']+)'/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return m[1];
  }
  return '';
}

/**
 * @param {string} html
 * @returns {string}
 */
function extractVisitorDataFromHtml(html) {
  if (!html) return '';
  const patterns = [
    /"VISITOR_DATA"\s*:\s*"([^"]+)"/,
    /"visitorData"\s*:\s*"([^"]+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return m[1];
  }
  return '';
}

function asId(value) {
  const id = String(value || '').trim();
  return id;
}

function textFromNode(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node.content === 'string') return node.content.trim();
  if (typeof node.simpleText === 'string') return node.simpleText.trim();
  if (Array.isArray(node.runs)) {
    return node.runs.map((r) => r?.text || '').join('').trim();
  }
  return '';
}

function absoluteImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (raw.startsWith('//')) return `https:${raw}`;
  return raw;
}

function giftImageUrl(image) {
  if (!image) return '';
  if (typeof image === 'string') return absoluteImageUrl(image);
  if (typeof image.url === 'string' && image.url.trim()) return absoluteImageUrl(image.url);
  const thumbs = Array.isArray(image.thumbnails) ? image.thumbnails
    : (Array.isArray(image.sources) ? image.sources : []);
  for (let i = thumbs.length - 1; i >= 0; i -= 1) {
    const url = absoluteImageUrl(thumbs[i]?.url);
    if (url) return url;
  }
  return '';
}

function normalizeStickerDetails(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sticker = {
    id: String(raw.stickerId || raw.id || '').trim(),
    altText: String(raw.altText || '').trim(),
    imageUrl: giftImageUrl(raw.imageUrl || raw.sticker || ''),
  };
  if (!sticker.id && !sticker.altText && !sticker.imageUrl) return null;
  return sticker;
}

function superChatFromStickerDetails(details) {
  if (!details || typeof details !== 'object') {
    return { amountDisplayString: '', userComment: '' };
  }
  const altText = String(details.superStickerMetadata?.altText || details.altText || '').trim();
  return {
    amountMicros: details.amountMicros,
    currency: details.currency,
    amountDisplayString: String(details.amountDisplayString || '').trim(),
    tier: details.tier,
    userComment: altText,
  };
}

function innerTubeAuthor(renderer) {
  const channelId = String(renderer?.authorExternalChannelId || '').trim();
  return {
    name: renderer?.authorName?.simpleText || '—',
    id: channelId.startsWith('UC') ? channelId : '',
    isModerator: !!renderer?.authorBadges?.some((b) => b.liveChatAuthorBadgeRenderer?.icon?.iconType === 'MODERATOR'),
    isMember: !!renderer?.authorBadges?.some((b) => b.liveChatAuthorBadgeRenderer?.icon?.iconType === 'MEMBER'),
    isOwner: !!renderer?.authorBadges?.some((b) => b.liveChatAuthorBadgeRenderer?.icon?.iconType === 'OWNER'),
    iconUrl: absoluteImageUrl(renderer?.authorPhoto?.thumbnails?.[0]?.url || ''),
  };
}

function innerTubePublishedAt(renderer) {
  const ts = Number(renderer?.timestampUsec || 0);
  return new Date(Number.isFinite(ts) ? ts / 1000 : 0).toISOString();
}

function isMembershipType(type) {
  const t = String(type || '');
  return t.includes('memberMilestone')
    || t === 'newSponsorEvent'
    || t === 'membershipGiftingEvent'
    || t === 'giftMembershipReceivedEvent';
}

function isSystemType(type) {
  const t = String(type || '');
  return t === 'chatModeChangeEvent' || t.includes('sponsorOnlyMode');
}

function innerTubeMembershipText(renderer) {
  const parts = [
    textFromNode(renderer?.headerPrimaryText),
    textFromNode(renderer?.headerSubtext),
    textFromNode(renderer?.message),
  ].filter(Boolean);
  return [...new Set(parts)].join(' · ');
}

function systemAuthor() {
  return {
    name: 'システム',
    id: '',
    isModerator: false,
    isMember: false,
    isOwner: false,
    iconUrl: '',
  };
}

function normalizeInnerTubeMembershipGiftPurchase(renderer) {
  if (!renderer || typeof renderer !== 'object') return null;
  const header = renderer.header?.liveChatSponsorshipsHeaderRenderer || {};
  const id = asId(renderer.id) || `innertube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const text = textFromNode(header.primaryText) || 'メンバーギフト';
  return {
    id,
    type: 'membershipGiftingEvent',
    isMembershipEvent: true,
    text,
    isEmojiOnly: false,
    publishedAt: innerTubePublishedAt(renderer),
    author: innerTubeAuthor({
      authorName: header.authorName,
      authorExternalChannelId: renderer.authorExternalChannelId,
      authorBadges: header.authorBadges,
      authorPhoto: header.authorPhoto,
    }),
    superChat: null,
    gift: null,
    sticker: null,
  };
}

function normalizeInnerTubeMembershipGiftRedemption(renderer) {
  if (!renderer || typeof renderer !== 'object') return null;
  const id = asId(renderer.id) || `innertube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const text = textFromNode(renderer.message) || 'メンバーギフトを受け取りました';
  return {
    id,
    type: 'giftMembershipReceivedEvent',
    isMembershipEvent: true,
    text,
    isEmojiOnly: false,
    publishedAt: innerTubePublishedAt(renderer),
    author: innerTubeAuthor(renderer),
    superChat: null,
    gift: null,
    sticker: null,
  };
}

function normalizeInnerTubeModeChange(renderer) {
  if (!renderer || typeof renderer !== 'object') return null;
  const text = [textFromNode(renderer.text), textFromNode(renderer.subtext)].filter(Boolean).join(' · ');
  if (!text) return null;
  const id = asId(renderer.id) || `innertube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    type: 'chatModeChangeEvent',
    isMembershipEvent: false,
    isSystemEvent: true,
    text,
    isEmojiOnly: false,
    publishedAt: innerTubePublishedAt(renderer),
    author: systemAuthor(),
    superChat: null,
    gift: null,
    sticker: null,
  };
}

function pickInnerTubeNextContinuation(cont) {
  const first = cont?.continuations?.[0];
  const token = first?.timedContinuationData?.continuation
    || first?.invalidationContinuationData?.continuation
    || first?.reloadContinuationData?.continuation;
  return typeof token === 'string' && token.length > 20 ? token : '';
}

function isLiveChatEndedPayload(statusCode, body) {
  if (Number(statusCode) !== 403 && Number(statusCode) !== 404) return false;
  const raw = String(body || '');
  return /liveChatEnded|liveChatDisabled|liveChatNotFound/i.test(raw);
}

function makeChatEndedError() {
  const err = new Error('ライブチャットが終了しました');
  err.code = 'CHAT_ENDED';
  return err;
}

function makeQuotaError() {
  const err = new Error('YouTube Data API の利用上限に達しました');
  err.code = 'QUOTA_EXCEEDED';
  return err;
}

function youtubeApiErrorText(err) {
  return `${err?.body || ''} ${err?.message || ''}`;
}

function classifyYoutubeApiError(err) {
  const raw = youtubeApiErrorText(err);
  const status = Number(err?.statusCode || 0);
  if (err?.code === 'CHAT_ENDED' || isLiveChatEndedPayload(status, raw) || /liveChatEnded|liveChatDisabled|liveChatNotFound/i.test(raw)) {
    return 'ended';
  }
  if (/quotaExceeded/i.test(raw)) return 'quota';
  if (/rateLimitExceeded/i.test(raw) || status === 429) return 'rate';
  if (/pageTokenInvalid/i.test(raw)) return 'token';
  return 'other';
}

/** 開始待ちで使う。未ライブは待ち、動画なしは打ち切り、認証失敗は即停止。 */
function clipInnerTubeErrorBody(body, max = 300) {
  return String(body || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function formatInnerTubeHttpError(statusCode, body) {
  const snippet = clipInnerTubeErrorBody(body);
  const err = new Error(snippet
    ? `InnerTube HTTP ${statusCode}: ${snippet}`
    : `InnerTube HTTP ${statusCode}`);
  err.statusCode = Number(statusCode) || 0;
  err.body = String(body || '');
  return err;
}

function shouldAutostartYoutubeChat({ featureEnabled, videoId, hasApiKey, oauthLinked } = {}) {
  return featureEnabled !== false
    && !!String(videoId || '').trim()
    && (!!hasApiKey || !!oauthLinked);
}

function classifyChatConnectError(err) {
  const raw = youtubeApiErrorText(err);
  if (/動画が見つかりません/.test(raw)) return 'not_found';
  if (/ライブ配信中の動画ではありません/.test(raw)) return 'not_live';
  const kind = classifyYoutubeApiError(err);
  if (kind === 'quota' || kind === 'ended' || kind === 'rate') return kind;
  if (Number(err?.statusCode) === 401 || /invalid credentials|authError|login required|unauthorized/i.test(raw)) {
    return 'auth';
  }
  return 'other';
}

function nextPacificResetMs(now = Date.now()) {
  const tz = 'America/Los_Angeles';
  const partsOf = (ms) => {
    const out = {};
    for (const p of new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(ms))) {
      if (p.type !== 'literal') out[p.type] = p.value;
    }
    return out;
  };
  const start = partsOf(now);
  const elapsed = ((Number(start.hour) * 60 + Number(start.minute)) * 60 + Number(start.second)) * 1000;
  let wait = (24 * 60 * 60 * 1000) - elapsed + 60_000;
  // 夏時間の切替日は 24 時間ちょうどにならないので、日付が変わるまで寄せる
  const today = `${start.year}-${start.month}-${start.day}`;
  for (let i = 0; i < 4; i++) {
    const next = partsOf(now + wait);
    if (`${next.year}-${next.month}-${next.day}` !== today) break;
    wait += 60 * 60 * 1000;
  }
  return wait;
}

function takeCompleteJsonValues(buffer) {
  const values = [];
  const str = String(buffer || '');
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /[\s,\[\]]/.test(str[i])) i += 1;
    if (i >= str.length) return { values, rest: '' };
    if (str[i] !== '{' && str[i] !== '[') {
      return { values, rest: str.slice(i) };
    }
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let closed = false;
    for (; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') depth += 1;
      if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          const raw = str.slice(start, i + 1);
          values.push(JSON.parse(raw));
          i += 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) return { values, rest: str.slice(start) };
  }
  return { values, rest: '' };
}

function extractStreamResponses(text) {
  const taken = takeCompleteJsonValues(text);
  if (taken.rest.trim()) {
    throw new Error('stream 応答の解析に失敗しました');
  }
  const out = [];
  for (const value of taken.values) {
    if (Array.isArray(value)) out.push(...value);
    else out.push(value);
  }
  return out;
}

function normalizeInnerTubePaidSticker(renderer) {
  if (!renderer || typeof renderer !== 'object') return null;
  const id = asId(renderer.id) || `innertube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const altText = String(renderer.sticker?.accessibility?.accessibilityData?.label || '').trim();
  const sticker = normalizeStickerDetails({
    altText,
    imageUrl: renderer.sticker,
  });
  const text = altText || 'Super Sticker';
  return {
    id,
    type: 'superStickerEvent',
    isMembershipEvent: false,
    text,
    isEmojiOnly: false,
    publishedAt: innerTubePublishedAt(renderer),
    author: innerTubeAuthor(renderer),
    superChat: {
      amountDisplayString: String(renderer.purchaseAmountText?.simpleText || '').trim(),
      userComment: text,
    },
    sticker,
    gift: null,
  };
}

function normalizeGiftDetails(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const combo = Number(raw.comboCount);
  const jewels = Number(raw.jewelsAmount);
  const gift = {
    name: String(raw.giftName || raw.name || '').trim(),
    jewelsAmount: Number.isFinite(jewels) ? jewels : null,
    comboCount: Number.isFinite(combo) && combo > 0 ? combo : null,
    imageUrl: giftImageUrl(raw.giftUrl || raw.imageUrl || raw.giftImage || ''),
    altText: String(raw.altText || raw.giftImageA11yLabel || '').trim(),
    duration: String(raw.giftDuration || raw.duration || '').trim(),
  };
  if (!gift.name && !gift.imageUrl && gift.jewelsAmount == null && gift.comboCount == null && !gift.altText) {
    return null;
  }
  return gift;
}

function normalizeInnerTubeGift(vm) {
  if (!vm || typeof vm !== 'object') return null;
  const id = asId(vm.id);
  if (!id) return null;
  const text = textFromNode(vm.text) || textFromNode(vm.giftImageA11yLabel) || 'ギフト';
  const authorName = textFromNode(vm.authorName) || '—';
  const channelId = String(vm.authorExternalChannelId || '').trim();
  const imageUrl = giftImageUrl(vm.giftImage);
  const gift = normalizeGiftDetails({
    name: textFromNode(vm.giftName) || '',
    imageUrl,
    altText: textFromNode(vm.giftImageA11yLabel),
    comboCount: vm.comboCount,
    jewelsAmount: vm.jewelsAmount,
  }) || {
    name: '',
    jewelsAmount: null,
    comboCount: null,
    imageUrl,
    altText: textFromNode(vm.giftImageA11yLabel),
    duration: '',
  };
  const ts = Number(vm.timestampUsec);
  return {
    id,
    type: 'giftEvent',
    isMembershipEvent: false,
    text,
    isEmojiOnly: false,
    publishedAt: Number.isFinite(ts) && ts > 0
      ? new Date(ts / 1000).toISOString()
      : new Date().toISOString(),
    author: {
      name: authorName,
      id: channelId.startsWith('UC') ? channelId : '',
      isModerator: false,
      isMember: false,
      isOwner: false,
      iconUrl: vm.authorPhoto?.thumbnails?.[0]?.url || '',
    },
    superChat: null,
    gift,
  };
}

/**
 * InnerTube の live chat actions を、表示と削除のイベント列へ変換する。
 * 削除は addChatItemAction 以外で届くため、ここでまとめて拾う。
 * @param {object[]} actions
 * @param {(item: object) => object|null} normalizeItem
 * @returns {Array<{kind: string, message?: object, id?: string, authorId?: string}>}
 */
function parseInnerTubeChatActions(actions, normalizeItem) {
  const events = [];
  const normalize = typeof normalizeItem === 'function' ? normalizeItem : () => null;

  for (const act of actions || []) {
    const singleId = asId(act?.removeChatItemAction?.targetItemId || act?.markChatItemAsDeletedAction?.targetItemId);
    if (singleId) {
      events.push({ kind: 'delete', id: singleId });
      continue;
    }

    const authorId = asId(
      act?.removeChatItemByAuthorAction?.externalChannelId
      || act?.markChatItemsByAuthorAsDeletedAction?.externalChannelId,
    );
    if (authorId) {
      events.push({ kind: 'deleteAuthor', authorId });
      continue;
    }

    if (act?.replaceChatItemAction) {
      const targetId = asId(act.replaceChatItemAction.targetItemId);
      const replacement = act.replaceChatItemAction.replacementItem;
      if (replacement?.liveChatPlaceholderItemRenderer) {
        const placeholderId = asId(replacement.liveChatPlaceholderItemRenderer.id) || targetId;
        if (placeholderId) events.push({ kind: 'delete', id: placeholderId });
        continue;
      }
      const replaced = normalize(replacement);
      if (replaced) events.push({ kind: 'message', message: replaced });
      continue;
    }

    const item = act?.addChatItemAction?.item || act?.item;
    if (!item) continue;
    if (item.liveChatPlaceholderItemRenderer) {
      const placeholderId = asId(item.liveChatPlaceholderItemRenderer.id);
      if (placeholderId) events.push({ kind: 'delete', id: placeholderId });
      continue;
    }
    const message = normalize(item);
    if (message) events.push({ kind: 'message', message });
  }
  return events;
}

/**
 * Data API の liveChatMessages をイベント列へ変換する。
 * tombstone の id は削除された元メッセージの id。userBannedEvent は作者単位の取り消しとして扱う。
 * @param {object[]} items
 * @param {(item: object) => object|null} normalizeItem
 */
function parseDataApiChatItems(items, normalizeItem) {
  const events = [];
  const normalize = typeof normalizeItem === 'function' ? normalizeItem : () => null;

  for (const item of items || []) {
    const type = item?.snippet?.type;
    if (type === 'tombstone') {
      const id = asId(item.id);
      if (id) events.push({ kind: 'delete', id });
      continue;
    }
    if (type === 'userBannedEvent') {
      const authorId = asId(item?.snippet?.userBannedDetails?.bannedUserDetails?.channelId);
      if (authorId) events.push({ kind: 'deleteAuthor', authorId });
      continue;
    }
    const message = normalize(item);
    if (!message) continue;
    if (isSilentChatMessage(item, message)) continue;
    events.push({ kind: 'message', message });
  }
  return events;
}

function isSilentChatMessage(item, message) {
  const sn = item?.snippet || {};
  const type = sn.type || message?.type;
  if (type === 'pollEvent' || type === 'chatEndedEvent' || type === 'fanFundingEvent') return true;
  if (message?.isMembershipEvent || message?.isSystemEvent || message?.superChat || message?.gift || message?.sticker) {
    return false;
  }
  if (sn.hasDisplayContent === false) return true;
  return !String(message?.text || '').trim();
}

function findAllByKey(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Object.prototype.hasOwnProperty.call(obj, key)) out.push(obj[key]);
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') findAllByKey(v, key, out);
  }
  return out;
}

/**
 * liveChatRenderer の reloadContinuation を優先し、なければ長い continuation を使う。
 * @param {object} initial
 * @returns {string}
 */
function pickLiveChatContinuation(initial) {
  const liveChat = findAllByKey(initial, 'liveChatRenderer')[0];
  const reload = liveChat?.continuations?.[0]?.reloadContinuationData?.continuation;
  if (typeof reload === 'string' && reload.length > 20) return reload;

  const conts = findAllByKey(initial, 'continuation');
  let best = '';
  for (const c of conts) {
    const token = typeof c === 'string' ? c : c?.continuation;
    if (typeof token === 'string' && token.length > best.length) best = token;
  }
  return best.length > 20 ? best : '';
}

/**
 * YouTube ライブチャット ポーラー（Data API 優先）
 *
 * - 既定 (auto): 連携または API キーがあれば Data API stream
 * - キーも連携も無いとき: watch ページから実行時取得したキーで InnerTube
 * - auto のクォータ超過: InnerTube へ切り替える
 * - Data API のクォータ以外の失敗: Data API のまま再試行する
 * - InnerTube ポーリング失敗時: watch ページからキー／continuation を再取得してリトライ
 */
class YouTubeChatPoller {
  constructor(ytConfig, onMessages, onEnded) {
    this.config = ytConfig || {};
    this.onMessages = onMessages;
    this.onEnded = typeof onEnded === 'function' ? onEnded : null;
    this.continuation = null;
    this.liveChatId = null;
    this.nextPageToken = null;
    this.timer = null;
    this.retryCount = 0;
    this.MAX_RETRY = 10;
    this.running = false;
    this.useDataApi = false;
    this.chatSource = 'auto';
    this.activeBackend = null;
    this.useStream = false;
    this.streamFailCount = 0;
    this.allowInnerTubeOnQuota = false;
    this.phase = null;
    this._streamReq = null;
    this._streamEnded = false;
    this._waitResolve = null;
    /** InnerTube POST 用。watch HTML から実行時取得。ハードコードしない */
    this._innertubeKey = '';
    this._innertubeClientVersion = '';
    this._visitorData = '';
  }

  _buildInnertubeClient() {
    const client = {
      clientName: 'WEB',
      clientVersion: this._innertubeClientVersion || INNERTUBE_CLIENT_VERSION_FALLBACK,
      hl: 'ja',
      gl: 'JP',
      userAgent: INNERTUBE_USER_AGENT,
    };
    if (this._visitorData) client.visitorData = this._visitorData;
    return client;
  }

  async _hasOAuthToken() {
    if (typeof this.config.getAccessToken !== 'function') return false;
    try {
      return !!String(await this.config.getAccessToken() || '').trim();
    } catch (_) {
      return false;
    }
  }

  async _resolveStartMode() {
    const chatSource = normalizeChatSource(this.config.chatSource);
    const hasKey = !!String(this.config.apiKey || '').trim();
    const hasToken = await this._hasOAuthToken();
    const hasDataApi = hasKey || hasToken;
    this.chatSource = chatSource;

    if (chatSource === 'dataapi') {
      if (!hasDataApi) throw new Error('Data API を使うには API キーか YouTube 連携が必要です');
      return { useDataApi: true, allowDataApiFallback: false, allowInnerTubeOnQuota: false };
    }
    if (chatSource === 'innertube') {
      return { useDataApi: false, allowDataApiFallback: false, allowInnerTubeOnQuota: false };
    }
    // auto: 連携または API キーがあれば公式 API を優先
    return {
      useDataApi: hasDataApi,
      allowDataApiFallback: hasDataApi,
      allowInnerTubeOnQuota: true,
    };
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.continuation = null;
    this.liveChatId = null;
    this.activeBackend = null;
    this._innertubeKey = '';
    this._innertubeClientVersion = '';
    this._visitorData = '';
    this.useStream = false;
    this.streamFailCount = 0;
    this.nextPageToken = null;

    let mode;
    try {
      mode = await this._resolveStartMode();
    } catch (e) {
      this.running = false;
      throw e;
    }
    this.useDataApi = mode.useDataApi;
    this.allowInnerTubeOnQuota = !!mode.allowInnerTubeOnQuota;
    this.allowDataApiFallback = !!mode.allowDataApiFallback;
    this._setPhase('connecting');

    try {
      await this._connectUntilReady();
      if (!this.running) return;
      this._poll();
    } catch (err) {
      console.error('[Poller] 起動エラー:', err.message);
      this.running = false;
      this.activeBackend = null;
      this._setPhase(null);
      throw err;
    }
  }

  _setPhase(phase) {
    if (this.phase === phase) return;
    this.phase = phase;
    try {
      this.config.onPhaseChange?.(phase);
    } catch (e) {
      console.error('[Poller] 状態通知に失敗:', e?.message || e);
    }
  }

  _connectWaitMs(attempt) {
    const min = Math.max(1, Number(this.config.connectWaitMinMs) || 5000);
    const step = Math.max(0, Number(this.config.connectWaitStepMs) || 5000);
    const max = Math.max(min, Number(this.config.connectWaitMaxMs) || 15000);
    return Math.min(min + (attempt * step), max);
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      this._waitResolve = resolve;
      this.timer = setTimeout(() => {
        this._waitResolve = null;
        this.timer = null;
        resolve();
      }, ms);
    });
  }

  async _openChatSession() {
    if (this.useDataApi) {
      this.liveChatId = await this._fetchLiveChatIdDataApi();
      this.useStream = true;
      this.activeBackend = 'dataapi-stream';
      console.log('[Poller] liveChatId (Data API stream):', this.liveChatId);
      return;
    }
    try {
      this.continuation = await this._fetchLiveChatContinuation();
      this.activeBackend = 'innertube';
      console.log('[Poller] InnerTube continuation 取得済み');
    } catch (err) {
      if (!this.allowDataApiFallback) throw err;
      const kind = classifyChatConnectError(err);
      // 未ライブや一時失敗は、キー／連携があるとき Data API でも取り直す
      if (kind !== 'not_live' && kind !== 'other') throw err;
      console.warn('[Poller] InnerTube 失敗、Data API へフォールバック:', err.message);
      this.useDataApi = true;
      this.liveChatId = await this._fetchLiveChatIdDataApi();
      this.useStream = true;
      this.activeBackend = 'dataapi-stream';
    }
  }

  async _connectUntilReady() {
    const notFoundLimit = Math.max(1, Number(this.config.videoNotFoundLimit) || 3);
    let notFoundCount = 0;
    let attempt = 0;
    while (this.running) {
      try {
        await this._openChatSession();
        if (!this.running) return;
        this._setPhase('running');
        return;
      } catch (err) {
        if (!this.running) return;
        const kind = classifyChatConnectError(err);
        if (kind === 'ended' || kind === 'quota' || kind === 'auth') throw err;
        if (kind === 'not_found') {
          notFoundCount += 1;
          if (notFoundCount >= notFoundLimit) throw err;
        } else {
          notFoundCount = 0;
        }
        this._setPhase(kind === 'not_live' || kind === 'not_found' ? 'waiting' : 'reconnecting');
        const waitMs = kind === 'rate' ? 5000 : this._connectWaitMs(attempt);
        attempt += 1;
        console.warn(`[Poller] チャット開始待ち (${kind}): ${err.message}`);
        await this._sleep(waitMs);
      }
    }
  }

  _finishChat(reason = 'ended') {
    if (!this.running) return;
    if (reason === 'quota') {
      console.log('[Poller] Data API の利用上限のため停止します');
    } else if (reason === 'error') {
      console.log('[Poller] リトライ上限のため停止します');
    } else {
      console.log('[Poller] ライブチャット終了を検知したので停止します');
    }
    this.stop();
    try {
      this.onEnded?.(reason);
    } catch (e) {
      console.error('[Poller] 終了通知に失敗:', e?.message || e);
    }
  }

  stop() {
    this.running = false;
    this.activeBackend = null;
    this.useStream = false;
    this.phase = null;
    this._innertubeKey = '';
    this._innertubeClientVersion = '';
    this._visitorData = '';
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this._waitResolve) {
      const resolve = this._waitResolve;
      this._waitResolve = null;
      resolve();
    }
    if (this._streamReq) {
      this._streamReq.destroy();
      this._streamReq = null;
    }
    console.log('[Poller] 停止しました');
  }

  updateConfig(ytConfig) {
    this.config = ytConfig;
  }

  /**
   * watch ページから InnerTube キーを取り直す（直書きしない）。
   * @param {{ force?: boolean }} [opts]
   */
  async _ensureInnertubeKey(opts = {}) {
    if (!opts.force && this._innertubeKey) {
      return { key: this._innertubeKey, html: null };
    }
    const videoId = String(this.config.videoId || '').trim();
    if (!videoId) throw new Error('videoId が未設定です');

    const html = await this._getText(`https://${INNERTUBE_HOST}/watch?v=${encodeURIComponent(videoId)}`);
    this._innertubeKey = extractInnertubeApiKeyFromHtml(html);
    this._innertubeClientVersion = extractInnertubeClientVersionFromHtml(html)
      || this._innertubeClientVersion
      || INNERTUBE_CLIENT_VERSION_FALLBACK;
    this._visitorData = extractVisitorDataFromHtml(html) || this._visitorData;
    if (!this._innertubeKey) {
      throw new Error('InnerTube API キーを動画ページから取得できませんでした');
    }
    return { key: this._innertubeKey, html };
  }

  /**
   * liveChatRenderer の reloadContinuation を優先し、なければ長い continuation を使う。
   * @param {object} initial
   * @returns {string}
   */
  _pickLiveChatContinuation(initial) {
    return pickLiveChatContinuation(initial);
  }

  async _fetchLiveChatContinuation() {
    const { html } = await this._ensureInnertubeKey({ force: true });

    const initial = this._parseYtInitialData(html);
    if (!initial) throw new Error('動画ページの解析に失敗しました');

    const token = this._pickLiveChatContinuation(initial);
    if (token) return token;
    throw new Error('ライブ配信中の動画ではありません（またはチャット continuation が見つかりません）');
  }

  /** キー失効・HTTP 4xx などで、キーと continuation をまとめて取り直す */
  async _refreshInnertubeSession() {
    this._innertubeKey = '';
    this.continuation = await this._fetchLiveChatContinuation();
  }

  _parseYtInitialData(html) {
    const markers = ['var ytInitialData = ', 'ytInitialData = '];
    for (const m of markers) {
      const idx = html.indexOf(m);
      if (idx < 0) continue;
      const start = idx + m.length;
      const json = this._extractJsonObject(html, start);
      if (json) {
        try { return JSON.parse(json); } catch (_) { /* try next */ }
      }
    }
    return null;
  }

  _extractJsonObject(str, start) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
    return null;
  }

  _findAll(obj, key, out = []) {
    return findAllByKey(obj, key, out);
  }

  async _dataApiAuth() {
    if (typeof this.config.getAccessToken === 'function') {
      try {
        const token = String(await this.config.getAccessToken() || '').trim();
        if (token) {
          return { headers: { Authorization: `Bearer ${token}` }, keyQuery: '' };
        }
      } catch (_) { /* API キーへ落とす */ }
    }
    const key = String(this.config.apiKey || '').trim();
    if (!key) throw new Error('Data API を使うには API キーか YouTube 連携が必要です');
    return { headers: {}, keyQuery: `&key=${encodeURIComponent(key)}` };
  }

  async _fetchLiveChatIdDataApi() {
    const auth = await this._dataApiAuth();
    const url =
      `https://www.googleapis.com/youtube/v3/videos` +
      `?part=liveStreamingDetails` +
      `&id=${encodeURIComponent(this.config.videoId)}` +
      auth.keyQuery;
    const data = await this._getJson(url, auth.headers);
    if (!data.items?.length) throw new Error(`動画が見つかりません: ${this.config.videoId}`);
    const chatId = data.items[0]?.liveStreamingDetails?.activeLiveChatId;
    if (!chatId) throw new Error('ライブ配信中の動画ではありません（または既に終了）');
    return chatId;
  }

  _emitEvents(events) {
    if (!events?.length) return;
    try {
      this.onMessages(events);
    } catch (handlerErr) {
      console.error('[Poller] メッセージ処理エラー:', handlerErr?.message || handlerErr);
    }
  }

  _handleStreamPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.error) {
      const err = new Error(payload.error.message || 'YouTube API error');
      err.body = JSON.stringify(payload);
      err.statusCode = Number(payload.error.code) || 403;
      throw err;
    }
    if (payload.nextPageToken) this.nextPageToken = payload.nextPageToken;
    if (payload.offlineAt) this._streamEnded = true;
    const events = parseDataApiChatItems(payload.items || [], (item) => this._normalizeDataApiItem(item));
    this._emitEvents(events);
  }

  async _handlePollError(err) {
    const kind = classifyYoutubeApiError(err);
    if (kind === 'ended' || err?.code === 'CHAT_ENDED') {
      this._finishChat('ended');
      return;
    }
    if (kind === 'quota' || err?.code === 'QUOTA_EXCEEDED') {
      await this._handleQuotaExceeded();
      return;
    }
    if (kind === 'token') {
      console.warn('[Poller] pageToken が無効なため取り直します');
      this.nextPageToken = null;
      this._setPhase('reconnecting');
      this.timer = setTimeout(() => this._poll(), 1000);
      return;
    }
    if (kind === 'rate') {
      console.warn('[Poller] レート制限のため待機します');
      this._setPhase('reconnecting');
      this.timer = setTimeout(() => this._poll(), 5000);
      return;
    }

    console.error('[Poller] ポーリングエラー:', err.message);
    this._setPhase('reconnecting');
    if (this.useDataApi && this.useStream) {
      this.streamFailCount += 1;
      if (this.streamFailCount >= 3) {
        console.warn('[Poller] stream が不安定なため list ポーリングへ切り替えます');
        this.useStream = false;
        this.activeBackend = 'dataapi';
        try { this.config.onBackendChange?.(); } catch (_) { /* ignore */ }
      }
    }
    if (!this.useDataApi) {
      try {
        console.warn('[Poller] InnerTube キー／continuation を再取得します');
        await this._refreshInnertubeSession();
      } catch (refreshErr) {
        console.warn('[Poller] InnerTube 再取得失敗:', refreshErr.message);
      }
    }
    this.retryCount++;
    if (this.retryCount > this.MAX_RETRY) {
      console.error('[Poller] リトライ上限に達しました。停止します。');
      this._finishChat('error');
      return;
    }
    const backoff = Math.min(5000 * 2 ** this.retryCount, 300_000);
    this.timer = setTimeout(() => this._poll(), backoff);
  }

  async _handleQuotaExceeded() {
    if (this.allowInnerTubeOnQuota) {
      try {
        console.warn('[Poller] Data API 上限のため InnerTube へ切り替えます');
        this.useDataApi = false;
        this.useStream = false;
        this.continuation = await this._fetchLiveChatContinuation();
        this.activeBackend = 'innertube';
        this.retryCount = 0;
        try { this.config.onBackendChange?.(); } catch (_) { /* ignore */ }
        this._poll();
        return;
      } catch (e) {
        console.error('[Poller] InnerTube 切替に失敗:', e.message);
      }
    }
    const waitMs = nextPacificResetMs();
    this._finishChat('quota');
    console.warn(`[Poller] Data API は太平洋時間の翌日まで使いません（約 ${Math.round(waitMs / 60000)} 分）`);
  }

  async _poll() {
    if (!this.running) return;

    try {
      if (this.useDataApi && this.useStream) {
        this._streamEnded = false;
        await this._streamDataApiOnce();
        this.retryCount = 0;
        this.streamFailCount = 0;
        this._setPhase('running');
        if (this._streamEnded) {
          this._finishChat('ended');
          return;
        }
        this.timer = setTimeout(() => this._poll(), 250);
        return;
      }

      let events = [];
      let interval = this.config.pollingIntervalMs || 3000;
      let ended = false;
      if (this.useDataApi) {
        const r = await this._pollDataApi();
        events = r.events;
        interval = Math.max(interval, r.intervalMs);
        this.retryCount = 0;
        this._setPhase('running');
      } else {
        const r = await this._pollInnerTube();
        events = r.events;
        interval = Math.max(interval, r.intervalMs);
        if (r.continuation) this.continuation = r.continuation;
        ended = !!r.ended;
        this.retryCount = 0;
        this._setPhase('running');
      }

      this._emitEvents(events);

      if (ended) {
        this._finishChat();
        return;
      }

      this.timer = setTimeout(() => this._poll(), interval);
    } catch (err) {
      await this._handlePollError(err);
    }
  }

  async _pollInnerTube() {
    const body = {
      context: { client: this._buildInnertubeClient() },
      continuation: this.continuation,
    };
    const data = await this._postInnerTube('/youtubei/v1/live_chat/get_live_chat', body);
    let intervalMs = 3000;
    let nextContinuation = this.continuation;

    const cont = data?.continuationContents?.liveChatContinuation;
    const picked = pickInnerTubeNextContinuation(cont);
    if (picked) {
      nextContinuation = picked;
      intervalMs = Number(
        cont?.continuations?.[0]?.timedContinuationData?.timeoutMs
        || cont?.continuations?.[0]?.invalidationContinuationData?.timeoutMs
        || intervalMs,
      ) || intervalMs;
    }

    const actions = cont?.actions || data?.actions || [];
    const events = parseInnerTubeChatActions(actions, (item) => this._normalizeInnerTubeItem(item));
    const messages = events.filter((ev) => ev.kind === 'message').map((ev) => ev.message);
    const ended = !picked;

    return { events, messages, intervalMs, continuation: ended ? null : nextContinuation, ended };
  }

  async _pollDataApi() {
    const auth = await this._dataApiAuth();
    let url =
      `https://www.googleapis.com/youtube/v3/liveChat/messages` +
      `?liveChatId=${encodeURIComponent(this.liveChatId)}` +
      `&part=snippet,authorDetails` +
      `&maxResults=200` +
      auth.keyQuery;
    if (this.nextPageToken) {
      url += `&pageToken=${encodeURIComponent(this.nextPageToken)}`;
    }
    let data;
    try {
      data = await this._getJson(url, auth.headers);
    } catch (err) {
      const kind = classifyYoutubeApiError(err);
      if (kind === 'ended') throw makeChatEndedError();
      if (kind === 'quota') throw makeQuotaError();
      throw err;
    }
    this.nextPageToken = data.nextPageToken;
    if (data.offlineAt) {
      throw makeChatEndedError();
    }
    const events = parseDataApiChatItems(data.items || [], (item) => this._normalizeDataApiItem(item));
    const messages = events.filter((ev) => ev.kind === 'message').map((ev) => ev.message);
    return {
      events,
      messages,
      intervalMs: data.pollingIntervalMillis ?? 5000,
    };
  }

  async _streamDataApiOnce() {
    const auth = await this._dataApiAuth();
    let url =
      `https://youtube.googleapis.com/youtube/v3/liveChat/messages/stream` +
      `?liveChatId=${encodeURIComponent(this.liveChatId)}` +
      `&part=snippet,authorDetails` +
      `&maxResults=200` +
      `&hl=ja` +
      auth.keyQuery;
    if (this.nextPageToken) {
      url += `&pageToken=${encodeURIComponent(this.nextPageToken)}`;
    }

    await new Promise((resolve, reject) => {
      const req = https.get(url, {
        headers: { 'User-Agent': INNERTUBE_USER_AGENT, ...auth.headers },
      }, (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            const err = new Error(`HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.body = body;
            reject(err);
          });
          return;
        }

        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          try {
            const taken = takeCompleteJsonValues(buf);
            buf = taken.rest;
            for (const value of taken.values) {
              if (Array.isArray(value)) {
                for (const item of value) this._handleStreamPayload(item);
              } else {
                this._handleStreamPayload(value);
              }
            }
          } catch (e) {
            reject(e);
            req.destroy();
          }
        });
        res.on('end', () => {
          try {
            if (buf.trim()) {
              for (const payload of extractStreamResponses(buf)) {
                this._handleStreamPayload(payload);
              }
            }
            resolve();
          } catch (e) {
            reject(e);
          }
        });
      });
      this._streamReq = req;
      req.on('error', reject);
      req.setTimeout(40000, () => req.destroy(new Error('ストリームタイムアウト')));
    });
    this._streamReq = null;
  }

  _normalizeInnerTubeItem(item) {
    // 「チャットへようこそ／プライバシー…」等のシステム通知はオーバーレイ対象外
    if (item.liveChatViewerEngagementMessageRenderer) return null;
    if (item.giftMessageViewModel) return normalizeInnerTubeGift(item.giftMessageViewModel);
    if (item.liveChatPaidStickerRenderer) return normalizeInnerTubePaidSticker(item.liveChatPaidStickerRenderer);
    if (item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer) {
      return normalizeInnerTubeMembershipGiftPurchase(item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer);
    }
    if (item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer) {
      return normalizeInnerTubeMembershipGiftRedemption(item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer);
    }
    if (item.liveChatModeChangeMessageRenderer) {
      return normalizeInnerTubeModeChange(item.liveChatModeChangeMessageRenderer);
    }

    const renderer =
      item.liveChatTextMessageRenderer ||
      item.liveChatPaidMessageRenderer ||
      item.liveChatMembershipItemRenderer;
    if (!renderer) return null;

    const id = renderer.id || `innertube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const runs = renderer.message?.runs || renderer.headerText?.runs || [];
    let text = runs.map((r) => r.text || '').join('').trim();

    let type = 'textMessageEvent';
    let superChat = null;
    if (item.liveChatPaidMessageRenderer) {
      type = 'superChatEvent';
      superChat = {
        amountDisplayString: renderer.purchaseAmountText?.simpleText || '',
        userComment: text,
      };
    }
    if (item.liveChatMembershipItemRenderer) {
      type = 'newSponsorEvent';
      text = innerTubeMembershipText(renderer) || text;
    }

    const emojiOnlyRegex = /^[\p{Extended_Pictographic}\s]+$/u;
    const isMembershipEvent = isMembershipType(type);

    return {
      id,
      type,
      isMembershipEvent,
      text: superChat?.userComment || text,
      isEmojiOnly: text.length > 0 && emojiOnlyRegex.test(text),
      publishedAt: innerTubePublishedAt(renderer),
      author: innerTubeAuthor(renderer),
      superChat,
    };
  }

  _normalizeDataApiItem(item) {
    const sn = item.snippet;
    const au = item.authorDetails;
    const type = sn.type || 'unknown';
    const gift = type === 'giftEvent' ? normalizeGiftDetails(sn.giftDetails) : null;
    const sticker = type === 'superStickerEvent'
      ? normalizeStickerDetails(sn.superStickerDetails?.superStickerMetadata || sn.superStickerDetails)
      : null;
    const superChat = sn.superChatDetails
      ?? (type === 'superStickerEvent' ? superChatFromStickerDetails(sn.superStickerDetails) : null);
    let text = String(sn.displayMessage ?? '').trim()
      || gift?.name
      || gift?.altText
      || sticker?.altText
      || (type === 'superStickerEvent' ? 'Super Sticker' : '');
    if (!text && type === 'membershipGiftingEvent') {
      const count = Number(sn.membershipGiftingDetails?.giftMembershipsCount);
      text = Number.isFinite(count) && count > 0 ? `${count} 人にメンバーギフト` : 'メンバーギフト';
    }
    if (!text && type === 'giftMembershipReceivedEvent') {
      text = 'メンバーギフトを受け取りました';
    }
    if (!text && type === 'sponsorOnlyModeStartedEvent') text = 'メンバー限定モードが開始されました';
    if (!text && type === 'sponsorOnlyModeEndedEvent') text = 'メンバー限定モードが終了しました';
    const emojiOnlyRegex = /^[\p{Extended_Pictographic}\s]+$/u;
    const system = isSystemType(type);
    return {
      id: item.id,
      type,
      isMembershipEvent: isMembershipType(type),
      isSystemEvent: system,
      text,
      isEmojiOnly: text.length > 0 && emojiOnlyRegex.test(text),
      publishedAt: sn.publishedAt,
      author: {
        name: au?.displayName || (system ? 'システム' : ''),
        id: au?.channelId || '',
        isModerator: au?.isChatModerator ?? false,
        isMember: au?.isChatSponsor ?? false,
        isOwner: au?.isChatOwner ?? false,
        iconUrl: au?.profileImageUrl ?? '',
      },
      superChat,
      gift,
      sticker,
    };
  }

  _postInnerTube(path, body) {
    const key = String(this._innertubeKey || '').trim();
    if (!key) {
      return Promise.reject(new Error('InnerTube API キー未取得です（動画ページの再取得が必要です）'));
    }
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: INNERTUBE_HOST,
        path: `${path}?key=${encodeURIComponent(key)}&prettyPrint=false`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'User-Agent': INNERTUBE_USER_AGENT,
          Origin: `https://${INNERTUBE_HOST}`,
        },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const err = formatInnerTubeHttpError(res.statusCode, data);
            console.warn('[Poller]', err.message);
            reject(err);
            return;
          }
          try {
            const json = JSON.parse(data);
            if (json.error) reject(new Error(json.error.message || 'InnerTube error'));
            else resolve(json);
          } catch (e) {
            reject(new Error(`JSON解析エラー: ${e.message}`));
          }
        });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('リクエストタイムアウト')));
      req.write(payload);
      req.end();
    });
  }

  _getJson(url, extraHeaders = {}) {
    return this._getText(url, extraHeaders).then((t) => {
      const json = JSON.parse(t);
      if (json.error) {
        const err = new Error(`YouTube API: ${json.error.message}`);
        err.statusCode = Number(json.error.code) || 403;
        err.body = t;
        throw err;
      }
      return json;
    });
  }

  _getText(url, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, {
        headers: { 'User-Agent': INNERTUBE_USER_AGENT, ...extraHeaders },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const err = new Error(`HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.body = body;
            reject(err);
            return;
          }
          resolve(body);
        });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('リクエストタイムアウト')));
    });
  }
}

module.exports = YouTubeChatPoller;
module.exports.normalizeChatSource = normalizeChatSource;
module.exports.CHAT_SOURCES = CHAT_SOURCES;
module.exports.extractInnertubeApiKeyFromHtml = extractInnertubeApiKeyFromHtml;
module.exports.extractInnertubeClientVersionFromHtml = extractInnertubeClientVersionFromHtml;
module.exports.extractVisitorDataFromHtml = extractVisitorDataFromHtml;
module.exports.pickLiveChatContinuation = pickLiveChatContinuation;
module.exports.findAllByKey = findAllByKey;
module.exports.parseInnerTubeChatActions = parseInnerTubeChatActions;
module.exports.parseDataApiChatItems = parseDataApiChatItems;
module.exports.normalizeGiftDetails = normalizeGiftDetails;
module.exports.normalizeInnerTubeGift = normalizeInnerTubeGift;
module.exports.normalizeStickerDetails = normalizeStickerDetails;
module.exports.normalizeInnerTubePaidSticker = normalizeInnerTubePaidSticker;
module.exports.pickInnerTubeNextContinuation = pickInnerTubeNextContinuation;
module.exports.isLiveChatEndedPayload = isLiveChatEndedPayload;
module.exports.isSilentChatMessage = isSilentChatMessage;
module.exports.classifyYoutubeApiError = classifyYoutubeApiError;
module.exports.classifyChatConnectError = classifyChatConnectError;
module.exports.formatInnerTubeHttpError = formatInnerTubeHttpError;
module.exports.shouldAutostartYoutubeChat = shouldAutostartYoutubeChat;
module.exports.nextPacificResetMs = nextPacificResetMs;
module.exports.extractStreamResponses = extractStreamResponses;
module.exports.takeCompleteJsonValues = takeCompleteJsonValues;
