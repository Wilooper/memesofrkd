'use strict';

const { requireAdmin } = require('../../lib/auth');
const { getCollections } = require('../../lib/mongodb');
const { blobExists, getBlobProperties, deleteBlobIfExists } = require('../../lib/azure');
const {
  findPostById,
  normalizePostDoc,
  linkPostBlobsInAzure,
  syncPostsWithMongo,
} = require('../../lib/posts');
const {
  isValidRecordingId,
  isValidCommentId,
  isValidBlobName,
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

async function verifyBlobInAzure(containerKey, blobName, label) {
  try {
    const props = await getBlobProperties(containerKey, blobName);
    if (!props || !props.contentLength || props.contentLength <= 0) {
      return `${label} "${blobName}" in Azure container "${containerKey}" is empty (0 bytes). Please upload it again.`;
    }
    return null;
  } catch (err) {
    if (err && err.code === 'BLOB_NOT_FOUND') {
      return `${label} "${blobName}" was not found in Azure container "${containerKey}". Please upload the file to Azure first.`;
    }
    throw err;
  }
}

async function verifyPostMediaInAzure({ postType, audioBlobName, coverBlobName, pictureBlobName }) {
  if (postType === 'picture') {
    if (pictureBlobName) {
      return verifyBlobInAzure('pictures', pictureBlobName, 'Picture file');
    }
    return null;
  }
  if (audioBlobName) {
    const audioErr = await verifyBlobInAzure('audio', audioBlobName, 'Audio file');
    if (audioErr) return audioErr;
  }
  if (coverBlobName) {
    const coverErr = await verifyBlobInAzure('covers', coverBlobName, 'Cover file');
    if (coverErr) return coverErr;
  }
  return null;
}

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

async function findExistingByMediaBlob(recordingsCol, postType, blobName) {
  if (!blobName) return null;
  const field = postType === 'picture' ? 'pictureBlobName' : 'audioBlobName';
  const exact = await recordingsCol.findOne(
    { [field]: blobName },
    { projection: { _id: 0 } }
  );
  if (exact) return normalizePostDoc(exact);

  const all = await recordingsCol
    .find({ postType })
    .project({ _id: 0 })
    .toArray();
  const target = blobName.toLowerCase();
  const matched = all.find(
    (doc) => typeof doc[field] === 'string' && doc[field].toLowerCase() === target
  );
  return matched ? normalizePostDoc(matched) : null;
}

function evictWarmFastAudioCache(audioBlobName) {
  const cache = globalThis.__memesOfRkdFastAudioCache;
  if (!cache || !audioBlobName) return;
  const prefix = `${audioBlobName}:`;
  for (const key of cache.keys()) {
    if (String(key).startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

async function deletePostMediaFromAzure(postDoc, recordingsCol) {
  const deletedBlobs = [];
  const candidates = [];

  if (postDoc.postType === 'picture') {
    if (postDoc.pictureBlobName && isValidBlobName(postDoc.pictureBlobName, 'picture')) {
      candidates.push({ container: 'pictures', field: 'pictureBlobName', blobName: postDoc.pictureBlobName });
    }
  } else {
    if (postDoc.audioBlobName && isValidBlobName(postDoc.audioBlobName, 'audio')) {
      candidates.push({ container: 'audio', field: 'audioBlobName', blobName: postDoc.audioBlobName });
      const subName = postDoc.subtitleFilename || deriveSubtitleBlobName(postDoc.audioBlobName);
      if (subName && isValidBlobName(subName, 'subtitle')) {
        candidates.push({ container: 'subtitles', field: null, blobName: subName });
      }
    }
    if (postDoc.coverBlobName && isValidBlobName(postDoc.coverBlobName, 'cover')) {
      candidates.push({ container: 'covers', field: 'coverBlobName', blobName: postDoc.coverBlobName });
    }
  }

  // Check if any other post in MongoDB still references the same blob before deleting from Azure
  const otherPosts = await recordingsCol
    .find({
      postId: { $ne: postDoc.postId },
      recordingId: { $ne: postDoc.recordingId },
    })
    .project({ _id: 0, audioBlobName: 1, coverBlobName: 1, pictureBlobName: 1 })
    .toArray();

  await Promise.all(
    candidates.map(async ({ container, field, blobName }) => {
      if (field) {
        const stillUsed = otherPosts.some(
          (other) =>
            typeof other[field] === 'string' &&
            other[field].toLowerCase() === blobName.toLowerCase()
        );
        if (stillUsed) return;
      }

      const result = await deleteBlobIfExists(container, blobName);
      if (result && result.deleted) {
        deletedBlobs.push({ container, blobName });
      }
    })
  );

  if (postDoc.audioBlobName) {
    evictWarmFastAudioCache(postDoc.audioBlobName);
  }

  return deletedBlobs;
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
        const targetPostId =
          typeof req.query.postId === 'string' && req.query.postId.trim()
            ? req.query.postId.trim()
            : typeof req.query.recordingId === 'string' && req.query.recordingId.trim()
              ? req.query.recordingId.trim()
              : '';

        if (targetPostId && isValidRecordingId(targetPostId)) {
          filter.$or = [{ postId: targetPostId }, { recordingId: targetPostId }];
        }

        const [items, postDocs] = await Promise.all([
          comments
            .find(filter)
            .sort({ createdAt: -1 })
            .limit(200)
            .project({ _id: 0 })
            .toArray(),
          recordings
            .find({})
            .project({ _id: 0, postId: 1, recordingId: 1, title: 1, postType: 1 })
            .toArray(),
        ]);

        const postById = new Map();
        for (const p of postDocs) {
          const id = p.postId || p.recordingId;
          if (id) postById.set(id, p);
        }

        const enrichedComments = items.map((c) => {
          const id = c.postId || c.recordingId;
          const post = postById.get(id);
          return {
            ...c,
            postId: id,
            recordingId: id,
            postTitle: (post && post.title) || id,
          };
        });

        return sendJson(res, 200, { ok: true, comments: enrichedComments }, 'no-store');
      }

      let docs = [];
      try {
        const synced = await syncPostsWithMongo({
          recordingsCol: recordings,
          includeDrafts: true,
        });
        docs = synced.posts;
      } catch (_) {
        const rawDocs = await recordings
          .find({})
          .sort({ createdAt: -1 })
          .project({ _id: 0 })
          .toArray();
        docs = rawDocs.map(normalizePostDoc);
      }

      const shouldRefresh = req.query.refreshSubtitles === '1' || req.query.refreshSubtitles === 'true';
      if (shouldRefresh) {
        await Promise.all(
          docs.map(async (doc) => {
            if (doc.postType === 'picture' || !doc.audioBlobName) return;
            const sub = await inspectSubtitleStatus(doc.audioBlobName);
            doc.subtitleFilename = sub.subtitleFilename;
            doc.subtitleAvailable = sub.subtitleAvailable;
            await recordings.updateOne(
              { $or: [{ postId: doc.postId }, { recordingId: doc.recordingId }] },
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
      const postType = validation.value.postType || 'audio';
      const missingMediaErr = await verifyPostMediaInAzure({
        postType,
        audioBlobName: validation.value.audioBlobName,
        coverBlobName: validation.value.coverBlobName,
        pictureBlobName: validation.value.pictureBlobName,
      });
      if (missingMediaErr) {
        return sendError(res, 400, 'BLOB_NOT_FOUND_IN_AZURE', missingMediaErr);
      }
      const isPicture = postType === 'picture';
      const primaryBlob = isPicture
        ? validation.value.pictureBlobName
        : validation.value.audioBlobName;

      const existingByBlob = await findExistingByMediaBlob(recordings, postType, primaryBlob);
      if (existingByBlob) {
        const sub = isPicture
          ? { subtitleFilename: null, subtitleAvailable: false }
          : await inspectSubtitleStatus(validation.value.audioBlobName);

        const mergedUpdate = {
          postId: existingByBlob.postId,
          recordingId: existingByBlob.postId,
          postType,
          title: validation.value.title,
          description: validation.value.description,
          audioBlobName: isPicture ? null : validation.value.audioBlobName,
          coverBlobName: isPicture ? null : validation.value.coverBlobName || existingByBlob.coverBlobName || null,
          pictureBlobName: isPicture ? validation.value.pictureBlobName : null,
          duration: isPicture ? 0 : validation.value.duration || existingByBlob.duration || 0,
          status: validation.value.status,
          subtitleFilename: sub.subtitleFilename,
          subtitleAvailable: sub.subtitleAvailable,
          subtitleCheckedAt: now,
          updatedAt: now,
        };

        await recordings.updateOne(
          { $or: [{ postId: existingByBlob.postId }, { recordingId: existingByBlob.recordingId }] },
          { $set: mergedUpdate }
        );

        const savedDoc = normalizePostDoc({ ...existingByBlob, ...mergedUpdate });
        await linkPostBlobsInAzure(savedDoc);

        return sendJson(res, 201, { ok: true, recording: savedDoc, post: savedDoc }, 'no-store');
      }

      const requestedId =
        typeof body.postId === 'string' && body.postId.trim()
          ? body.postId.trim()
          : typeof body.recordingId === 'string' && body.recordingId.trim()
            ? body.recordingId.trim()
            : '';

      const postId = requestedId || generateRecordingSlugId(validation.value.title, postType);
      if (!isValidRecordingId(postId)) {
        return sendError(res, 400, 'INVALID_ID', 'Post ID contains unsupported characters.');
      }

      const sub = isPicture
        ? { subtitleFilename: null, subtitleAvailable: false }
        : await inspectSubtitleStatus(validation.value.audioBlobName);

      const newDoc = {
        postId,
        recordingId: postId,
        postType,
        title: validation.value.title,
        description: validation.value.description,
        audioBlobName: isPicture ? null : validation.value.audioBlobName || null,
        coverBlobName: isPicture ? null : validation.value.coverBlobName || null,
        pictureBlobName: isPicture ? validation.value.pictureBlobName || null : null,
        duration: isPicture ? 0 : validation.value.duration || 0,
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
      await linkPostBlobsInAzure(cleanDoc);
      return sendJson(res, 201, { ok: true, recording: cleanDoc, post: cleanDoc }, 'no-store');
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

      const targetId =
        typeof body.postId === 'string' && body.postId.trim()
          ? body.postId.trim()
          : typeof body.recordingId === 'string' && body.recordingId.trim()
            ? body.recordingId.trim()
            : typeof req.query.id === 'string'
              ? req.query.id.trim()
              : '';

      if (!isValidRecordingId(targetId)) {
        return sendError(res, 400, 'INVALID_ID', 'A valid postId is required.');
      }

      const existing = await findPostById(recordings, targetId);
      if (!existing) {
        return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
      }

      const existingNormalized = normalizePostDoc(existing);
      const validation = validateRecordingPayload(body, {
        isUpdate: true,
        existingPostType: existingNormalized.postType,
      });
      if (!validation.valid) {
        return sendError(res, 400, 'VALIDATION_ERROR', validation.message, validation.details);
      }

      const updates = {
        ...validation.value,
        postId: existingNormalized.postId,
        recordingId: existingNormalized.postId,
        updatedAt: new Date(),
      };

      const nextType = updates.postType || existingNormalized.postType;
      if (
        updates.audioBlobName !== undefined ||
        updates.coverBlobName !== undefined ||
        updates.pictureBlobName !== undefined
      ) {
        const missingMediaErr = await verifyPostMediaInAzure({
          postType: nextType,
          audioBlobName: updates.audioBlobName !== undefined ? updates.audioBlobName : undefined,
          coverBlobName: updates.coverBlobName !== undefined ? updates.coverBlobName : undefined,
          pictureBlobName: updates.pictureBlobName !== undefined ? updates.pictureBlobName : undefined,
        });
        if (missingMediaErr) {
          return sendError(res, 400, 'BLOB_NOT_FOUND_IN_AZURE', missingMediaErr);
        }
      }

      if (nextType === 'picture') {
        updates.audioBlobName = null;
        updates.coverBlobName = null;
        updates.duration = 0;
        updates.subtitleFilename = null;
        updates.subtitleAvailable = false;
      } else {
        updates.pictureBlobName = null;
        if (updates.audioBlobName) {
          const sub = await inspectSubtitleStatus(updates.audioBlobName);
          updates.subtitleFilename = sub.subtitleFilename;
          updates.subtitleAvailable = sub.subtitleAvailable;
          updates.subtitleCheckedAt = new Date();
        }
      }

      const updated = await recordings.findOneAndUpdate(
        { $or: [{ postId: existingNormalized.postId }, { recordingId: existingNormalized.recordingId }] },
        { $set: updates },
        { returnDocument: 'after', projection: { _id: 0 } }
      );

      if (!updated) {
        return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
      }

      const normalizedUpdated = normalizePostDoc(updated);
      await linkPostBlobsInAzure(normalizedUpdated);

      return sendJson(res, 200, { ok: true, recording: normalizedUpdated, post: normalizedUpdated }, 'no-store');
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

      const existing = await findPostById(recordings, id);
      if (!existing) {
        return sendError(res, 404, 'NOT_FOUND', 'Post not found.');
      }

      const postDoc = normalizePostDoc(existing);
      const canonicalId = postDoc.postId;

      // 1. Delete the post's associated media blobs from Azure Blob Storage
      const deletedBlobs = await deletePostMediaFromAzure(postDoc, recordings);

      // 2. Delete the post document, its likes, and its comments from MongoDB
      await Promise.all([
        recordings.deleteOne({ $or: [{ postId: canonicalId }, { recordingId: canonicalId }] }),
        likes.deleteMany({ $or: [{ postId: canonicalId }, { recordingId: canonicalId }] }),
        comments.deleteMany({ $or: [{ postId: canonicalId }, { recordingId: canonicalId }] }),
      ]);

      return sendJson(
        res,
        200,
        {
          ok: true,
          deletedPostId: canonicalId,
          deletedRecordingId: canonicalId,
          deletedBlobs,
        },
        'no-store'
      );
    }
  } catch (err) {
    handleUnexpectedError(res, err, `${req.method} /api/admin/manage`);
  }
};
