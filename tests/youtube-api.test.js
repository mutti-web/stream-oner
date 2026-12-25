'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const YouTubeChatPoller = require('../src/main/youtube-api.js');
const {
  extractInnertubeApiKeyFromHtml,
  extractInnertubeClientVersionFromHtml,
  extractVisitorDataFromHtml,
  normalizeChatSource,
  pickLiveChatContinuation,
  parseInnerTubeChatActions,
  parseDataApiChatItems,
  normalizeInnerTubeGift,
  pickInnerTubeNextContinuation,
  isLiveChatEndedPayload,
  isSilentChatMessage,
  classifyYoutubeApiError,
  nextPacificResetMs,
  extractStreamResponses,
  takeCompleteJsonValues,
  formatInnerTubeHttpError,
  shouldAutostartYoutubeChat,
} = YouTubeChatPoller;

describe('youtube-api innertube key extraction', () => {
  it('extracts INNERTUBE_API_KEY from watch-like HTML', () => {
    const html = '<script>ytcfg.set({"INNERTUBE_API_KEY":"AIzaSyExampleKeyFromPage1234567890","foo":1});</script>';
    assert.equal(extractInnertubeApiKeyFromHtml(html), 'AIzaSyExampleKeyFromPage1234567890');
  });

  it('extracts client version and visitorData from watch-like HTML', () => {
    const html = '<script>ytcfg.set({"INNERTUBE_CLIENT_VERSION":"2.20261012.01.00","VISITOR_DATA":"CgtVisitorExample123","INNERTUBE_API_KEY":"AIzaSyExampleKeyFromPage1234567890"});</script>';
    assert.equal(extractInnertubeClientVersionFromHtml(html), '2.20261012.01.00');
    assert.equal(extractVisitorDataFromHtml(html), 'CgtVisitorExample123');
  });

  it('returns empty when key is absent', () => {
    assert.equal(extractInnertubeApiKeyFromHtml('<html></html>'), '');
  });

  it('does not ship a hardcoded InnerTube key constant in module source', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../src/main/youtube-api.js'), 'utf8');
    // 実キー文字列をテストに埋め込まない（Secret scanning 対策）。定数直書きの形だけ禁止する。
    assert.equal(/\b(?:const|let|var)\s+INNERTUBE_KEY\b/.test(src), false);
    assert.equal(/INNERTUBE_KEY\s*=\s*['"]AIza/.test(src), false);
  });
});

describe('normalizeChatSource', () => {
  it('defaults unknown to auto', () => {
    assert.equal(normalizeChatSource('nope'), 'auto');
    assert.equal(normalizeChatSource('dataapi'), 'dataapi');
  });
});

describe('pickLiveChatContinuation', () => {
  it('prefers liveChatRenderer reloadContinuation', () => {
    const token = pickLiveChatContinuation({
      contents: {
        liveChatRenderer: {
          continuations: [{
            reloadContinuationData: { continuation: 'RELOAD_CONTINUATION_TOKEN_ABCDEFG' },
          }],
        },
      },
      other: { continuation: 'SHORT' },
    });
    assert.equal(token, 'RELOAD_CONTINUATION_TOKEN_ABCDEFG');
  });

  it('falls back to the longest continuation string', () => {
    const long = 'X'.repeat(40);
    const token = pickLiveChatContinuation({
      a: { continuation: 'short-token-value' },
      b: { continuation: long },
    });
    assert.equal(token, long);
  });

  it('returns empty when tokens are too short', () => {
    assert.equal(pickLiveChatContinuation({ continuation: 'abc' }), '');
  });
});

describe('parseInnerTubeChatActions', () => {
  const normalize = (item) => {
    const renderer = item?.liveChatTextMessageRenderer;
    if (!renderer) return null;
    return { id: renderer.id, text: 'ok' };
  };

  it('keeps message order and emits deletes for remove actions and placeholders', () => {
    const events = parseInnerTubeChatActions([
      { addChatItemAction: { item: { liveChatTextMessageRenderer: { id: 'm1' } } } },
      { addChatItemAction: { item: { liveChatPlaceholderItemRenderer: { id: 'gone' } } } },
      { removeChatItemAction: { targetItemId: 'm1' } },
      { markChatItemsByAuthorAsDeletedAction: { externalChannelId: 'UCban' } },
    ], normalize);
    assert.deepEqual(events, [
      { kind: 'message', message: { id: 'm1', text: 'ok' } },
      { kind: 'delete', id: 'gone' },
      { kind: 'delete', id: 'm1' },
      { kind: 'deleteAuthor', authorId: 'UCban' },
    ]);
  });

  it('treats a placeholder replacement as a delete', () => {
    const events = parseInnerTubeChatActions([
      {
        replaceChatItemAction: {
          targetItemId: 'm2',
          replacementItem: { liveChatPlaceholderItemRenderer: { id: 'm2' } },
        },
      },
    ], normalize);
    assert.deepEqual(events, [{ kind: 'delete', id: 'm2' }]);
  });
});

describe('parseDataApiChatItems', () => {
  it('maps tombstone and ban without creating display rows', () => {
    const events = parseDataApiChatItems([
      { id: 'keep', snippet: { type: 'textMessageEvent', displayMessage: 'hello' } },
      { id: 'gone', snippet: { type: 'tombstone' } },
      {
        id: 'ban-event',
        snippet: {
          type: 'userBannedEvent',
          userBannedDetails: { bannedUserDetails: { channelId: 'UCbad' } },
        },
      },
    ], (item) => ({ id: item.id, type: item.snippet.type, text: item.snippet.displayMessage || '' }));
    assert.deepEqual(events, [
      { kind: 'message', message: { id: 'keep', type: 'textMessageEvent', text: 'hello' } },
      { kind: 'delete', id: 'gone' },
      { kind: 'deleteAuthor', authorId: 'UCbad' },
    ]);
  });
});

describe('gift normalization', () => {
  const poller = new YouTubeChatPoller({ videoId: 'x', apiKey: 'k' }, () => {});

  it('keeps InnerTube giftMessageViewModel as a gift event', () => {
    const msg = poller._normalizeInnerTubeItem({
      giftMessageViewModel: {
        id: 'gift-1',
        authorName: { content: '@viewer ' },
        text: { content: 'sent Heart' },
        giftImageA11yLabel: '@viewer sent a gift, Heart',
        giftImage: { thumbnails: [{ url: 'https://example.test/heart.png' }] },
      },
    });
    assert.equal(msg.type, 'giftEvent');
    assert.equal(msg.text, 'sent Heart');
    assert.equal(msg.author.name, '@viewer');
    assert.equal(msg.gift.imageUrl, 'https://example.test/heart.png');
    assert.equal(msg.superChat, null);
  });

  it('reads Data API giftDetails and combo fields', () => {
    const msg = poller._normalizeDataApiItem({
      id: 'gift-2',
      snippet: {
        type: 'giftEvent',
        displayMessage: 'sent Gold coin',
        publishedAt: '2026-01-01T00:00:00Z',
        giftDetails: {
          giftName: 'Gold coin',
          jewelsAmount: 20,
          comboCount: 2,
          giftUrl: 'https://example.test/coin.png',
          giftDuration: '3.5s',
          altText: 'Gold coin',
        },
      },
      authorDetails: {
        displayName: 'Viewer',
        channelId: 'UCviewer',
        isChatModerator: false,
        isChatSponsor: false,
        isChatOwner: false,
        profileImageUrl: '',
      },
    });
    assert.equal(msg.type, 'giftEvent');
    assert.equal(msg.gift.name, 'Gold coin');
    assert.equal(msg.gift.jewelsAmount, 20);
    assert.equal(msg.gift.comboCount, 2);
    assert.equal(msg.gift.imageUrl, 'https://example.test/coin.png');
    assert.equal(msg.gift.duration, '3.5s');
  });

  it('returns null for an empty InnerTube gift', () => {
    assert.equal(normalizeInnerTubeGift({}), null);
  });
});

describe('super sticker normalization', () => {
  const poller = new YouTubeChatPoller({ videoId: 'x', apiKey: 'k' }, () => {});

  it('keeps InnerTube paid stickers as super chats with image and alt text', () => {
    const msg = poller._normalizeInnerTubeItem({
      liveChatPaidStickerRenderer: {
        id: 'sticker-1',
        timestampUsec: '1000000',
        authorName: { simpleText: '@viewer' },
        authorExternalChannelId: 'UCviewer',
        purchaseAmountText: { simpleText: '¥200' },
        sticker: {
          thumbnails: [{ url: '//example.test/sticker.png' }],
          accessibility: { accessibilityData: { label: 'sparkle cat' } },
        },
      },
    });
    assert.equal(msg.type, 'superStickerEvent');
    assert.equal(msg.text, 'sparkle cat');
    assert.equal(msg.superChat.amountDisplayString, '¥200');
    assert.equal(msg.sticker.imageUrl, 'https://example.test/sticker.png');
    assert.equal(msg.sticker.altText, 'sparkle cat');
    assert.equal(msg.gift, null);
  });

  it('maps Data API superStickerDetails onto superChat without inventing an image', () => {
    const msg = poller._normalizeDataApiItem({
      id: 'sticker-2',
      snippet: {
        type: 'superStickerEvent',
        displayMessage: 'Super Sticker',
        publishedAt: '2026-01-01T00:00:00Z',
        superStickerDetails: {
          amountDisplayString: '¥200',
          amountMicros: '200000000',
          currency: 'JPY',
          tier: 2,
          superStickerMetadata: {
            stickerId: 'pack/cat',
            altText: 'sparkle cat',
          },
        },
      },
      authorDetails: {
        displayName: 'Viewer',
        channelId: 'UCviewer',
        isChatModerator: false,
        isChatSponsor: false,
        isChatOwner: false,
        profileImageUrl: '',
      },
    });
    assert.equal(msg.type, 'superStickerEvent');
    assert.equal(msg.text, 'Super Sticker');
    assert.equal(msg.superChat.amountDisplayString, '¥200');
    assert.equal(msg.superChat.amountMicros, '200000000');
    assert.equal(msg.sticker.id, 'pack/cat');
    assert.equal(msg.sticker.altText, 'sparkle cat');
    assert.equal(msg.sticker.imageUrl, '');
  });
});

describe('A1 remaining chat events', () => {
  const poller = new YouTubeChatPoller({ videoId: 'x', apiKey: 'k' }, () => {});

  it('reads InnerTube membership text from header fields', () => {
    const msg = poller._normalizeInnerTubeItem({
      liveChatMembershipItemRenderer: {
        id: 'mem-1',
        timestampUsec: '1000',
        authorName: { simpleText: 'New member' },
        headerPrimaryText: { runs: [{ text: 'Welcome to membership!' }] },
        headerSubtext: { simpleText: 'Member for 1 month' },
      },
    });
    assert.equal(msg.type, 'newSponsorEvent');
    assert.equal(msg.isMembershipEvent, true);
    assert.equal(msg.text, 'Welcome to membership! · Member for 1 month');
  });

  it('maps InnerTube membership gift purchase and redemption to membership events', () => {
    const purchase = poller._normalizeInnerTubeItem({
      liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
        id: 'gift-p',
        timestampUsec: '1000',
        authorExternalChannelId: 'UCgiver',
        header: {
          liveChatSponsorshipsHeaderRenderer: {
            primaryText: { runs: [{ text: 'Gifted 5 memberships' }] },
            authorName: { simpleText: 'Gifter' },
          },
        },
      },
    });
    assert.equal(purchase.type, 'membershipGiftingEvent');
    assert.equal(purchase.isMembershipEvent, true);
    assert.equal(purchase.text, 'Gifted 5 memberships');
    assert.equal(purchase.author.name, 'Gifter');

    const redemption = poller._normalizeInnerTubeItem({
      liveChatSponsorshipsGiftRedemptionAnnouncementRenderer: {
        id: 'gift-r',
        timestampUsec: '1000',
        authorName: { simpleText: 'Receiver' },
        message: { runs: [{ text: 'received a gift membership' }] },
      },
    });
    assert.equal(redemption.type, 'giftMembershipReceivedEvent');
    assert.equal(redemption.isMembershipEvent, true);
    assert.equal(redemption.text, 'received a gift membership');
  });

  it('maps InnerTube mode change to a system row', () => {
    const msg = poller._normalizeInnerTubeItem({
      liveChatModeChangeMessageRenderer: {
        id: 'mode-1',
        timestampUsec: '1000',
        text: { runs: [{ text: 'Members-only mode is on' }] },
        subtext: { simpleText: 'Members can chat' },
      },
    });
    assert.equal(msg.type, 'chatModeChangeEvent');
    assert.equal(msg.isSystemEvent, true);
    assert.equal(msg.text, 'Members-only mode is on · Members can chat');
    assert.equal(msg.author.name, 'システム');
  });

  it('maps Data API membership gifts and mode changes', () => {
    const gift = poller._normalizeDataApiItem({
      id: 'dg-1',
      snippet: {
        type: 'membershipGiftingEvent',
        membershipGiftingDetails: { giftMembershipsCount: 3 },
      },
      authorDetails: { displayName: 'Gifter', channelId: 'UCg' },
    });
    assert.equal(gift.isMembershipEvent, true);
    assert.equal(gift.text, '3 人にメンバーギフト');

    const received = poller._normalizeDataApiItem({
      id: 'dg-2',
      snippet: { type: 'giftMembershipReceivedEvent' },
      authorDetails: { displayName: 'Receiver', channelId: 'UCr' },
    });
    assert.equal(received.isMembershipEvent, true);
    assert.equal(received.text, 'メンバーギフトを受け取りました');

    const mode = poller._normalizeDataApiItem({
      id: 'mode-2',
      snippet: { type: 'sponsorOnlyModeStartedEvent' },
    });
    assert.equal(mode.isSystemEvent, true);
    assert.equal(mode.text, 'メンバー限定モードが開始されました');
    assert.equal(mode.author.name, 'システム');
  });

  it('drops silent Data API rows and keeps paid or membership rows', () => {
    const events = parseDataApiChatItems([
      { id: 'poll', snippet: { type: 'pollEvent', displayMessage: 'vote' } },
      { id: 'ended', snippet: { type: 'chatEndedEvent' } },
      { id: 'empty', snippet: { type: 'textMessageEvent', displayMessage: '' } },
      { id: 'hidden', snippet: { type: 'textMessageEvent', displayMessage: 'nope', hasDisplayContent: false } },
      { id: 'keep', snippet: { type: 'textMessageEvent', displayMessage: 'hello' } },
      { id: 'gift', snippet: { type: 'membershipGiftingEvent' } },
    ], (item) => poller._normalizeDataApiItem(item));
    assert.deepEqual(events.map((ev) => ev.message.id), ['keep', 'gift']);
    assert.equal(isSilentChatMessage({ snippet: { type: 'pollEvent' } }, { text: 'vote' }), true);
  });

  it('detects InnerTube continuation end and Data API liveChatEnded', () => {
    assert.equal(pickInnerTubeNextContinuation({
      continuations: [{ timedContinuationData: { continuation: 'NEXT_CONTINUATION_TOKEN_ABCDEFG' } }],
    }), 'NEXT_CONTINUATION_TOKEN_ABCDEFG');
    assert.equal(pickInnerTubeNextContinuation({ continuations: [] }), '');
    assert.equal(isLiveChatEndedPayload(403, '{"error":{"errors":[{"reason":"liveChatEnded"}]}}'), true);
    assert.equal(isLiveChatEndedPayload(403, '{"error":{"message":"quota"}}'), false);
  });
});

