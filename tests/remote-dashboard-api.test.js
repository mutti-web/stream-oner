'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const RemoteDashboardApi = require('../src/main/remote-dashboard-api.js');

describe('RemoteDashboardApi getState recentMessages', () => {
  it('includes recentMessages and drops duplicate ids', async () => {
    const api = new RemoteDashboardApi(() => ({
      store: { get() { return ''; }, getSecret() { return ''; } },
      ytManager: {
        getStatus: () => ({ pollerRunning: false, serverRunning: true }),
        getConfig: () => ({ videoId: 'vid', hasApiKey: true }),
        getPinnedMessages: () => [],
        getRecentMessages: () => [
          { id: 'a', text: 'one' },
          { id: 'b', text: 'two' },
          { id: 'a', text: 'dup' },
        ],
        getSessionParticipants: () => [],
      },
      getSuiteFeaturesSnapshot: () => ({ dashboardChatLimit: 500 }),
      getVideoAutofill: () => ({ status: 'idle', seq: 0, message: '' }),
    }));
    const state = await api.getState();
    assert.ok(Array.isArray(state.recentMessages));
    assert.deepEqual(state.recentMessages.map((m) => m.id), ['a', 'b']);
  });
});
