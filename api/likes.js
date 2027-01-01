'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { resolvePostForEngagement } = require('../lib/posts');
const { isValidRecordingId, isValidVisitorId } = require('../lib/validation');
const { checkRateLimit } = require('../lib/rateLimit');
const {
  allowMethods,
  verifyOrigin,
  readJsonBody,
  sendJson,
  sendError,
  handleUnexpectedError,
} = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET', 'POST'])) return;

  try {
    const config = getConfig();
    if (!config.features.enableLikes) {
      return sendError(res, 403, 'FEATURE_DISABLED', 'Likes are currently disabled.');
    }

    const { recordings, likes } = await getCollections();

    if (req.method === 'GET') {
      const id =
        typeof req.query.postId === 'string' && req.query.postId.trim()
          ? req.query.postId.trim()
          : typeof req.query.id === 'string'
            ? req.query.id.trim()
            : '';
      const visitorId =
        typeof req.query.visitorId === 'string'
          ? req.query.visitorId.trim()
          : String(req.headers['x-visitor-id'] || '').trim();

      if (!isValidRecordingId(id)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid post id query parameter is required.');
      }

      const postFilter = { $or: [{ postId: id }, { recordingId: id }] };
      const [count, existing] = await Promise.all([
        likes.countDocuments(postFilter),
        visitorId && isValidVisitorId(visitorId)
          ? likes.findOne({ ...postFilter, visitorId }, { projection: { _id: 1 } })
          : Promise.resolve(null),
      ]);

      return sendJson(
        res,
        200,
        {
          ok: true,
          postId: id,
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
    const requestedId =
      typeof body.postId === 'string' && body.postId.trim()
        ? body.postId.trim()
        : typeof body.recordingId === 'string'
          ? body.recordingId.trim()
          : '';
    const visitorId =
      typeof body.visitorId === 'string'
        ? body.visitorId.trim()
        : String(req.headers['x-visitor-id'] || '').trim();

    if (!isValidRecordingId(requestedId)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid postId is required.');
    }
    if (!isValidVisitorId(visitorId)) {
      return sendError(res, 400, 'INVALID_VISITOR_ID', 'A valid visitor identifier is required.');
    }

    const post = await resolvePostForEngagement(recordings, requestedId);
    if (!post) {
      return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
    }

    const canonicalId = post.postId;
    let alreadyLiked = false;
    try {
      await likes.insertOne({
        postId: canonicalId,
        recordingId: canonicalId,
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

    const count = await likes.countDocuments({
      $or: [{ postId: canonicalId }, { recordingId: canonicalId }],
    });
    return sendJson(
      res,
      alreadyLiked ? 200 : 201,
      {
        ok: true,
        postId: canonicalId,
        recordingId: canonicalId,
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
