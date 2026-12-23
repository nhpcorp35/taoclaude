/**
 * HTML form login + signed session cookie, with Basic Auth kept for scripts.
 * Mirrors the login flow used on vfat.lptracker.info.
 */
import crypto from 'crypto';
import express from 'express';

export const SESSION_COOKIE = 'tao_session';
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

const SESSION_KEY_PREFIX = Buffer.from('taoclaude-session-v1\0');

/** Mutable auth config so tests can override without restarting the process. */
export const authConfig = {
  password: process.env.PASSWORD || '',
  username: process.env.USERNAME || '',
  sessionSecret: process.env.SESSION_SECRET || '',
};

export function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Still compare to keep runtime roughly constant on length mismatch.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function sessionSigningKey() {
  const explicit = authConfig.sessionSecret;
  if (explicit) {
    return crypto.createHash('sha256').update(explicit, 'utf8').digest();
  }
  return crypto
    .createHash('sha256')
    .update(SESSION_KEY_PREFIX)
    .update(authConfig.password, 'utf8')
    .digest();
}

export function passwordOk(password) {
  if (!authConfig.password) return true;
  return timingSafeEqualString(password, authConfig.password);
}

export function usernameOk(username) {
  if (!authConfig.username) return true;
  return timingSafeEqualString(username, authConfig.username);
}

export function signSession(expiry) {
  const payload = String(Math.trunc(expiry));
  const sig = crypto
    .createHmac('sha256', sessionSigningKey())
    .update(payload, 'utf8')
    .digest('hex');
  return `${payload}.${sig}`;
}

export function sessionValid(token) {
  if (!token || !token.includes('.')) return false;
  const lastDot = token.lastIndexOf('.');
  const payload = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  const expected = crypto
    .createHmac('sha256', sessionSigningKey())
    .update(payload, 'utf8')
    .digest('hex');
  if (!timingSafeEqualString(sig, expected)) return false;
  const expiry = Number.parseInt(payload, 10);
  if (!Number.isFinite(expiry)) return false;
  return expiry >= Math.floor(Date.now() / 1000);
}

export function safeNextPath(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  const candidate = raw.trim();
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return '/';
  if (candidate.includes('://') || candidate.includes('\\') || candidate.includes('\n') || candidate.includes('\r')) {
    return '/';
  }
  return candidate;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function checkBasicAuth(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) return false;
  try {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon === -1) return false;
    const pw = decoded.slice(colon + 1);
    return passwordOk(pw);
  } catch {
    return false;
  }
}

export function requestIsAuthenticated(req) {
  if (checkBasicAuth(req)) return true;
  const cookies = parseCookies(req.headers.cookie);
  return sessionValid(cookies[SESSION_COOKIE] || '');
}

export function wantsHtmlChallenge(req) {
  if (req.path.startsWith('/api/')) return false;
  const accept = String(req.headers.accept || '').toLowerCase();
  if (accept.includes('text/html')) return true;
  if (accept.includes('application/json')) return false;
  return true;
}

