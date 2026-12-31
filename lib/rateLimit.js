'use strict';

/**
 * Lightweight sliding-window in-memory rate limiter for Vercel Serverless Functions.
 * Protects sensitive endpoints (login, comments, likes, upload SAS generation)
 * within warm serverless instances.
 */

const globalBuckets = globalThis.__memesOfRkdRateLimit || new Map();
globalThis.__memesOfRkdRateLimit = globalBuckets;

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(req, { bucket, limit, windowMs }) {
  const ip = getClientIp(req);
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const windowStart = now - windowMs;

  let timestamps = globalBuckets.get(key) || [];
  timestamps = timestamps.filter((ts) => ts > windowStart);

  if (timestamps.length >= limit) {
    const oldest = timestamps[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    globalBuckets.set(key, timestamps);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  timestamps.push(now);
  globalBuckets.set(key, timestamps);

  // Opportunistic cleanup to keep memory bounded
  if (globalBuckets.size > 2000) {
    for (const [entryKey, list] of globalBuckets.entries()) {
      const fresh = list.filter((ts) => ts > now - 3600000);
      if (fresh.length === 0) {
        globalBuckets.delete(entryKey);
      } else {
        globalBuckets.set(entryKey, fresh);
      }
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - timestamps.length),
    retryAfterSeconds: 0,
  };
}

function resetRateLimits() {
  globalBuckets.clear();
}

module.exports = {
  getClientIp,
  checkRateLimit,
  resetRateLimits,
};
