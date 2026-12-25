'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policy = require('../src/main/local-file-policy');
const customCss = require('../src/main/custom-css');
const settingsExport = require('../src/main/settings-export');
const suitePresets = require('../src/main/suite-presets');
const { getClientIp } = require('../src/main/remote-dashboard-server');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function mockStore(initial = {}) {
  const data = { ...initial };
  return {
    get(key, def) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : def;
    },
    set(key, val) {
      data[key] = val;
    },
  };
}

function retainPreviousCssIfInvalid(store, previousPath) {
  const next = String(store.get('customCssPath', '') || '').trim();
  if (!next) return false;
  if (policy.validateCustomCssPath(next).ok) return false;
  store.set('customCssPath', previousPath);
  return true;
}

describe('local file policy', () => {
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sos-file-policy-'));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a regular css file under 1 MiB and rejects other files', () => {
    const cssPath = path.join(dir, 'ok.css');
    const txtPath = path.join(dir, 'no.txt');
    const bigPath = path.join(dir, 'big.css');
    fs.writeFileSync(cssPath, 'body { color: red; }');
    fs.writeFileSync(txtPath, 'nope');
    fs.writeFileSync(bigPath, Buffer.alloc(policy.CSS_MAX_BYTES + 1, 97));

    assert.equal(policy.validateCustomCssPath(cssPath).ok, true);
    assert.equal(policy.validateCustomCssPath(txtPath).ok, false);
    assert.equal(policy.validateCustomCssPath(bigPath).ok, false);
    assert.equal(policy.validateCustomCssPath(dir).ok, false);
    assert.equal(policy.validateCustomCssPath('').empty, true);
  });

  it('reads png magic and rejects mismatched bytes', () => {
    const pngPath = path.join(dir, 'ok.png');
    const fakePath = path.join(dir, 'fake.png');
    fs.writeFileSync(pngPath, PNG_1X1);
    fs.writeFileSync(fakePath, 'not-an-image');
    const ok = policy.validateImagePath(pngPath);
    assert.equal(ok.ok, true);
    assert.equal(ok.mime, 'image/png');
    assert.equal(policy.validateImagePath(fakePath).ok, false);
  });

  it('approves dialog paths and saved store image paths only', () => {
    const pngPath = path.join(dir, 'saved.png');
    fs.writeFileSync(pngPath, PNG_1X1);
    const approvals = policy.createPathApprovals();
    const store = mockStore({
      'avatar.p1Reactions': [{ id: 'react-abcd', label: 'hi', path: pngPath }],
    });
    assert.equal(policy.isApprovedImagePath(pngPath, { approvals, store }), true);
    assert.equal(policy.isApprovedImagePath(path.join(dir, 'other.png'), { approvals, store }), false);
    approvals.add(path.join(dir, 'picked.png'));
    assert.equal(policy.isApprovedImagePath(path.join(dir, 'picked.png'), { approvals, store }), true);
  });

  it('serves custom css only from a validated saved path', () => {
    const cssPath = path.join(dir, 'theme.css');
    const txtPath = path.join(dir, 'theme.txt');
    fs.writeFileSync(cssPath, '.ok{color:blue}');
    fs.writeFileSync(txtPath, '.bad{color:red}');
    customCss.invalidateCustomCssCache();
    assert.equal(customCss.getCustomCssContent(mockStore({ customCssPath: cssPath })), '.ok{color:blue}');
    customCss.invalidateCustomCssCache();
    assert.equal(customCss.getCustomCssContent(mockStore({ customCssPath: txtPath })), '');
  });

  it('keeps the previous css path when import or preset writes an invalid path', () => {
    const cssPath = path.join(dir, 'keep.css');
    const txtPath = path.join(dir, 'drop.txt');
    fs.writeFileSync(cssPath, '.keep{}');
    fs.writeFileSync(txtPath, 'nope');

    const imported = mockStore({ customCssPath: cssPath });
    const importResult = settingsExport.importSettings(imported, {
      version: 1,
      settings: { customCssPath: txtPath, 'ui.themePreference': 'dark' },
    });
    assert.equal(importResult.success, true);
    assert.equal(retainPreviousCssIfInvalid(imported, cssPath), true);
    assert.equal(imported.get('customCssPath'), cssPath);

    const presetStore = mockStore({ customCssPath: cssPath });
    const snapshot = suitePresets.captureCurrentSnapshot(presetStore);
    snapshot.customCssPath = txtPath;
    presetStore.set('suite.presets', {
      version: 3,
      activeId: null,
      slots: [{
        id: 'data-slot-1',
        empty: false,
        name: 'bad-css',
        savedAt: null,
        snapshot,
      }],
    });
    const applied = suitePresets.applyPreset(presetStore, 'data-slot-1');
    assert.equal(applied.success, true);
    assert.equal(presetStore.get('customCssPath'), txtPath);
    assert.equal(retainPreviousCssIfInvalid(presetStore, cssPath), true);
    assert.equal(presetStore.get('customCssPath'), cssPath);
  });
});

describe('file ipc contracts', () => {
  it('loads only the saved css path and drops the image file fallback', () => {
    const ipc = fs.readFileSync(path.join(__dirname, '../src/main/ipc-handlers.js'), 'utf8');
    const loadStart = ipc.indexOf("ipcMain.handle('load-css-file'");
    const loadBody = ipc.slice(loadStart, ipc.indexOf("ipcMain.handle('toggle-click-through'"));
    assert.match(loadBody, /store\.get\('customCssPath'/);
    assert.doesNotMatch(loadBody, /filePath \|\| saved/);
    const avatar = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/settings-avatar.js'), 'utf8');
    assert.doesNotMatch(avatar, /pathToFileUrl/);
    assert.doesNotMatch(avatar, /file:\/\//);
  });
});

describe('remote client ip', () => {
  it('ignores X-Forwarded-For and uses the socket address', () => {
    assert.equal(getClientIp({
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.2' },
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    }), '127.0.0.1');
  });
});
