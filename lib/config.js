'use strict';

/**
 * Centralized environment variable loader and validator.
 * Never hardcodes credentials, storage account names, or production URLs.
 */

function parseBoolean(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return defaultValue;
}

function parseInteger(value, defaultValue, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(Math.max(parsed, min), max);
}

function getConfig() {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production' || process.env.VERCEL_ENV === 'production';

  return {
    nodeEnv,
    isProduction,
    appName: process.env.NEXT_PUBLIC_APP_NAME || 'MEMEsofRKD',
    appBaseUrl: (process.env.APP_BASE_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/+$/, ''),
    mongodb: {
      uri: process.env.MONGODB_URI || '',
      database: process.env.MONGODB_DATABASE || 'audio_player',
    },
    azure: {
      accountName: process.env.AZURE_STORAGE_ACCOUNT_NAME || '',
      connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
      containers: {
        audio: process.env.AZURE_AUDIO_CONTAINER || 'audio',
        covers: process.env.AZURE_COVERS_CONTAINER || 'covers',
        subtitles: process.env.AZURE_SUBTITLES_CONTAINER || 'subtitles',
        pictures: process.env.AZURE_PICTURES_CONTAINER || 'pictures',
      },
    },
    media: {
      sasExpirySeconds: parseInteger(process.env.MEDIA_SAS_EXPIRY_SECONDS, 900, 60, 3600),
      uploadSasExpirySeconds: parseInteger(process.env.UPLOAD_SAS_EXPIRY_SECONDS, 300, 60, 900),
      maxUploadSizeMb: parseInteger(process.env.MAX_UPLOAD_SIZE_MB, 100, 1, 500),
      // 3.8 MB opening window cached at Vercel Edge (~5-8 min of typical M4A/MP3 audio),
      // staying safely under Vercel's 4.5 MB serverless response limit.
      fastStartCacheBytes: parseInteger(process.env.AUDIO_FAST_CACHE_BYTES, 3800000, 524288, 4000000),
      fastStartEdgeTtlSeconds: parseInteger(process.env.AUDIO_FAST_EDGE_TTL_SECONDS, 600, 60, 3600),
    },
    auth: {
      secret: process.env.AUTH_SECRET || '',
      adminUsername: process.env.ADMIN_USERNAME || '',
      adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
      sessionTtlSeconds: parseInteger(process.env.ADMIN_SESSION_TTL_SECONDS, 8 * 60 * 60, 900, 7 * 24 * 60 * 60),
    },
    features: {
      enableComments: parseBoolean(process.env.ENABLE_COMMENTS, true),
      enableLikes: parseBoolean(process.env.ENABLE_LIKES, true),
    },
  };
}

function assertRequiredVars(names) {
  const missing = names.filter((name) => !process.env[name] || String(process.env[name]).trim() === '');
  if (missing.length > 0) {
    const err = new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
    err.code = 'CONFIG_MISSING';
    err.missingVars = missing;
    throw err;
  }
}

function validateMongoConfig() {
  assertRequiredVars(['MONGODB_URI']);
  return getConfig().mongodb;
}

function validateAzureConfig() {
  assertRequiredVars([
    'AZURE_STORAGE_ACCOUNT_NAME',
    'AZURE_STORAGE_CONNECTION_STRING',
    'AZURE_AUDIO_CONTAINER',
    'AZURE_COVERS_CONTAINER',
    'AZURE_SUBTITLES_CONTAINER',
  ]);
  return getConfig().azure;
}

function validateAuthConfig() {
  assertRequiredVars(['AUTH_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD_HASH']);
  const cfg = getConfig().auth;
  if (cfg.secret.length < 32) {
    const err = new Error('AUTH_SECRET must be at least 32 characters long.');
    err.code = 'CONFIG_INVALID';
    throw err;
  }
  return cfg;
}

module.exports = {
  getConfig,
  assertRequiredVars,
  validateMongoConfig,
  validateAzureConfig,
  validateAuthConfig,
};
