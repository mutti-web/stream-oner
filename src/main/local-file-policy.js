'use strict';

const fs = require('fs');
const path = require('path');
const badgeIcons = require('./badge-icons');

const CSS_MAX_BYTES = 1024 * 1024;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const APPROVAL_MAX = 8;
const APPROVAL_TTL_MS = 10 * 60 * 1000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function pathsEqual(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function realRegularFile(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  if (!fs.existsSync(resolved)) return null;
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (_) {
    return null;
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch (_) {
    return null;
  }
  if (!stat.isFile()) return null;
  return { resolved: real, stat };
}

function validateCustomCssPath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return { ok: true, empty: true, path: '' };
  const found = realRegularFile(raw);
  if (!found) return { ok: false, error: 'CSS ファイルが見つかりません' };
  if (path.extname(found.resolved).toLowerCase() !== '.css') {
    return { ok: false, error: 'CSS ファイルだけ指定できます' };
  }
  if (found.stat.size > CSS_MAX_BYTES) {
    return { ok: false, error: 'CSS ファイルが大きすぎます' };
  }
  return { ok: true, empty: false, path: found.resolved, size: found.stat.size };
}

function readValidatedCss(filePath) {
  const checked = validateCustomCssPath(filePath);
  if (!checked.ok || checked.empty) return '';
  try {
    return fs.readFileSync(checked.path, 'utf8');
  } catch (_) {
    return '';
  }
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const gif = buf.slice(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return '';
}

function mimeMatchesExt(mime, ext) {
  if (mime === 'image/jpeg') return ext === '.jpg' || ext === '.jpeg';
  if (mime === 'image/png') return ext === '.png';
  if (mime === 'image/gif') return ext === '.gif';
  if (mime === 'image/webp') return ext === '.webp';
  return false;
}

function validateImagePath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return { ok: false };
  const found = realRegularFile(raw);
  if (!found) return { ok: false };
  const ext = path.extname(found.resolved).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return { ok: false };
  if (found.stat.size > IMAGE_MAX_BYTES) return { ok: false };
  let buf;
  try {
    buf = fs.readFileSync(found.resolved);
  } catch (_) {
    return { ok: false };
  }
  const mime = detectImageMime(buf);
  if (!mimeMatchesExt(mime, ext)) return { ok: false };
  return { ok: true, path: found.resolved, mime, buf };
}

function createPathApprovals({ max = APPROVAL_MAX, ttlMs = APPROVAL_TTL_MS } = {}) {
  /** @type {Map<string, number>} */
  const items = new Map();

  function keyOf(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    return (process.platform === 'win32' || process.platform === 'darwin')
      ? resolved.toLowerCase()
      : resolved;
  }

  function prune(now = Date.now()) {
    for (const [key, expiresAt] of items) {
      if (expiresAt <= now) items.delete(key);
    }
    while (items.size > max) {
      const oldest = items.keys().next().value;
      items.delete(oldest);
    }
  }

  return {
    add(filePath) {
      const raw = String(filePath || '').trim();
      if (!raw) return;
      prune();
      items.set(keyOf(raw), Date.now() + ttlMs);
      prune();
    },
    has(filePath) {
      prune();
      return items.has(keyOf(filePath));
    },
    delete(filePath) {
      items.delete(keyOf(filePath));
    },
    clear() {
      items.clear();
    },
  };
}

function pushPath(list, value) {
  const raw = String(value || '').trim();
  if (raw) list.push(raw);
}

function collectStoreImagePaths(store) {
  const paths = [];
  if (!store?.get) return paths;
  for (const slotKey of ['avatar.p1Slot', 'avatar.p2Slot']) {
    const slot = store.get(slotKey, null);
    if (slot && typeof slot === 'object') {
      if (slot.paths && typeof slot.paths === 'object') {
        Object.values(slot.paths).forEach((p) => pushPath(paths, p));
      }
      if (Array.isArray(slot.customLayers)) {
        slot.customLayers.forEach((layer) => pushPath(paths, layer?.path));
      }
    }
  }
  for (const reactionKey of ['avatar.p1Reactions', 'avatar.p2Reactions']) {
    const list = store.get(reactionKey, []);
    if (Array.isArray(list)) list.forEach((item) => pushPath(paths, item?.path));
  }
  Object.values(badgeIcons.PATH_KEYS).forEach((key) => pushPath(paths, store.get(key, '')));
  [
    'avatar.p1ImageClosed', 'avatar.p1ImageOpen',
    'avatar.p2ImageClosed', 'avatar.p2ImageOpen',
    'avatar.p1ImageSmile', 'avatar.p2ImageSmile',
    'avatar.p1MouthSmile', 'avatar.p2MouthSmile',
    'avatar.p1EyesSmile', 'avatar.p2EyesSmile',
    'avatar.p1EyesNormal', 'avatar.p2EyesNormal',
  ].forEach((key) => pushPath(paths, store.get(key, '')));
  return paths;
}

function isApprovedImagePath(filePath, { approvals, store } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return false;
  if (approvals?.has(raw)) return true;
  return collectStoreImagePaths(store).some((saved) => pathsEqual(saved, raw));
}

function isTrustedSender(event, win) {
  return !!(win && !win.isDestroyed() && event?.sender === win.webContents);
}

module.exports = {
  CSS_MAX_BYTES,
  IMAGE_MAX_BYTES,
  pathsEqual,
  validateCustomCssPath,
  readValidatedCss,
  validateImagePath,
  createPathApprovals,
  collectStoreImagePaths,
  isApprovedImagePath,
  isTrustedSender,
};
