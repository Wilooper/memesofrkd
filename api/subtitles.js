'use strict';

const { getCollections } = require('../lib/mongodb');
const {
  listContainerBlobs,
  blobExists,
  generateReadSasUrl,
  downloadSmallTextBlob,
} = require('../lib/azure');
const { getAdminSession } = require('../lib/auth');
const {
  isValidRecordingId,
  deriveSubtitleBlobName,
  deriveRecordingIdFromBlobName,
  validateWebVttContent,
} = require('../lib/validation');
const { allowMethods, sendJson, sendError, handleUnexpectedError } = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!isValidRecordingId(id)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid recording id query parameter is required.');
    }

    let recordingsCol = null;
    let recording = null;

    try {
      const cols = await getCollections();
      recordingsCol = cols.recordings;
      recording = await recordingsCol.findOne(
        { $or: [{ postId: id }, { recordingId: id }] },
        {
          projection: {
            _id: 0,
            postId: 1,
            recordingId: 1,
            postType: 1,
            status: 1,
            audioBlobName: 1,
            subtitleFilename: 1,
            subtitleAvailable: 1,
          },
        }
      );
    } catch (_) {
      recordingsCol = null;
    }

    if (recording && (recording.postType === 'picture' || (recording.status !== 'published' && !getAdminSession(req)))) {
      return sendError(res, 404, 'NOT_FOUND', 'Recording not found.');
    }

    if (!recording) {
      const audioBlobs = await listContainerBlobs('audio');
      const match = audioBlobs.find(
        (b) =>
          (b.metadata && b.metadata.postid === id) ||
          deriveRecordingIdFromBlobName(b.name) === id
      );
      if (!match) {
        return sendError(res, 404, 'NOT_FOUND', 'Recording not found.');
      }
      recording = {
        postId: id,
        recordingId: id,
        status: 'published',
        audioBlobName: match.name,
        subtitleFilename: null,
        subtitleAvailable: false,
      };
    }

    const canonicalId = recording.postId || recording.recordingId;
    const subtitleFilename = deriveSubtitleBlobName(recording.audioBlobName);
    if (!subtitleFilename) {
      return sendJson(
        res,
        200,
        {
          ok: true,
          postId: canonicalId,
          recordingId: canonicalId,
          subtitleAvailable: false,
          subtitleFilename: null,
          url: null,
          reason: 'Unable to derive subtitle filename from audio blob name.',
        },
        'private, max-age=30'
      );
    }

    const exists = await blobExists('subtitles', subtitleFilename);
    if (!exists) {
      if (recordingsCol && (recording.subtitleAvailable !== false || recording.subtitleFilename !== subtitleFilename)) {
        await recordingsCol
          .updateOne(
            { $or: [{ postId: canonicalId }, { recordingId: canonicalId }] },
            {
              $set: {
                subtitleFilename,
                subtitleAvailable: false,
                subtitleCheckedAt: new Date(),
              },
            }
          )
          .catch(() => {});
      }

      return sendJson(
        res,
        200,
        {
          ok: true,
          postId: canonicalId,
          recordingId: canonicalId,
          subtitleAvailable: false,
          subtitleFilename,
          url: null,
        },
        'private, max-age=30'
      );
    }

    // Validate WebVTT structure before exposing track to the browser
    try {
      const rawVtt = await downloadSmallTextBlob('subtitles', subtitleFilename);
      const vttCheck = validateWebVttContent(rawVtt);
      if (!vttCheck.valid) {
        return sendJson(
          res,
          200,
          {
            ok: true,
            postId: canonicalId,
            recordingId: canonicalId,
            subtitleAvailable: false,
            subtitleFilename,
            url: null,
            reason: vttCheck.reason,
          },
          'private, max-age=30'
        );
      }
    } catch (_) {
      return sendJson(
        res,
        200,
        {
          ok: true,
          postId: canonicalId,
          recordingId: canonicalId,
          subtitleAvailable: false,
          subtitleFilename,
          url: null,
          reason: 'Subtitle file could not be validated.',
        },
        'private, max-age=15'
      );
    }

    const sas = await generateReadSasUrl('subtitles', subtitleFilename, {
      contentType: 'text/vtt; charset=utf-8',
      skipExistsCheck: true,
    });

    if (recordingsCol && (recording.subtitleAvailable !== true || recording.subtitleFilename !== subtitleFilename)) {
      await recordingsCol
        .updateOne(
          { $or: [{ postId: canonicalId }, { recordingId: canonicalId }] },
          {
            $set: {
              subtitleFilename,
              subtitleAvailable: true,
              subtitleCheckedAt: new Date(),
            },
          }
        )
        .catch(() => {});
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        postId: canonicalId,
        recordingId: canonicalId,
        subtitleAvailable: true,
        subtitleFilename,
        url: sas.url,
        expiresAt: sas.expiresAt,
      },
      'private, no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/subtitles');
  }
};
