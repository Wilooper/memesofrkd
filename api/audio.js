'use strict';

const path = require('path');
const { getCollections } = require('../lib/mongodb');
const { listContainerBlobs, generateReadSasUrl } = require('../lib/azure');
const { getAdminSession } = require('../lib/auth');
const {
  isValidRecordingId,
  isValidBlobName,
  deriveRecordingIdFromBlobName,
  getContentTypeForBlob,
} = require('../lib/validation');
const {
  allowMethods,
  sendJson,
  sendError,
  setSecurityHeaders,
  handleUnexpectedError,
} = require('../lib/responses');

async function resolveRecording(id, req) {
  try {
    const { recordings } = await getCollections();
    const doc = await recordings.findOne(
      { $or: [{ postId: id }, { recordingId: id }] },
      { projection: { _id: 0, postId: 1, recordingId: 1, title: 1, status: 1, audioBlobName: 1, duration: 1, postType: 1 } }
    );
    if (doc) {
      if (doc.postType === 'picture' || !doc.audioBlobName) return null;
      if (doc.status !== 'published' && !getAdminSession(req)) {
        return null;
      }
      const canonicalId = doc.postId || doc.recordingId;
      return { ...doc, postId: canonicalId, recordingId: canonicalId };
    }
  } catch (dbErr) {
    console.warn('[GET /api/audio] MongoDB lookup unavailable; resolving directly from Azure:', dbErr.message);
  }

  const audioBlobs = await listContainerBlobs('audio');
  const match = audioBlobs.find(
    (b) =>
      (b.metadata && b.metadata.postid === id) ||
      deriveRecordingIdFromBlobName(b.name) === id
  );
  if (!match) return null;

  return {
    postId: id,
    recordingId: id,
    title: '',
    status: 'published',
    audioBlobName: match.name,
    duration: 0,
  };
}

function buildDownloadFilename(recording) {
  const ext = path.extname(recording.audioBlobName || '').toLowerCase() || '.m4a';
  const baseSource = recording.title || path.basename(recording.audioBlobName || 'recording', ext);
  const clean = String(baseSource)
    .replace(/[^a-zA-Z0-9._ -]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80);
  return `${clean || 'recording'}${ext}`;
}

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!isValidRecordingId(id)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid recording id query parameter is required.');
    }

    const recording = await resolveRecording(id, req);
    if (!recording) {
      return sendError(res, 404, 'NOT_FOUND', 'Recording not found.');
    }

    if (!isValidBlobName(recording.audioBlobName, 'audio')) {
      return sendError(res, 422, 'INVALID_MEDIA', 'Recording audio configuration is invalid.');
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const contentType = getContentTypeForBlob(recording.audioBlobName, 'audio');
    const downloadFilename = isDownload ? buildDownloadFilename(recording) : undefined;
    const contentDisposition = isDownload
      ? `attachment; filename="${downloadFilename}"`
      : undefined;

    let sas;
    try {
      sas = await generateReadSasUrl('audio', recording.audioBlobName, {
        contentType,
        contentDisposition,
      });
    } catch (err) {
      if (err && err.code === 'BLOB_NOT_FOUND') {
        return sendError(res, 404, 'AUDIO_UNAVAILABLE', 'The audio file for this recording is currently unavailable.');
      }
      throw err;
    }

    if (isDownload) {
      setSecurityHeaders(res);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Location', sas.url);
      return res.status(307).end();
    }

    const cacheHeader =
      recording.status === 'published'
        ? 'public, s-maxage=300, stale-while-revalidate=60'
        : 'private, no-store';

    sendJson(
      res,
      200,
      {
        ok: true,
        postId: recording.postId,
        recordingId: recording.recordingId,
        url: sas.url,
        fastStreamUrl: `/api/audio-fast?id=${encodeURIComponent(recording.postId)}`,
        downloadUrl: `/api/audio?id=${encodeURIComponent(recording.postId)}&download=1`,
        expiresAt: sas.expiresAt,
        contentType,
        duration: recording.duration || 0,
      },
      cacheHeader
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/audio');
  }
};
