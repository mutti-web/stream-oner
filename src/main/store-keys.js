'use strict';

const badgeIcons = require('./badge-icons');
const superchatTiers = require('./superchat-tiers');

const YT_K = {
  videoId: 'yt.videoId',
  apiKey: 'yt.apiKey',
  chatSource: 'yt.chatSource',
  pollingInterval: 'yt.pollingIntervalMs',
  maxComments: 'yt.maxComments',
  showDuration: 'yt.showDurationMs',
  animMode: 'yt.animMode',
  position: 'yt.position',
  width: 'yt.width',
  gap: 'yt.gap',
  ngWords: 'yt.ngWords',
  ngUserIds: 'yt.ngUserIds',
  allowMembers: 'yt.allowMembersOnly',
  superChatOnly: 'yt.showSuperChatOnly',
  hideBotCmds: 'yt.hideBotCommands',
  botPrefix: 'yt.botCommandPrefix',
  badgeFirst: 'yt.badgeFirst',
  badgeRegular: 'yt.badgeRegular',
  badgeMember: 'yt.badgeMember',
  badgeModerator: 'yt.badgeModerator',
  badgeOwner: 'yt.badgeOwner',
  badgeIconFirst: badgeIcons.PATH_KEYS.first,
  badgeIconRegular: badgeIcons.PATH_KEYS.regular,
  badgeIconMember: badgeIcons.PATH_KEYS.member,
  badgeIconModerator: badgeIcons.PATH_KEYS.moderator,
  badgeIconOwner: badgeIcons.PATH_KEYS.owner,
  badgeThreshold: 'yt.badgeThreshold',
  batchProcessLimit: 'yt.batchProcessLimit',
  superChatTiers: superchatTiers.STORE_KEY,
};

/** プリセットが扱うオーバーレイ見た目キー（YT_K の別名） */
const YT_OVERLAY_K = {
  maxComments: YT_K.maxComments,
  showDurationMs: YT_K.showDuration,
  animMode: YT_K.animMode,
  position: YT_K.position,
  width: YT_K.width,
  gap: YT_K.gap,
  badgeFirst: YT_K.badgeFirst,
  badgeRegular: YT_K.badgeRegular,
  badgeMember: YT_K.badgeMember,
  badgeModerator: YT_K.badgeModerator,
  badgeOwner: YT_K.badgeOwner,
  badgeIconFirst: YT_K.badgeIconFirst,
  badgeIconRegular: YT_K.badgeIconRegular,
  badgeIconMember: YT_K.badgeIconMember,
  badgeIconModerator: YT_K.badgeIconModerator,
  badgeIconOwner: YT_K.badgeIconOwner,
  badgeThreshold: YT_K.badgeThreshold,
  superChatTiers: YT_K.superChatTiers,
};

const SUITE_K = {
  discordEnabled: 'suite.discordEnabled',
  youtubeEnabled: 'suite.youtubeEnabled',
  avatarEnabled: 'avatar.enabled',
  desktopOverlayEnabled: 'suite.desktopOverlayEnabled',
  dashboardChatLimit: 'suite.dashboardChatLimit',
  dashboardScLimit: 'suite.dashboardScLimit',
};

const REMOTE_K = {
  enabled: 'remote.enabled',
  port: 'remote.port',
  sessionTtlHours: 'remote.sessionTtlHours',
  maxSessions: 'remote.maxSessions',
  maxWsPerSession: 'remote.maxWsPerSession',
  bindHost: 'remote.bindHost',
  lanPreferredAddress: 'remote.lanPreferredAddress',
};

const UI_K = {
  themePreference: 'ui.themePreference',
  accentPreset: 'ui.accentPreset',
};

const OVERLAY_MAX_COMMENTS = { min: 1, max: 20, default: 8 };
const OVERLAY_WIDTH = { min: 200, max: 1200, default: 400 };
const OVERLAY_GAP = { min: 0, max: 48, default: 6 };
const DASHBOARD_CHAT_LIMIT = { min: 50, max: 2000, default: 500 };
const DASHBOARD_SC_LIMIT = { min: 10, max: 200, default: 50 };
const DEFAULT_SHOW_DURATION_MS = 8000;

function clampInt(raw, spec) {
  const n = Number(raw);
  return Math.max(
    spec.min,
    Math.min(spec.max, Number.isFinite(n) ? n : spec.default),
  );
}

function clampMaxComments(raw) {
  const n = Number(raw);
  return Math.max(
    OVERLAY_MAX_COMMENTS.min,
    Math.min(OVERLAY_MAX_COMMENTS.max, Number.isFinite(n) ? n : OVERLAY_MAX_COMMENTS.default),
  );
}

function clampOverlayWidth(raw) {
  return clampInt(raw, OVERLAY_WIDTH);
}

function clampOverlayGap(raw) {
  return clampInt(raw, OVERLAY_GAP);
}

/**
 * 表示時間（ms）。0 以下 / 非数は永久表示。
 * @param {unknown} raw
 * @param {number} [fallbackWhenMissing=8000] キー未設定時など undefined 向け（0 は永久なので fallback しない）
 */
function normalizeShowDurationMs(raw, fallbackWhenMissing = DEFAULT_SHOW_DURATION_MS) {
  if (raw === undefined || raw === null || raw === '') {
    return fallbackWhenMissing;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function clampDashboardChatLimit(raw) {
  return clampInt(raw, DASHBOARD_CHAT_LIMIT);
}

function clampDashboardScLimit(raw) {
  return clampInt(raw, DASHBOARD_SC_LIMIT);
}

module.exports = {
  YT_K,
  YT_OVERLAY_K,
  SUITE_K,
  REMOTE_K,
  UI_K,
  OVERLAY_MAX_COMMENTS,
  DASHBOARD_CHAT_LIMIT,
  DASHBOARD_SC_LIMIT,
  DEFAULT_SHOW_DURATION_MS,
  clampMaxComments,
  clampOverlayWidth,
  clampOverlayGap,
  normalizeShowDurationMs,
  clampDashboardChatLimit,
  clampDashboardScLimit,
};
