'use strict';

const {
  verifyAdminCredentials,
  createSessionToken,
  setSessionCookie,
} = require('../../lib/auth');
const { checkRateLimit } = require('../../lib/rateLimit');
const {
  allowMethods,
  verifyOrigin,
  readJsonBody,
  sendJson,
  sendError,
  handleUnexpectedError,
} = require('../../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['POST'])) return;
  if (!verifyOrigin(req, res)) return;

  try {
    const rl = checkRateLimit(req, {
      bucket: 'admin-login',
      limit: 5,
      windowMs: 15 * 60 * 1000,
    });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      return sendError(
        res,
        429,
        'RATE_LIMITED',
        'Too many sign-in attempts. Please try again later.'
      );
    }

    const body = await readJsonBody(req, 8 * 1024);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !password || username.length > 100 || password.length > 200) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Username and password are required.');
    }

    const valid = await verifyAdminCredentials(username, password);
    if (!valid) {
      return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid username or password.');
    }

    const token = createSessionToken(username);
    setSessionCookie(res, token);

    return sendJson(
      res,
      200,
      {
        ok: true,
        authenticated: true,
        username,
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'POST /api/admin/login');
  }
};
