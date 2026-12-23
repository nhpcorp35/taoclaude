/**
 * Auth tests: HTML form login + session cookie, and Basic Auth compatibility.
 * Uses a minimal Express app with installAuth (no chain RPC deps).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it, before, after, beforeEach } from 'node:test';
import crypto from 'node:crypto';
import express from 'express';
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  authConfig,
  installAuth,
  sessionSigningKey,
  signSession,
} from './auth.js';

const TEST_PASSWORD = 'test-password-secret';

function basic(user, password) {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

function createTestApp() {
  const app = express();
  installAuth(app);
  app.get('/', (req, res) => {
    res.type('html').send('<!DOCTYPE html><title>TAO Tracker</title><h1>TAO Tracker</h1>');
  });
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  return app;
}

function getSetCookies(res) {
  // Node fetch / undici may expose getSetCookie(); fall back to headers.get.
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookieHeaderFromSetCookies(setCookies) {
  return setCookies
    .map((c) => c.split(';', 1)[0])
    .filter(Boolean)
    .join('; ');
}

describe('auth', () => {
  let server;
  let baseUrl;
  let jar; // simple cookie jar string

  before(async () => {
    authConfig.password = TEST_PASSWORD;
    authConfig.username = '';
    authConfig.sessionSecret = '';
    const app = createTestApp();
    server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(() => {
    authConfig.password = TEST_PASSWORD;
    authConfig.username = '';
    authConfig.sessionSecret = '';
    jar = '';
  });

  async function request(path, { method = 'GET', headers = {}, body, follow = false } = {}) {
    const h = { ...headers };
    if (jar) h.cookie = jar;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: h,
      body,
      redirect: follow ? 'follow' : 'manual',
    });
    const setCookies = getSetCookies(res);
    if (setCookies.length) {
      jar = cookieHeaderFromSetCookies(setCookies);
    }
    return res;
  }

  it('login page has autofill fields', async () => {
    const res = await request('/login');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /name="username"/);
    assert.match(html, /autocomplete="username"/);
    assert.match(html, /name="password"/);
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /type="password"/);
    assert.match(html, /method="POST"/i);
    assert.match(html, /action="\/login"/);
    assert.equal(res.headers.get('www-authenticate'), null);
  });

  it('html request redirects to login without WWW-Authenticate', async () => {
    const res = await request('/', { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 302);
    const location = res.headers.get('location');
    assert.ok(location.startsWith('/login?'));
    assert.ok(location.includes('next='));
    assert.equal(res.headers.get('www-authenticate'), null);
  });

  it('api request returns JSON 401 without WWW-Authenticate', async () => {
    const res = await request('/api/health', { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
    assert.equal(res.headers.get('www-authenticate'), null);
  });

  it('basic auth still works on api (any username)', async () => {
    const res = await request('/api/health', {
      headers: { Authorization: basic('anyuser', TEST_PASSWORD) },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });

  it('basic auth with blank username works', async () => {
    const res = await request('/api/health', {
      headers: { Authorization: basic('', TEST_PASSWORD) },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });

  it('basic auth wrong password rejected without WWW-Authenticate', async () => {
    const res = await request('/api/health', {
      headers: { Authorization: basic('anyuser', 'wrong') },
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), null);
  });

  it('form login sets session cookie and redirects', async () => {
    const body = new URLSearchParams({
      username: 'alice',
      password: TEST_PASSWORD,
      next: '/',
    });
    const res = await request('/login', {
      method: 'POST',
      headers: {
        Accept: 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    const cookies = getSetCookies(res);
    assert.ok(cookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`)));
    const joined = cookies.join('; ');
    assert.match(joined, /HttpOnly/i);
    assert.match(joined, /SameSite=Lax/i);

    const res2 = await request('/', { headers: { Accept: 'text/html' } });
    assert.equal(res2.status, 200);
    assert.match(await res2.text(), /TAO Tracker/);
  });

  it('form login wrong password shows error', async () => {
    const body = new URLSearchParams({
      username: 'alice',
      password: 'nope',
      next: '/',
    });
    const res = await request('/login', {
      method: 'POST',
      headers: {
        Accept: 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Invalid username or password/);
    const cookies = getSetCookies(res);
    assert.ok(!cookies.some((c) => c.includes(SESSION_COOKIE)));
  });

  it('open redirect rejected', async () => {
    for (const evil of ['https://evil.example/phish', '//evil.example/phish']) {
      const body = new URLSearchParams({
        username: 'alice',
        password: TEST_PASSWORD,
        next: evil,
      });
      const res = await request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/');
    }
  });

  it('session cookie max-age about 30 days and signature valid', async () => {
    const before = Math.floor(Date.now() / 1000);
    const body = new URLSearchParams({
      username: 'alice',
      password: TEST_PASSWORD,
      next: '/',
    });
    const res = await request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const cookie = getSetCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    assert.ok(cookie);
    const pair = cookie.split(';', 1)[0];
    const eq = pair.indexOf('=');
    const value = decodeURIComponent(pair.slice(eq + 1));
    const lastDot = value.lastIndexOf('.');
    const expiryStr = value.slice(0, lastDot);
    const sig = value.slice(lastDot + 1);
    const expiry = Number.parseInt(expiryStr, 10);
    assert.ok(expiry - before >= SESSION_MAX_AGE - 5);
    assert.ok(expiry - before <= SESSION_MAX_AGE + 5);
    const expected = crypto
      .createHmac('sha256', sessionSigningKey())
      .update(expiryStr, 'utf8')
      .digest('hex');
    assert.equal(sig, expected);
    assert.match(cookie, /Max-Age=2592000/);
  });

  it('secure cookie when X-Forwarded-Proto is https', async () => {
    const body = new URLSearchParams({
      username: 'alice',
      password: TEST_PASSWORD,
      next: '/',
    });
    const res = await request('/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'https',
      },
      body,
    });
    const cookie = getSetCookies(res).find((c) => c.includes(SESSION_COOKIE));
    assert.match(cookie, /Secure/i);
  });

  it('optional USERNAME env enforced on form only', async () => {
    authConfig.username = 'expected-user';

    const wrong = await request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'wrong',
        password: TEST_PASSWORD,
        next: '/',
      }),
    });
    assert.equal(wrong.status, 200);
    assert.match(await wrong.text(), /Invalid username or password/);

    jar = '';
    const ok = await request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'expected-user',
        password: TEST_PASSWORD,
        next: '/',
      }),
    });
    assert.equal(ok.status, 302);

    // Basic Auth still ignores username
    const api = await request('/api/health', {
      headers: { Authorization: basic('totally-different', TEST_PASSWORD) },
    });
    assert.equal(api.status, 200);
  });

  it('auth disabled when no password', async () => {
    authConfig.password = '';
    const res = await request('/api/health');
    assert.equal(res.status, 200);
  });

  it('tampered cookie rejected', async () => {
    const body = new URLSearchParams({
      username: 'alice',
      password: TEST_PASSWORD,
      next: '/',
    });
    const login = await request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    assert.equal(login.status, 302);

    jar = `${SESSION_COOKIE}=9999999999.deadbeef`;
    const res = await request('/api/health');
    assert.equal(res.status, 401);
  });

  it('relative same-origin next path is preserved', async () => {
    const body = new URLSearchParams({
      username: 'alice',
      password: TEST_PASSWORD,
      next: '/alphachaser?x=1',
    });
    const res = await request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/alphachaser?x=1');
  });

  it('signSession helper produces verifiable tokens', () => {
    const expiry = Math.floor(Date.now() / 1000) + 60;
    const token = signSession(expiry);
    assert.match(token, /^\d+\.[0-9a-f]{64}$/);
  });
});
