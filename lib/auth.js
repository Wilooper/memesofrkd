'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getConfig, validateAuthConfig } = require('./config');
const { sendError } = require('./responses');

const SESSION_COOKIE_NAME = 'memesof_rkd_admin';

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function signPayload(encodedPayload, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createSessionToken(username) {
  const authCfg = validateAuthConfig();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    sub: username,
    role: 'admin',
    iat: nowSec,
    exp: nowSec + authCfg.sessionTtlSeconds,
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = signPayload(encodedPayload, authCfg.secret);
  return `${encodedPayload}.${signature}`;
}

function verifySessionToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) {
    return null;
  }

  let authCfg;
  try {
    authCfg = validateAuthConfig();
  } catch (_) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  const expectedSig = signPayload(encodedPayload, authCfg.secret);

  if (!timingSafeStringEqual(providedSig, expectedSig)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload || payload.role !== 'admin' || !payload.sub || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp <= nowSec) {
      return null;
    }
    if (!timingSafeStringEqual(payload.sub, authCfg.adminUsername)) {
      return null;
    }
    return payload;
  } catch (_) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const name = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      cookies[name] = decodeURIComponent(val);
    }
  }
  return cookies;
}

function getAdminSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  return verifySessionToken(token);
}

function buildSessionCookieHeader(token, maxAgeSeconds) {
  const { isProduction } = getConfig();
  const attributes = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isProduction) {
    attributes.push('Secure');
  }
  return attributes.join('; ');
}

function setSessionCookie(res, token) {
  const authCfg = validateAuthConfig();
  res.setHeader('Set-Cookie', buildSessionCookieHeader(token, authCfg.sessionTtlSeconds));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', buildSessionCookieHeader('', 0));
}

async function verifyAdminCredentials(username, password) {
  const authCfg = validateAuthConfig();
  if (typeof username !== 'string' || typeof password !== 'string') {
    return false;
  }

  const trimmedUser = username.trim();
  const userMatches = timingSafeStringEqual(trimmedUser, authCfg.adminUsername);

  // Always run bcrypt.compare even when username does not match to prevent timing leaks
  const hashMatches = await bcrypt.compare(password, authCfg.adminPasswordHash);
  return userMatches && hashMatches;
}

function requireAdmin(req, res) {
  const session = getAdminSession(req);
  if (!session) {
    sendError(res, 401, 'UNAUTHORIZED', 'Administrator authentication is required.');
    return null;
  }
  return session;
}

module.exports = {
  SESSION_COOKIE_NAME,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  getAdminSession,
  setSessionCookie,
  clearSessionCookie,
  verifyAdminCredentials,
  requireAdmin,
};
