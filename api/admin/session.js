'use strict';

const { getAdminSession } = require('../../lib/auth');
const { allowMethods, sendJson, handleUnexpectedError } = require('../../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const session = getAdminSession(req);
    if (!session) {
      return sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: false,
          username: null,
        },
        'no-store'
      );
    }

    return sendJson(
      res,
      200,
      {
        ok: true,
        authenticated: true,
        username: session.sub,
        expiresAt: new Date(session.exp * 1000).toISOString(),
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/admin/session');
  }
};