export function cookieSecure(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderLoginPage(nextPath = '/', error = null) {
  const errorHtml = error
    ? `<div class="error" role="alert">${escapeHtmlAttr(error)}</div>`
    : '';
  const safeNext = escapeHtmlAttr(nextPath);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Sign in · TAO Tracker</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Crect%20width='32'%20height='32'%20rx='6'%20fill='%230a0d12'/%3E%3Ctext%20y='24'%20x='4'%20font-size='22'%20fill='%23c026d3'%3E%E2%97%86%3C/text%3E%3C/svg%3E">
<style>
  :root {
    --bg: #0a0d12; --surface: #0f1318; --border: #1d2330; --border2: #2a3142;
    --text: #e8ecf1; --muted: #7a8899; --teal: #14f1b2;
    --red: #f4545c; --red-dim: rgba(244,84,92,0.12); --blue: #4a9eff;
    --mono: 'IBM Plex Mono', 'SF Mono', Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: radial-gradient(ellipse 80% 60% at 50% -10%, #142018 0%, var(--bg) 55%);
    color: var(--text); font-family: var(--mono); padding: 24px;
  }
  .login {
    width: 100%; max-width: 420px; background: var(--surface);
    border: 1px solid var(--border); border-radius: 12px; padding: 36px 32px 32px;
  }
  .brand { font-size: 22px; font-weight: 600; margin-bottom: 6px; }
  .brand span { color: var(--teal); }
  .sub { color: var(--muted); font-size: 14px; margin-bottom: 28px; line-height: 1.45; }
  label { display: block; font-size: 13px; color: var(--muted); text-transform: uppercase;
    letter-spacing: 0.06em; margin-bottom: 8px; }
  input {
    width: 100%; background: var(--bg); border: 1px solid var(--border2); color: var(--text);
    font-family: var(--mono); font-size: 18px; padding: 14px 16px; border-radius: 8px;
    margin-bottom: 20px;
  }
  input:focus { outline: none; border-color: var(--blue); }
  button {
    width: 100%; background: var(--blue); color: #fff; border: none; font-family: var(--mono);
    font-size: 16px; font-weight: 600; padding: 14px 16px; border-radius: 8px; cursor: pointer;
  }
  button:hover { filter: brightness(1.08); }
  .error {
    background: var(--red-dim); border: 1px solid rgba(244,84,92,0.35); color: var(--red);
    border-radius: 8px; padding: 12px 14px; font-size: 14px; margin-bottom: 20px;
  }
</style>
</head>
<body>
  <div class="login">
    <div class="brand"><span>◈</span> TAO Tracker</div>
    <div class="sub">Sign in to continue. Saved passwords autofill on this page.</div>
    ${errorHtml}
    <form method="POST" action="/login" autocomplete="on">
      <input type="hidden" name="next" value="${safeNext}">
      <label for="username">Username</label>
      <input id="username" name="username" type="text" autocomplete="username"
             autocapitalize="off" autocorrect="off" spellcheck="false" required autofocus>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button type="submit">Sign in</button>
    </form>
  </div>
</body>
</html>`;
}

function unauthorizedResponse(req, res) {
  if (wantsHtmlChallenge(req)) {
    const rawNext = req.originalUrl || req.url || req.path;
    const nextPath = safeNextPath(rawNext || req.path);
    return res.redirect(302, `/login?${new URLSearchParams({ next: nextPath })}`);
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

function setSessionCookie(req, res, token, expiry) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_MAX_AGE}`,
    `Expires=${new Date(expiry * 1000).toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (cookieSecure(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/**
 * Mount login routes and auth gate on an Express app.
 * Call before protected routes. Login routes are public.
 */
export function installAuth(app) {
  app.use(express.urlencoded({ extended: false }));

  app.get('/login', (req, res) => {
    const nextPath = safeNextPath(req.query.next);
    if (authConfig.password && requestIsAuthenticated(req)) {
      return res.redirect(302, nextPath);
    }
    res
      .status(200)
      .type('html')
      .send(renderLoginPage(nextPath));
  });

  app.post('/login', (req, res) => {
    const nextPath = safeNextPath(req.body?.next || req.query.next);
    if (!authConfig.password) {
      return res.redirect(302, nextPath);
    }
    const username = req.body?.username ?? '';
    const password = req.body?.password ?? '';
    if (!(usernameOk(username) && passwordOk(password))) {
      return res
        .status(200)
        .type('html')
        .send(renderLoginPage(nextPath, 'Invalid username or password.'));
    }
    const expiry = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
    setSessionCookie(req, res, signSession(expiry), expiry);
    return res.redirect(302, nextPath);
  });

  app.use((req, res, next) => {
    if (!authConfig.password) return next();
    if (req.path === '/login') return next();
    if (requestIsAuthenticated(req)) return next();
    return unauthorizedResponse(req, res);
  });
}
