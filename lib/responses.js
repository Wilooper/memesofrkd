'use strict';

const { getConfig } = require('./config');

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function sendJson(res, statusCode, payload, cacheControl = 'no-store') {
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (cacheControl) {
    res.setHeader('Cache-Control', cacheControl);
  }
  res.status(statusCode).json(payload);
}

function sendError(res, statusCode, code, message, details) {
  const body = {
    ok: false,
    error: {
      code,
      message,
    },
  };
  if (details !== undefined) {
    body.error.details = details;
  }
  sendJson(res, statusCode, body, 'no-store');
}

function allowMethods(req, res, allowed) {
  const method = (req.method || '').toUpperCase();
  if (!allowed.includes(method)) {
    res.setHeader('Allow', allowed.join(', '));
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} is not allowed.`);
    return false;
  }
  return true;
}

/**
 * Verifies Origin / Referer on state-changing requests to mitigate CSRF.
 */
function verifyOrigin(req, res) {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const originHeader = req.headers.origin || '';
  const refererHeader = req.headers.referer || '';
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || '';
  const config = getConfig();

  const allowedOrigins = new Set();
  if (config.appBaseUrl) {
    try {
      allowedOrigins.add(new URL(config.appBaseUrl).origin);
    } catch (_) {
      // Ignore malformed APP_BASE_URL
    }
  }
  if (hostHeader) {
    allowedOrigins.add(`https://${hostHeader}`);
    allowedOrigins.add(`http://${hostHeader}`);
  }
  if (process.env.VERCEL_URL) {
    allowedOrigins.add(`https://${process.env.VERCEL_URL}`);
  }

  // If browser sent Origin header, it must match an allowed origin
  if (originHeader) {
    if (allowedOrigins.has(originHeader)) {
      return true;
    }
    sendError(res, 403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
    return false;
  }

  // Fall back to Referer check if Origin is absent
  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      if (allowedOrigins.has(refOrigin)) {
        return true;
      }
    } catch (_) {
      // Invalid referer URL
    }
    sendError(res, 403, 'INVALID_ORIGIN', 'Request referer is not permitted.');
    return false;
  }

  // In production, require Origin or Referer on browser-mutating requests
  if (config.isProduction) {
    sendError(res, 403, 'MISSING_ORIGIN', 'Missing request origin header.');
    return false;
  }

  return true;
}

/**
 * Safely parses JSON body if Vercel has not already parsed it.
 */
async function readJsonBody(req, maxBytes = 64 * 1024) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      const err = new Error('Request body is too large.');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    try {
      return JSON.parse(req.body);
    } catch (_) {
      const err = new Error('Invalid JSON payload.');
      err.code = 'INVALID_JSON';
      throw err;
    }
  }

  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Request body is too large.');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        const err = new Error('Invalid JSON payload.');
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function handleUnexpectedError(res, err, contextLabel = 'API') {
  if (err && err.code === 'CONFIG_MISSING') {
    console.error(`[${contextLabel}] Configuration error:`, err.message);
    return sendError(res, 503, 'SERVICE_NOT_CONFIGURED', 'Service configuration is incomplete.');
  }
  if (err && err.code === 'PAYLOAD_TOO_LARGE') {
    return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds allowed size.');
  }
  if (err && err.code === 'INVALID_JSON') {
    return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  console.error(`[${contextLabel}] Unexpected error:`, err && err.message ? err.message : err);
  return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected server error occurred.');
}

module.exports = {
  setSecurityHeaders,
  sendJson,
  sendError,
  allowMethods,
  verifyOrigin,
  readJsonBody,
  handleUnexpectedError,
};
