'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  COOKIE_NAME,
  createToken,
  authorizeRehearsalEdit,
  cookieHeader,
} = require('../src/main/rehearsal-edit-auth');
const { isPortAvailable } = require('../src/main/port-utils');

function req(headers) {
  return { headers };
}

describe('rehearsal edit auth', () => {
  const token = createToken();
  const boundPort = 34100;

  it('accepts loopback host, origin, cookie, and JSON content type', () => {
    const result = authorizeRehearsalEdit(req({
      host: '127.0.0.1:34100',
      origin: 'http://127.0.0.1:34100',
      cookie: `${COOKIE_NAME}=${token}`,
      'content-type': 'application/json; charset=utf-8',
    }), { boundPort, token });
    assert.equal(result.ok, true);
  });

  it('rejects a foreign host or origin with 403', () => {
    const foreignHost = authorizeRehearsalEdit(req({
      host: 'evil.example:34100',
      origin: 'http://127.0.0.1:34100',
      cookie: `${COOKIE_NAME}=${token}`,
      'content-type': 'application/json',
    }), { boundPort, token });
    assert.equal(foreignHost.status, 403);

    const foreignOrigin = authorizeRehearsalEdit(req({
      host: '127.0.0.1:34100',
      origin: 'https://example.com',
      cookie: `${COOKIE_NAME}=${token}`,
      'content-type': 'application/json',
    }), { boundPort, token });
    assert.equal(foreignOrigin.status, 403);

    const missingOrigin = authorizeRehearsalEdit(req({
      host: 'localhost:34100',
      cookie: `${COOKIE_NAME}=${token}`,
      'content-type': 'application/json',
    }), { boundPort, token });
    assert.equal(missingOrigin.status, 403);
  });

  it('rejects a missing or wrong cookie with 401', () => {
    const missing = authorizeRehearsalEdit(req({
      host: '127.0.0.1:34100',
      origin: 'http://localhost:34100',
      'content-type': 'application/json',
    }), { boundPort, token });
    assert.equal(missing.status, 401);

    const wrong = authorizeRehearsalEdit(req({
      host: '127.0.0.1:34100',
      origin: 'http://127.0.0.1:34100',
      cookie: `${COOKIE_NAME}=${createToken()}`,
      'content-type': 'application/json',
    }), { boundPort, token });
    assert.equal(wrong.status, 401);
  });

  it('rejects a non-JSON content type with 415', () => {
    const result = authorizeRehearsalEdit(req({
      host: '127.0.0.1:34100',
      origin: 'http://127.0.0.1:34100',
      cookie: `${COOKIE_NAME}=${token}`,
      'content-type': 'text/plain',
    }), { boundPort, token });
    assert.equal(result.status, 415);
  });

  it('builds an HttpOnly SameSite cookie header without exposing it as a query', () => {
    const header = cookieHeader(token);
    assert.match(header, new RegExp(`^${COOKIE_NAME}=`));
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /Path=\//);
  });
});

describe('rehearsal edit auth HTTP gate', () => {
  it('rejects unauthorized POST and accepts an authorized POST', async () => {
    let port = 0;
    for (let candidate = 39600; candidate < 39700; candidate += 1) {
      if (await isPortAvailable(candidate)) {
        port = candidate;
        break;
      }
    }
    assert.ok(port);

    const token = createToken();
    let writes = 0;
    const server = http.createServer((request, response) => {
      if (request.url === '/rehearsal/layout' && request.method === 'POST') {
        const auth = authorizeRehearsalEdit(request, { boundPort: port, token });
        if (!auth.ok) {
          request.resume();
          response.writeHead(auth.status);
          response.end(auth.error);
          return;
        }
        request.resume();
        writes += 1;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ success: true }));
        return;
      }
      response.writeHead(404);
      response.end('Not found');
    });

    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/rehearsal/layout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ panel: 'discord', layout: {} }),
      });
      assert.equal(denied.status, 403);
      assert.equal(writes, 0);

      const allowed = await fetch(`http://127.0.0.1:${port}/rehearsal/layout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${port}`,
          Cookie: `${COOKIE_NAME}=${token}`,
        },
        body: JSON.stringify({ panel: 'discord', layout: {} }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(writes, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
