'use strict';

const { requireAdmin } = require('../../lib/auth');
const { getCollections } = require('../../lib/mongodb');
const { blobExists } = require('../../lib/azure');
const {
  isValidRecordingId,
  isValidCommentId,
  deriveSubtitleBlobName,
  validateRecordingPayload,
  generateRecordingSlugId,
} = require('../../lib/validation');
const {
  allowMethods,
  verifyOrigin,
  readJsonBody,
  sendJson,
  sendError,
  handleUnexpectedError,
} = require('../../lib/responses');

async function inspectSubtitleStatus(audioBlobName) {
  if (!audioBlobName) {
    return { subtitleFilename: null, subtitleAvailable: false };
  }
  const subtitleFilename = deriveSubtitleBlobName(audioBlobName);
  if (!subtitleFilename) {
    return { subtitleFilename: null, subtitleAvailable: false };
  }
  try {
    const exists = await blobExists('subtitles', subtitleFilename, { bypassCache: true });
    return { subtitleFilename, subtitleAvailable: exists };
  } catch (_) {
    return { subtitleFilename, subtitleAvailable: false };
  }
}

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])) return;
  if (!verifyOrigin(req, res)) return;

  const session = requireAdmin(req, res);
  if (!session) return;

  try {
    const { recordings, likes, comments } = await getCollections();
    const resource = typeof req.query.resource === 'string' ? req.query.resource.trim().toLowerCase() : 'recordings';

    if (req.method === 'GET') {
      if (resource === 'comments') {
        const filter = {};
        if (typeof req.query.recordingId === 'string' && isValidRecordingId(req.query.recordingId)) {
          filter.recordingId = req.query.recordingId.trim();
        }
        const items = await comments
          .find(filter)
          .sort({ createdAt: -1 })
          .limit(200)
          .project({ _id: 0 })
          .toArray();

        return sendJson(res, 200, { ok: true, comments: items }, 'no-store');
      }

      const docs = await recordings
        .find({})
        .sort({ createdAt: -1 })
        .project({ _id: 0 })
        .toArray();

      const shouldRefresh = req.query.refreshSubtitles === '1' || req.query.refreshSubtitles === 'true';
      if (shouldRefresh) {
        await Promise.all(
          docs.map(async (doc) => {
            if (doc.postType === 'picture' || !doc.audioBlobName) return;
            const sub = await inspectSubtitleStatus(doc.audioBlobName);
            doc.subtitleFilename = sub.subtitleFilename;
            doc.subtitleAvailable = sub.subtitleAvailable;
            await recordings.updateOne(
              { recordingId: doc.recordingId },
              {
                $set: {
                  subtitleFilename: sub.subtitleFilename,
                  subtitleAvailable: sub.subtitleAvailable,
                  subtitleCheckedAt: new Date(),
                },
              }
            );
          })
        );
      }

      return sendJson(res, 200, { ok: true, recordings: docs }, 'no-store');
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const validation = validateRecordingPayload(body, { isUpdate: false });
      if (!validation.valid) {
        return sendError(res, 400, 'VALIDATION_ERROR', validation.message, validation.details);
      }

      const now = new Date();
      let recordingId =
        typeof body.recordingId === 'string' && body.recordingId.trim()
          ? body.recordingId.trim()
          : generateRecordingSlugId(validation.value.title);

      if (!isValidRecordingId(recordingId)) {
        return sendError(res, 400, 'INVALID_ID', 'Post ID contains unsupported characters.');
      }

      const isPicture = validation.value.postType === 'picture';
      const sub = isPicture
        ? { subtitleFilename: null, subtitleAvailable: false }
        : await inspectSubtitleStatus(validation.value.audioBlobName);

      const newDoc = {
        recordingId,
        postType: validation.value.postType || 'audio',
        title: validation.value.title,
        description: validation.value.description,
        audioBlobName: validation.value.audioBlobName || null,
        coverBlobName: validation.value.coverBlobName || null,
        pictureBlobName: validation.value.pictureBlobName || null,
        duration: validation.value.duration || 0,
        status: validation.value.status,
        subtitleFilename: sub.subtitleFilename,
        subtitleAvailable: sub.subtitleAvailable,
        subtitleCheckedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await recordings.insertOne(newDoc);
      } catch (err) {
        if (err && err.code === 11000) {
          return sendError(res, 409, 'DUPLICATE_ID', 'A post with this ID already exists.');
        }
        throw err;
      }

      const { _id, ...cleanDoc } = newDoc;
      return sendJson(res, 201, { ok: true, recording: cleanDoc }, 'no-store');
    }

    if (req.method === 'PUT' || req.method === 'PATCH') {
      const body = await readJsonBody(req);

      if (resource === 'comments' || body.commentId) {
        const commentId = typeof body.commentId === 'string' ? body.commentId.trim() : '';
        const moderationStatus =
          typeof body.moderationStatus === 'string' ? body.moderationStatus.trim().toLowerCase() : '';

        if (!isValidCommentId(commentId)) {
          return sendError(res, 400, 'INVALID_ID', 'A valid commentId is required.');
        }
        if (moderationStatus !== 'approved' && moderationStatus !== 'hidden') {
          return sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'moderationStatus must be "approved" or "hidden".'
          );
        }

        const result = await comments.updateOne(
          { commentId },
          { $set: { moderationStatus, updatedAt: new Date() } }
        );
        if (result.matchedCount === 0) {
          return sendError(res, 404, 'NOT_FOUND', 'Comment not found.');
        }
        return sendJson(res, 200, { ok: true, commentId, moderationStatus }, 'no-store');
      }

      const recordingId =
        typeof body.recordingId === 'string'
          ? body.recordingId.trim()
          : typeof req.query.id === 'string'
            ? req.query.id.trim()
            : '';

      if (!isValidRecordingId(recordingId)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid recordingId is required.');
      }

      const validation = validateRecordingPayload(body, { isUpdate: true });
      if (!validation.valid) {
        return sendError(res, 400, 'VALIDATION_ERROR', validation.message, validation.details);
      }

      const updates = { ...validation.value, updatedAt: new Date() };
      if (updates.audioBlobName) {
        const sub = await inspectSubtitleStatus(updates.audioBlobName);
        updates.subtitleFilename = sub.subtitleFilename;
        updates.subtitleAvailable = sub.subtitleAvailable;
        updates.subtitleCheckedAt = new Date();
      }

      const updated = await recordings.findOneAndUpdate(
        { recordingId },
        { $set: updates },
        { returnDocument: 'after', projection: { _id: 0 } }
      );

      if (!updated) {
        return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
      }

      return sendJson(res, 200, { ok: true, recording: updated }, 'no-store');
    }

    if (req.method === 'DELETE') {
      const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';

      if (resource === 'comments') {
        if (!isValidCommentId(id)) {
          return sendError(res, 400, 'INVALID_ID', 'A valid comment id query parameter is required.');
        }
        const del = await comments.deleteOne({ commentId: id });
        if (del.deletedCount === 0) {
          return sendError(res, 404, 'NOT_FOUND', 'Comment not found.');
        }
        return sendJson(res, 200, { ok: true, deletedCommentId: id }, 'no-store');
      }

      if (!isValidRecordingId(id)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid post id query parameter is required.');
      }

      const del = await recordings.deleteOne({ recordingId: id });
      if (del.deletedCount === 0) {
        return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
      }

      await Promise.all([
        likes.deleteMany({ recordingId: id }),
        comments.deleteMany({ recordingId: id }),
      ]);

      return sendJson(res, 200, { ok: true, deletedRecordingId: id }, 'no-store');
    }
  } catch (err) {
    handleUnexpectedError(res, err, `${req.method} /api/admin/manage`);
  }
};
