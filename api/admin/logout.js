'use strict';

const { clearSessionCookie } = require('../../lib/auth');
const { allowMethods, verifyOrigin, sendJson, handleUnexpectedError } = require('../../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['POST'])) return;
  if (!verifyOrigin(req, res)) return;

  try {
    clearSessionCookie(res);
    return sendJson(
      res,
      200,
      {
        ok: true,
        authenticated: false,
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'POST /api/admin/logout');
  }
};
