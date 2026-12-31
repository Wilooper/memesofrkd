'use strict';

const { getConfig } = require('../../lib/config');
const { requireAdmin } = require('../../lib/auth');
const { generateUploadSasUrl } = require('../../lib/azure');
const { sanitizeUploadFileName, getContentTypeForBlob } = require('../../lib/validation');
const { checkRateLimit } = require('../../lib/rateLimit');
const {
  allowMethods,
  verifyOrigin,
  readJsonBody,
  sendJson,
  sendError,
  handleUnexpectedError,
} = require('../../lib/responses');

const MEDIA_TYPE_TO_CONTAINER = {
  audio: 'audio',
  cover: 'covers',
  picture: 'pictures',
  subtitle: 'subtitles',
};

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['POST'])) return;
  if (!verifyOrigin(req, res)) return;

  const session = requireAdmin(req, res);
  if (!session) return;

  try {
    const rl = checkRateLimit(req, {
      bucket: 'admin-upload',
      limit: 30,
      windowMs: 10 * 60 * 1000,
    });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMITED', 'Upload token limit exceeded. Please wait briefly.');
    }

    const body = await readJsonBody(req, 16 * 1024);
    const mediaType = typeof body.mediaType === 'string' ? body.mediaType.trim().toLowerCase() : '';
    const rawFileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const fileSize = Number(body.fileSize || 0);

    const containerKey = MEDIA_TYPE_TO_CONTAINER[mediaType];
    if (!containerKey) {
      return sendError(
        res,
        400,
        'INVALID_MEDIA_TYPE',
        'mediaType must be one of "audio", "cover", "picture", or "subtitle".'
      );
    }

    const blobName = sanitizeUploadFileName(rawFileName, mediaType);
    if (!blobName) {
      return sendError(
        res,
        400,
        'INVALID_FILENAME',
        'Filename is invalid or does not match an allowed extension for this media type.'
      );
    }

    const config = getConfig();
    const maxBytes = config.media.maxUploadSizeMb * 1024 * 1024;
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return sendError(res, 400, 'INVALID_FILE_SIZE', 'A valid positive fileSize in bytes is required.');
    }
    if (fileSize > maxBytes) {
      return sendError(
        res,
        413,
        'FILE_TOO_LARGE',
        `File exceeds maximum allowed size of ${config.media.maxUploadSizeMb} MB.`
      );
    }

    const contentType = getContentTypeForBlob(blobName, mediaType);
    const upload = generateUploadSasUrl(containerKey, blobName, { contentType });

    return sendJson(
      res,
      200,
      {
        ok: true,
        mediaType,
        blobName: upload.blobName,
        container: upload.container,
        uploadUrl: upload.uploadUrl,
        expiresAt: upload.expiresAt,
        requiredHeaders: {
          'x-ms-blob-type': 'BlockBlob',
          'Content-Type': contentType,
        },
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'POST /api/admin/upload');
  }
};
