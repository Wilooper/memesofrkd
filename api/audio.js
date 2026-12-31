'use strict';

const { getCollections } = require('../lib/mongodb');
const { generateReadSasUrl } = require('../lib/azure');
const { getAdminSession } = require('../lib/auth');
const { isValidRecordingId, isValidBlobName, getContentTypeForBlob } = require('../lib/validation');
const { allowMethods, sendJson, sendError, handleUnexpectedError } = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!isValidRecordingId(id)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid recording id query parameter is required.');
    }

    const { recordings } = await getCollections();
    const recording = await recordings.findOne(
      { recordingId: id },
      { projection: { _id: 0, recordingId: 1, status: 1, audioBlobName: 1, duration: 1 } }
    );

    if (!recording) {
      return sendError(res, 404, 'NOT_FOUND', 'Recording not found.');
    }

    // Draft recordings can only be previewed by an authenticated administrator
    if (recording.status !== 'published') {
      const adminSession = getAdminSession(req);
      if (!adminSession) {
        return sendError(res, 404, 'NOT_FOUND', 'Recording not found.');
      }
    }

    if (!isValidBlobName(recording.audioBlobName, 'audio')) {
      return sendError(res, 422, 'INVALID_MEDIA', 'Recording audio configuration is invalid.');
    }

    const contentType = getContentTypeForBlob(recording.audioBlobName, 'audio');
    let sas;
    try {
      sas = await generateReadSasUrl('audio', recording.audioBlobName, { contentType });
    } catch (err) {
      if (err && err.code === 'BLOB_NOT_FOUND') {
        return sendError(res, 404, 'AUDIO_UNAVAILABLE', 'The audio file for this recording is currently unavailable.');
      }
      throw err;
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        recordingId: recording.recordingId,
        url: sas.url,
        expiresAt: sas.expiresAt,
        contentType,
        duration: recording.duration || 0,
      },
      'private, no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/audio');
  }
};