describe('A2 stream and A3 quota classification', () => {
  it('splits concatenated stream JSON and arrays', () => {
    const a = { nextPageToken: 't1', items: [{ id: '1' }] };
    const b = { nextPageToken: 't2', items: [{ id: '2' }] };
    assert.deepEqual(extractStreamResponses(`${JSON.stringify(a)}\n${JSON.stringify(b)}`), [a, b]);
    assert.deepEqual(extractStreamResponses(JSON.stringify([a, b])), [a, b]);
    const partial = takeCompleteJsonValues(`${JSON.stringify(a)}{"nextPageToken":`);
    assert.deepEqual(partial.values, [a]);
    assert.equal(partial.rest, '{"nextPageToken":');
  });

  it('classifies quota, rate limit, ended, and invalid token', () => {
    assert.equal(classifyYoutubeApiError({ statusCode: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' }), 'quota');
    assert.equal(classifyYoutubeApiError({ statusCode: 403, body: '{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}' }), 'rate');
    assert.equal(classifyYoutubeApiError({ statusCode: 403, body: '{"error":{"errors":[{"reason":"liveChatEnded"}]}}' }), 'ended');
    assert.equal(classifyYoutubeApiError({ statusCode: 400, body: '{"error":{"errors":[{"reason":"pageTokenInvalid"}]}}' }), 'token');
    assert.equal(classifyYoutubeApiError({ statusCode: 500, body: 'oops' }), 'other');
  });

  it('waits until the next Pacific midnight window', () => {
    const wait = nextPacificResetMs(Date.parse('2026-12-25T20:00:00Z'));
    assert.equal(wait > 0, true);
    assert.equal(wait <= 26 * 60 * 60 * 1000, true);
  });

  it('prefers OAuth over an API key for Data API auth', async () => {
    const linked = new YouTubeChatPoller({
      apiKey: 'key-from-settings',
      getAccessToken: async () => 'oauth-token',
    }, () => {}, null);
    const linkedAuth = await linked._dataApiAuth();
    assert.equal(linkedAuth.headers.Authorization, 'Bearer oauth-token');
    assert.equal(linkedAuth.keyQuery, '');

    const keyed = new YouTubeChatPoller({ apiKey: 'key-from-settings' }, () => {}, null);
    const keyedAuth = await keyed._dataApiAuth();
    assert.equal(keyedAuth.headers.Authorization, undefined);
    assert.match(keyedAuth.keyQuery, /key=key-from-settings/);
  });

  it('switches auto quota to InnerTube and stops Data API-only quota', async () => {
    let ended = null;
    const auto = new YouTubeChatPoller({ chatSource: 'auto' }, () => {}, (reason) => { ended = reason; });
    auto.running = true;
    auto.useDataApi = true;
    auto.useStream = true;
    auto.allowInnerTubeOnQuota = true;
    auto._fetchLiveChatContinuation = async () => 'cont-1';
    auto._poll = async () => {};
    await auto._handleQuotaExceeded();
    assert.equal(auto.activeBackend, 'innertube');
    assert.equal(auto.useDataApi, false);
    assert.equal(ended, null);
    auto.stop();

    const dataapi = new YouTubeChatPoller({ chatSource: 'dataapi' }, () => {}, (reason) => { ended = reason; });
    dataapi.running = true;
    dataapi.useDataApi = true;
    dataapi.allowInnerTubeOnQuota = false;
    await dataapi._handleQuotaExceeded();
    assert.equal(ended, 'quota');
    assert.equal(dataapi.running, false);
  });

  it('clears an invalid page token, waits on rate limit, and falls back to list', async () => {
    const poller = new YouTubeChatPoller({}, () => {}, null);
    poller.running = true;
    poller.useDataApi = true;
    poller.useStream = true;
    poller.nextPageToken = 'stale';
    await poller._handlePollError({
      statusCode: 400,
      body: '{"error":{"errors":[{"reason":"pageTokenInvalid"}]}}',
    });
    assert.equal(poller.nextPageToken, null);
    poller.stop();

    poller.running = true;
    poller.useDataApi = true;
    poller.useStream = true;
    poller.streamFailCount = 0;
    await poller._handlePollError({
      statusCode: 403,
      body: '{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}',
    });
    assert.equal(poller.useStream, true);
    assert.equal(poller.streamFailCount, 0);
    poller.stop();

    poller.running = true;
    poller.useDataApi = true;
    poller.useStream = true;
    poller.streamFailCount = 0;
    poller.retryCount = 0;
    for (let i = 0; i < 3; i++) {
      await poller._handlePollError({ statusCode: 500, message: 'stream failed' });
      if (poller.timer) {
        clearTimeout(poller.timer);
        poller.timer = null;
      }
    }
    assert.equal(poller.useStream, false);
    assert.equal(poller.activeBackend, 'dataapi');
    poller.stop();
  });
});

describe('A5 InnerTube positioning', () => {
  it('uses Data API when linked or keyed, otherwise InnerTube', async () => {
    const keyed = new YouTubeChatPoller({ chatSource: 'auto', apiKey: 'k' }, () => {}, null);
    assert.equal((await keyed._resolveStartMode()).useDataApi, true);

    const linked = new YouTubeChatPoller({
      chatSource: 'auto',
      getAccessToken: async () => 'token',
    }, () => {}, null);
    assert.equal((await linked._resolveStartMode()).useDataApi, true);

    const bare = new YouTubeChatPoller({ chatSource: 'auto' }, () => {}, null);
    const bareMode = await bare._resolveStartMode();
    assert.equal(bareMode.useDataApi, false);
    assert.equal(bareMode.allowInnerTubeOnQuota, true);
  });

  it('does not fall back to InnerTube on a non-quota Data API error', async () => {
    const poller = new YouTubeChatPoller({ chatSource: 'auto', apiKey: 'k' }, () => {}, null);
    poller.running = true;
    poller.useDataApi = true;
    poller.useStream = true;
    poller.allowInnerTubeOnQuota = true;
    poller.chatSource = 'auto';
    await poller._handlePollError({ statusCode: 500, message: 'temporary', body: 'oops' });
    assert.equal(poller.useDataApi, true);
    assert.equal(poller.activeBackend, null);
    poller.stop();
  });

  it('does not autostart without an API key or YouTube link', () => {
    assert.equal(shouldAutostartYoutubeChat({
      featureEnabled: true,
      videoId: 'vid',
      hasApiKey: false,
      oauthLinked: false,
    }), false);
    assert.equal(shouldAutostartYoutubeChat({
      featureEnabled: true,
      videoId: 'vid',
      hasApiKey: true,
      oauthLinked: false,
    }), true);
    assert.equal(shouldAutostartYoutubeChat({
      featureEnabled: true,
      videoId: 'vid',
      hasApiKey: false,
      oauthLinked: true,
    }), true);
  });

  it('keeps a short InnerTube error body', () => {
    const err = formatInnerTubeHttpError(400, '{"error":{"message":"invalid argument","code":400}}');
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /InnerTube HTTP 400: /);
    assert.match(err.message, /invalid argument/);
    const long = formatInnerTubeHttpError(400, 'x'.repeat(400));
    assert.equal(long.message.length < 340, true);
  });
});
