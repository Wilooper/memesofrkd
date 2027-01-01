'use strict';

const crypto = require('crypto');
const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { resolvePostForEngagement } = require('../lib/posts');
const { isValidRecordingId, validateCommentPayload } = require('../lib/validation');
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
    if (!config.features.enableComments) {
      return sendError(res, 403, 'FEATURE_DISABLED', 'Comments are currently disabled.');
    }

    const { recordings, comments } = await getCollections();

    if (req.method === 'GET') {
      const id =
        typeof req.query.postId === 'string' && req.query.postId.trim()
          ? req.query.postId.trim()
          : typeof req.query.id === 'string'
            ? req.query.id.trim()
            : '';
      if (!isValidRecordingId(id)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid post id query parameter is required.');
      }

      const items = await comments
        .find({
          $or: [{ postId: id }, { recordingId: id }],
          moderationStatus: 'approved',
        })
        .sort({ createdAt: -1 })
        .limit(100)
        .project({
          _id: 0,
          commentId: 1,
          postId: 1,
          recordingId: 1,
          displayName: 1,
          text: 1,
          createdAt: 1,
        })
        .toArray();

      const normalized = items.map((item) => ({
        ...item,
        postId: item.postId || item.recordingId,
        recordingId: item.postId || item.recordingId,
      }));

      return sendJson(
        res,
        200,
        {
          ok: true,
          postId: id,
          recordingId: id,
          comments: normalized,
        },
        'public, s-maxage=15, stale-while-revalidate=30'
      );
    }

    if (!verifyOrigin(req, res)) return;

    const rl = checkRateLimit(req, { bucket: 'comments-post', limit: 6, windowMs: 10 * 60 * 1000 });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMITED', 'Too many comments submitted. Please wait a few minutes.');
    }

    const body = await readJsonBody(req, 16 * 1024);
    const validation = validateCommentPayload(body);
    if (!validation.valid) {
      return sendError(res, 400, 'VALIDATION_ERROR', validation.message);
    }

    const { recordingId, displayName, text } = validation.value;
    const post = await resolvePostForEngagement(recordings, recordingId);
    if (!post) {
      return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
    }

    const canonicalId = post.postId;
    const commentDoc = {
      commentId: `cmt_${crypto.randomBytes(8).toString('hex')}`,
      postId: canonicalId,
      recordingId: canonicalId,
      displayName,
      text,
      moderationStatus: 'approved',
      createdAt: new Date(),
    };

    await comments.insertOne(commentDoc);

    return sendJson(
      res,
      201,
      {
        ok: true,
        comment: {
          commentId: commentDoc.commentId,
          postId: commentDoc.postId,
          recordingId: commentDoc.recordingId,
          displayName: commentDoc.displayName,
          text: commentDoc.text,
          createdAt: commentDoc.createdAt,
        },
      },
      'no-store'
    );
  } catch (err) {
    handleUnexpectedError(res, err, `${req.method} /api/comments`);
  }
};
