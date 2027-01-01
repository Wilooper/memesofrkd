'use strict';

const { getConfig } = require('../../lib/config');
const { requireAdmin } = require('../../lib/auth');
const {
  ensureContainerExists,
  uploadBufferDirect,
  generateUploadSasUrl,
  getBlobProperties,
  setBlobMetadata,
  invalidateBlobCache,
} = require('../../lib/azure');
const {
  isValidRecordingId,
  isValidBlobName,
  sanitizeUploadFileName,
  deriveLinkedCoverBlobName,
  deriveSubtitleBlobName,
  getContentTypeForBlob,
} = require('../../lib/validation');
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

const MAX_SERVER_PROXY_BYTES = 4 * 1024 * 1024; // 4 MB safe cap for Vercel serverless body

function readRawBuffer(req, maxBytes = MAX_SERVER_PROXY_BYTES) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        const err = new Error('File exceeds 4 MB server-relay limit.');
        err.statusCode = 413;
        return reject(err);
      }
      return resolve(req.body);
    }

    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error('File exceeds 4 MB server-relay limit.');
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validatePostTypeAndMedia(postType, mediaType) {
  if (postType === 'audio' && mediaType === 'picture') {
    return 'Cannot upload a picture post inside an Audio Post. Switch to Picture Post instead.';
  }
  if (postType === 'picture' && mediaType !== 'picture') {
    return 'Picture Posts only accept picture files. Switch to Audio Post to upload audio, covers, or subtitles.';
  }
  return null;
}

