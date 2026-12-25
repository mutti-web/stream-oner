'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const suiteLayout = require('../src/main/suite-layout.js');
const suitePorts = require('../src/main/suite-ports.js');
const settingsExport = require('../src/main/settings-export.js');
const { normalizeSlotOffsets, clampSlotOffsetPct } = require('../src/main/avatar-slot-config.js');
const { listLanIPv4Candidates, resolveLanIPv4 } = require('../src/main/remote-lan-utils.js');

describe('suite-layout.normalizeLayout', () => {
  it('fills defaults for empty input', () => {
    const out = suiteLayout.normalizeLayout({});
    assert.equal(out.discord.anchor, 'top-left');
    assert.equal(out.avatar.widthPx, 960);
  });

  it('clamps invalid anchor', () => {
    const out = suiteLayout.normalizeLayout({
      discord: { anchor: 'center', offsetX: 9999, widthPx: 50 },
    });
    assert.equal(out.discord.anchor, 'top-left');
    assert.equal(out.discord.offsetX, 1920);
    assert.ok(out.discord.widthPx >= 120);
  });
});

describe('suite-ports', () => {
  it('returns defaults when store empty', () => {
    const p = suitePorts.getSuitePorts({ get: () => undefined });
    assert.deepEqual(p, suitePorts.DEFAULT_PORTS);
  });

  it('clamps stored ports', () => {
    const p = suitePorts.getSuitePorts({
      get: (k) => (k === 'suite.ports.youtube' ? 80 : undefined),
    });
    assert.equal(p.youtube, 1024);
  });

  it('injects bound ports into suite and rehearsal frames', () => {
    const ports = { discordHttp: 34100, discordWs: 34101, youtube: 34102, avatar: 34103 };
    const suite = fs.readFileSync(path.join(__dirname, '../src/renderer/suite-combined-overlay.html'), 'utf8');
    const rehearsal = fs.readFileSync(path.join(__dirname, '../src/renderer/rehearsal-preview.html'), 'utf8');
    const suiteOut = suitePorts.injectOverlayFramePorts(suite, ports);
    const rehearsalOut = suitePorts.injectOverlayFramePorts(rehearsal, ports, { rehearsal: true });

    assert.match(suiteOut, /id="layer-discord"[^>]*src="http:\/\/127\.0\.0\.1:34100\/overlay"/);
    assert.match(suiteOut, /id="layer-youtube"[^>]*src="http:\/\/127\.0\.0\.1:34102\/overlay"/);
    assert.doesNotMatch(suiteOut, /layer-youtube"[^>]*rehearsal=1/);
    assert.match(suiteOut, /id="layer-avatar"[^>]*src="http:\/\/127\.0\.0\.1:34103\/overlay"/);

    assert.match(rehearsalOut, /id="layer-youtube"[^>]*src="http:\/\/127\.0\.0\.1:34102\/overlay\?rehearsal=1"/);
    assert.match(rehearsalOut, /window\.__SUITE_OBS_PORTS__=\{"discordHttp":34100,"youtube":34102,"avatar":34103\}/);
  });

  it('injects the Discord overlay WebSocket port', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/renderer/obs-overlay.html'), 'utf8');
    const out = suitePorts.injectDiscordWsPort(html, 34101);
    assert.match(out, /const WS_URL = 'ws:\/\/127\.0\.0\.1:34101';/);
    assert.doesNotMatch(out, /ws:\/\/127\.0\.0\.1:3001/);
  });
});

describe('settings-export.validateImportPayload', () => {
  it('rejects missing settings', () => {
    const r = settingsExport.validateImportPayload({ version: 1 });
    assert.equal(r.ok, false);
  });

  it('accepts valid payload', () => {
    const r = settingsExport.validateImportPayload({
      version: 1,
      settings: { 'suite.discordEnabled': true },
    });
    assert.equal(r.ok, true);
  });
});

describe('avatar-slot-config.normalizeSlotOffsets', () => {
  it('migrates px to percent', () => {
    const slot = normalizeSlotOffsets({ slotOffsetX: 96, slotOffsetY: 42 });
    assert.equal(slot.slotOffsetXPct, 10);
    assert.equal(slot.slotOffsetYPct, 10);
  });

  it('clamps percent', () => {
    assert.equal(clampSlotOffsetPct(200), 100);
    assert.equal(clampSlotOffsetPct(-150), -100);
  });
});

describe('remote-lan-utils', () => {
  it('listLanIPv4Candidates returns array', () => {
    const list = listLanIPv4Candidates();
    assert.ok(Array.isArray(list));
    for (const c of list) {
      assert.ok(c.address);
      assert.ok(c.interfaceName);
    }
  });

  it('resolveLanIPv4 prefers valid address', () => {
    const list = listLanIPv4Candidates();
    if (!list.length) return;
    assert.equal(resolveLanIPv4(list[0].address), list[0].address);
    assert.equal(resolveLanIPv4('999.999.999.999'), list[0].address);
  });
});
