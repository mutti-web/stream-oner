'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'streamoner_rehearsal_edit';

function createToken() {
  return crypto.randomBytes(32).toString('hex');
}

function allowedHosts(boundPort) {
  const port = String(boundPort);
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

function allowedOrigins(boundPort) {
  const port = String(boundPort);
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    out[key] = part.slice(idx + 1).trim();
  }
  return out;
}

function tokensEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isJsonContentType(value) {
  return String(value || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * リハーサル編集 POST の認可。失敗時は保存や設定窓操作の前に止める。
 * @param {import('http').IncomingMessage} req
 * @param {{ boundPort: number, token: string }} opts
 */
function authorizeRehearsalEdit(req, { boundPort, token }) {
  const host = String(req.headers?.host || '').trim().toLowerCase();
  if (!allowedHosts(boundPort).has(host)) {
    return { ok: false, status: 403, error: 'forbidden' };
  }
  const origin = String(req.headers?.origin || '').trim();
  if (!allowedOrigins(boundPort).has(origin)) {
    return { ok: false, status: 403, error: 'forbidden' };
  }
  const cookies = parseCookies(req.headers?.cookie);
  if (!token || !tokensEqual(cookies[COOKIE_NAME] || '', token)) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  if (!isJsonContentType(req.headers?.['content-type'])) {
    return { ok: false, status: 415, error: 'unsupported media type' };
  }
  return { ok: true };
}

function cookieHeader(token) {
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

module.exports = {
  COOKIE_NAME,
  createToken,
  authorizeRehearsalEdit,
  cookieHeader,
  tokensEqual,
};
