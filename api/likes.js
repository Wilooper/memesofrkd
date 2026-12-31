'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { listContainerBlobs } = require('../lib/azure');
const {
  isValidRecordingId,
  isValidVisitorId,
  deriveRecordingIdFromBlobName,
} = require('../lib/validation');
const { checkRateLimit } = require('../lib/rateLimit');
const {
  allowMethods,
  verifyOrigin,
  readJsonBody,
  sendJson,
  sendError,
  handleUnexpectedError,
} = require('../lib/responses');

async function postExistsForEngagement(recordingsCol, recordingId) {
  const inDb = await recordingsCol.findOne(
    { recordingId, status: 'published' },
    { projection: { _id: 1 } }
  );
  if (inDb) return true;

  try {
    const [audioBlobs, pictureBlobs] = await Promise.all([
      listContainerBlobs('audio'),
      listContainerBlobs('pictures').catch(() => []),
    ]);
    if (audioBlobs.some((b) => deriveRecordingIdFromBlobName(b.name) === recordingId)) {
      return true;
    }
    return pictureBlobs.some((b) => deriveRecordingIdFromBlobName(b.name, 'pic') === recordingId);
  } catch (_) {
    return false;
  }
}

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET', 'POST'])) return;

  try {
    const config = getConfig();
    if (!config.features.enableLikes) {
      return sendError(res, 403, 'FEATURE_DISABLED', 'Likes are currently disabled.');
    }

    const { recordings, likes } = await getCollections();

    if (req.method === 'GET') {
      const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
      const visitorId =
        typeof req.query.visitorId === 'string'
          ? req.query.visitorId.trim()
          : String(req.headers['x-visitor-id'] || '').trim();

      if (!isValidRecordingId(id)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid post id query parameter is required.');
      }

      const [count, existing] = await Promise.all([
        likes.countDocuments({ recordingId: id }),
        visitorId && isValidVisitorId(visitorId)
          ? likes.findOne({ recordingId: id, visitorId }, { projection: { _id: 1 } })
          : Promise.resolve(null),
      ]);

      return sendJson(
        res,
        200,
        {
          ok: true,
          recordingId: id,
          count,
          liked: Boolean(existing),
        },
        'private, no-store'
      );
    }

    if (!verifyOrigin(req, res)) return;

    const rl = checkRateLimit(req, { bucket: 'likes-post', limit: 30, windowMs: 10 * 60 * 1000 });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMITED', 'Too many like requests. Please try again shortly.');
    }

    const body = await readJsonBody(req);
    const recordingId = typeof body.recordingId === 'string' ? body.recordingId.trim() : '';
    const visitorId =
      typeof body.visitorId === 'string'
        ? body.visitorId.trim()
        : String(req.headers['x-visitor-id'] || '').trim();

    if (!isValidRecordingId(recordingId)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid recordingId is required.');
    }
    if (!isValidVisitorId(visitorId)) {
      return sendError(res, 400, 'INVALID_VISITOR_ID', 'A valid visitor identifier is required.');
    }

    const exists = await postExistsForEngagement(recordings, recordingId);
    if (!exists) {
      return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
    }

    let alreadyLiked = false;
    try {
      await likes.insertOne({
        recordingId,
        visitorId,
        createdAt: new Date(),
      });
    } catch (err) {
      if (err && err.code === 11000) {
        alreadyLiked = true;
      } else {
        throw err;
      }
    }

    const count = await likes.countDocuments({ recordingId });
    return sendJson(
      res,
      alreadyLiked ? 200 : 201,
      {
        ok: true,
        recordingId,
        count,
        liked: true,
        alreadyLiked,
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, `${req.method} /api/likes`);
  }
};