async function linkCoverAndAudioInAzure({ mediaType, blobName, linkedAudioBlob, postId }) {
  if (mediaType !== 'cover' || !linkedAudioBlob || !isValidBlobName(linkedAudioBlob, 'audio')) {
    return false;
  }
  const cleanPostId = isValidRecordingId(postId) ? postId.trim() : '';
  await Promise.all([
    setBlobMetadata('audio', linkedAudioBlob, {
      ...(cleanPostId ? { postid: cleanPostId } : {}),
      posttype: 'audio',
      coverblob: blobName,
    }).catch(() => {}),
    setBlobMetadata('covers', blobName, {
      ...(cleanPostId ? { postid: cleanPostId } : {}),
      posttype: 'audio',
      audioblob: linkedAudioBlob,
    }).catch(() => {}),
  ]);
  return true;
}

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['POST', 'PUT'])) return;
  if (!verifyOrigin(req, res)) return;

  const session = requireAdmin(req, res);
  if (!session) return;

  try {
    const rl = checkRateLimit(req, {
      bucket: 'admin-upload',
      limit: 60,
      windowMs: 10 * 60 * 1000,
    });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMITED', 'Upload limit exceeded. Please wait briefly.');
    }

    // Direct server-to-Azure binary upload fallback for files <= 4 MB (covers, pictures, subtitles, short audio)
    if (req.method === 'PUT') {
      const mediaType =
        typeof req.query.mediaType === 'string' ? req.query.mediaType.trim().toLowerCase() : '';
      const postType =
        typeof req.query.postType === 'string' ? req.query.postType.trim().toLowerCase() : '';
      const rawFileName = typeof req.query.fileName === 'string' ? req.query.fileName.trim() : '';
      const linkedAudioBlob =
        typeof req.query.linkedAudioBlob === 'string' ? req.query.linkedAudioBlob.trim() : '';
      const postId = typeof req.query.postId === 'string' ? req.query.postId.trim() : '';

      const containerKey = MEDIA_TYPE_TO_CONTAINER[mediaType];
      if (!containerKey) {
        return sendError(res, 400, 'INVALID_MEDIA_TYPE', 'Invalid mediaType.');
      }
      const mixErr = validatePostTypeAndMedia(postType, mediaType);
      if (mixErr) {
        return sendError(res, 400, 'MIXED_POST_TYPE', mixErr);
      }

      let blobName = null;
      if (mediaType === 'cover' && linkedAudioBlob) {
        if (!isValidBlobName(linkedAudioBlob, 'audio')) {
          return sendError(res, 400, 'INVALID_LINKED_AUDIO', 'Linked audio blob filename is invalid.');
        }
        blobName = deriveLinkedCoverBlobName(linkedAudioBlob, rawFileName);
      } else if (mediaType === 'subtitle' && linkedAudioBlob) {
        if (!isValidBlobName(linkedAudioBlob, 'audio')) {
          return sendError(res, 400, 'INVALID_LINKED_AUDIO', 'Linked audio blob filename is invalid.');
        }
        blobName = deriveSubtitleBlobName(linkedAudioBlob);
      } else {
        blobName = sanitizeUploadFileName(rawFileName, mediaType);
      }

      if (!blobName) {
        return sendError(res, 400, 'INVALID_FILENAME', 'Filename is invalid or unsupported.');
      }

      const buffer = await readRawBuffer(req, MAX_SERVER_PROXY_BYTES);
      if (!buffer || buffer.length === 0) {
        return sendError(res, 400, 'EMPTY_FILE', 'Uploaded file is empty.');
      }

      const contentType = getContentTypeForBlob(blobName, mediaType);
      const uploaded = await uploadBufferDirect(containerKey, blobName, buffer, contentType);
      const linked = await linkCoverAndAudioInAzure({
        mediaType,
        blobName: uploaded.blobName,
        linkedAudioBlob,
        postId,
      });

      return sendJson(
        res,
        200,
        {
          ok: true,
          verified: true,
          linked,
          mediaType,
          container: uploaded.container,
          blobName: uploaded.blobName,
          size: uploaded.size,
        },
        'no-store'
      );
    }

    const body = await readJsonBody(req, 16 * 1024);
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'sign';
    const mediaType = typeof body.mediaType === 'string' ? body.mediaType.trim().toLowerCase() : '';
    const postType = typeof body.postType === 'string' ? body.postType.trim().toLowerCase() : '';
    const linkedAudioBlob =
      typeof body.linkedAudioBlob === 'string' ? body.linkedAudioBlob.trim() : '';
    const postId = typeof body.postId === 'string' ? body.postId.trim() : '';

    const containerKey = MEDIA_TYPE_TO_CONTAINER[mediaType];
    if (!containerKey) {
      return sendError(
        res,
        400,
        'INVALID_MEDIA_TYPE',
        'mediaType must be one of "audio", "cover", "picture", or "subtitle".'
      );
    }

    const mixErr = validatePostTypeAndMedia(postType, mediaType);
    if (mixErr) {
      return sendError(res, 400, 'MIXED_POST_TYPE', mixErr);
    }

    // Action: Verify that the uploaded blob actually exists in Azure (> 0 bytes) and link metadata
    if (action === 'verify') {
      const blobName = typeof body.blobName === 'string' ? body.blobName.trim() : '';
      if (!isValidBlobName(blobName, mediaType)) {
        return sendError(res, 400, 'INVALID_FILENAME', 'A valid blobName is required for verification.');
      }

      invalidateBlobCache(containerKey, blobName);

      let props;
      try {
        props = await getBlobProperties(containerKey, blobName);
      } catch (err) {
        if (err && err.code === 'BLOB_NOT_FOUND') {
          return sendError(
            res,
            404,
            'BLOB_NOT_UPLOADED',
            `File "${blobName}" was NOT found in Azure container "${containerKey}". Upload did not complete.`
          );
        }
        throw err;
      }

      if (!props || !props.contentLength || props.contentLength <= 0) {
        return sendError(
          res,
          422,
          'EMPTY_BLOB',
          `File "${blobName}" in Azure container "${containerKey}" is empty (0 bytes). Please re-upload.`
        );
      }

      const linked = await linkCoverAndAudioInAzure({
        mediaType,
        blobName,
        linkedAudioBlob,
        postId,
      });

      return sendJson(
        res,
        200,
        {
          ok: true,
          verified: true,
          linked,
          mediaType,
          container: containerKey,
          blobName,
          size: props.contentLength,
        },
        'no-store'
      );
    }

    // Action: Sign a short-lived direct-to-Azure upload SAS URL
    const rawFileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const fileSize = Number(body.fileSize || 0);

    let blobName = null;
    if (mediaType === 'cover' && linkedAudioBlob) {
      if (!isValidBlobName(linkedAudioBlob, 'audio')) {
        return sendError(res, 400, 'INVALID_LINKED_AUDIO', 'Linked audio blob filename is invalid.');
      }
      blobName = deriveLinkedCoverBlobName(linkedAudioBlob, rawFileName);
    } else if (mediaType === 'subtitle' && linkedAudioBlob) {
      if (!isValidBlobName(linkedAudioBlob, 'audio')) {
        return sendError(res, 400, 'INVALID_LINKED_AUDIO', 'Linked audio blob filename is invalid.');
      }
      blobName = deriveSubtitleBlobName(linkedAudioBlob);
    } else {
      blobName = sanitizeUploadFileName(rawFileName, mediaType);
    }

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

    // Ensure the target Azure container exists before issuing a SAS token
    await ensureContainerExists(containerKey).catch(() => {});

    const contentType = getContentTypeForBlob(blobName, mediaType);
    const upload = generateUploadSasUrl(containerKey, blobName);

    return sendJson(
      res,
      200,
      {
        ok: true,
        mediaType,
        postType: postType || (mediaType === 'picture' ? 'picture' : 'audio'),
        linkedAudioBlob: linkedAudioBlob || null,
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
    handleUnexpectedError(res, err, `${req.method} /api/admin/upload`);
  }
};
