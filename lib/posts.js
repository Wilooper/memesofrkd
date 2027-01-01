'use strict';

const { listContainerBlobs, setBlobMetadata } = require('./azure');
const {
  isValidRecordingId,
  isValidBlobName,
  deriveSubtitleBlobName,
  deriveRecordingIdFromBlobName,
  formatTitleFromBlobName,
} = require('./validation');

/**
 * Finds a post document in MongoDB by either postId or recordingId.
 */
async function findPostById(recordingsCol, id) {
  if (!recordingsCol || !id) return null;
  return recordingsCol.findOne(
    { $or: [{ postId: id }, { recordingId: id }] },
    { projection: { _id: 0 } }
  );
}

/**
 * Normalizes a post document so postId and recordingId are always present and identical,
 * and enforces media separation between audio and picture posts.
 */
function normalizePostDoc(doc) {
  if (!doc) return null;
  const canonicalId = doc.postId || doc.recordingId;
  const postType = doc.postType === 'picture' ? 'picture' : 'audio';
  return {
    ...doc,
    postId: canonicalId,
    recordingId: canonicalId,
    postType,
    title: doc.title || 'Untitled Post',
    description: doc.description || '',
    audioBlobName: postType === 'audio' ? doc.audioBlobName || null : null,
    coverBlobName: postType === 'audio' ? doc.coverBlobName || null : null,
    pictureBlobName: postType === 'picture' ? doc.pictureBlobName || null : null,
    duration: postType === 'audio' ? Number(doc.duration || 0) : 0,
    subtitleAvailable: postType === 'audio' ? Boolean(doc.subtitleAvailable) : false,
    subtitleFilename: postType === 'audio' ? doc.subtitleFilename || null : null,
    status: doc.status === 'draft' ? 'draft' : 'published',
  };
}

/**
 * Resolves the cover blob linked to an audio blob using:
 * 1) Explicit MongoDB coverBlobName on that post
 * 2) Azure metadata `coverblob` on the audio blob
 * 3) Azure metadata `postid` or `audioblob` on a cover blob
 * 4) Matching filename stem in the `covers` container
 */
function resolveCoverForAudioBlob(audioBlob, coverBlobs, existingMeta, postId) {
  if (existingMeta && existingMeta.coverBlobName && isValidBlobName(existingMeta.coverBlobName, 'cover')) {
    return existingMeta.coverBlobName;
  }

  const coverByLowerName = new Map();
  const coverByStem = new Map();
  const coverByPostId = new Map();
  const coverByAudioBlob = new Map();

  for (const c of coverBlobs || []) {
    coverByLowerName.set(c.name.toLowerCase(), c.name);
    coverByStem.set(c.stem.toLowerCase(), c.name);
    if (c.metadata && c.metadata.postid) {
      coverByPostId.set(c.metadata.postid.toLowerCase(), c.name);
    }
    if (c.metadata && c.metadata.audioblob) {
      coverByAudioBlob.set(c.metadata.audioblob.toLowerCase(), c.name);
    }
  }

  if (audioBlob && audioBlob.metadata && audioBlob.metadata.coverblob) {
    const metaCover = audioBlob.metadata.coverblob.trim();
    if (isValidBlobName(metaCover, 'cover')) {
      return coverByLowerName.get(metaCover.toLowerCase()) || metaCover;
    }
  }

  if (postId && coverByPostId.has(String(postId).toLowerCase())) {
    return coverByPostId.get(String(postId).toLowerCase());
  }

  if (audioBlob && audioBlob.name && coverByAudioBlob.has(audioBlob.name.toLowerCase())) {
    return coverByAudioBlob.get(audioBlob.name.toLowerCase());
  }

  if (audioBlob && audioBlob.stem && coverByStem.has(audioBlob.stem.toLowerCase())) {
    return coverByStem.get(audioBlob.stem.toLowerCase());
  }

  return null;
}

/**
 * Writes server-side Azure blob metadata linking each blob to its canonical postId
 * (and linking audio <-> cover blobs in Azure). Best-effort; never throws on 404.
 */
async function linkPostBlobsInAzure(postDoc) {
  if (!postDoc || !postDoc.postId) return;
  const tasks = [];

  if (postDoc.postType === 'picture') {
    if (postDoc.pictureBlobName) {
      tasks.push(
        setBlobMetadata('pictures', postDoc.pictureBlobName, {
          postid: postDoc.postId,
          posttype: 'picture',
        }).catch(() => {})
      );
    }
  } else {
    if (postDoc.audioBlobName) {
      tasks.push(
        setBlobMetadata('audio', postDoc.audioBlobName, {
          postid: postDoc.postId,
          posttype: 'audio',
          coverblob: postDoc.coverBlobName || '',
        }).catch(() => {})
      );
    }
    if (postDoc.coverBlobName) {
      tasks.push(
        setBlobMetadata('covers', postDoc.coverBlobName, {
          postid: postDoc.postId,
          posttype: 'audio',
          audioblob: postDoc.audioBlobName || '',
        }).catch(() => {})
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

function allocateUniquePostId(preferredId, usedIds) {
  const base = isValidRecordingId(preferredId) ? preferredId.trim() : `post-${Date.now().toString(36)}`;
  if (!usedIds.has(base.toLowerCase())) {
    usedIds.add(base.toLowerCase());
    return base;
  }
  let counter = 2;
  while (counter < 1000) {
    const candidate = `${base.slice(0, 56)}-${counter}`;
    if (!usedIds.has(candidate.toLowerCase())) {
      usedIds.add(candidate.toLowerCase());
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${base.slice(0, 50)}-${Date.now().toString(36)}`;
  usedIds.add(fallback.toLowerCase());
  return fallback;
}

/**
 * Syncs Azure blobs (audio, covers, subtitles, pictures) with MongoDB so EVERY post
 * has a permanent postId saved in MongoDB, linking covers, titles, descriptions,
 * comments, and likes exclusively to that post.
 *
 * Gracefully degrades to read-only Azure discovery if MongoDB is unavailable.
 */
async function syncPostsWithMongo({
  recordingsCol = null,
  audioBlobs = null,
  coverBlobs = null,
  subtitleBlobs = null,
  pictureBlobs = null,
  includeDrafts = false,
} = {}) {
  const [audios, covers, subtitles, pictures] = await Promise.all([
    audioBlobs ? Promise.resolve(audioBlobs) : listContainerBlobs('audio'),
    coverBlobs ? Promise.resolve(coverBlobs) : listContainerBlobs('covers').catch(() => []),
    subtitleBlobs ? Promise.resolve(subtitleBlobs) : listContainerBlobs('subtitles').catch(() => []),
    pictureBlobs ? Promise.resolve(pictureBlobs) : listContainerBlobs('pictures').catch(() => []),
  ]);

  const subtitleNames = new Set(subtitles.map((s) => s.name.toLowerCase()));

  let mongoDocs = [];
  let mongoAvailable = false;
  if (recordingsCol) {
    try {
      mongoDocs = await recordingsCol
        .find({})
        .sort({ createdAt: -1 })
        .project({ _id: 0 })
        .toArray();
      mongoAvailable = true;
    } catch (err) {
      console.warn('[lib/posts] MongoDB unavailable; falling back to Azure discovery:', err.message);
    }
  }

  const usedIds = new Set();
  const mongoByAudioBlob = new Map();
  const mongoByPictureBlob = new Map();

  for (const rawDoc of mongoDocs) {
    const doc = normalizePostDoc(rawDoc);
    usedIds.add(doc.postId.toLowerCase());
    if (mongoAvailable && !rawDoc.postId && recordingsCol) {
      recordingsCol
        .updateOne({ recordingId: doc.recordingId }, { $set: { postId: doc.postId } })
        .catch(() => {});
    }
    if (doc.postType === 'picture' && doc.pictureBlobName) {
      mongoByPictureBlob.set(doc.pictureBlobName.toLowerCase(), doc);
    } else if (doc.audioBlobName) {
      mongoByAudioBlob.set(doc.audioBlobName.toLowerCase(), doc);
    }
  }

  const posts = [];
  const seenAudio = new Set();
  const seenPicture = new Set();

  // 1. Audio blobs in Azure
  for (const blob of audios) {
    const key = blob.name.toLowerCase();
    seenAudio.add(key);
    let meta = mongoByAudioBlob.get(key) || null;

    const expectedSub = deriveSubtitleBlobName(blob.name);
    const hasSubtitle = expectedSub ? subtitleNames.has(expectedSub.toLowerCase()) : false;

    if (!meta) {
      const preferredId =
        blob.metadata && isValidRecordingId(blob.metadata.postid)
          ? blob.metadata.postid
          : deriveRecordingIdFromBlobName(blob.name);
      const postId = allocateUniquePostId(preferredId, usedIds);
      const coverBlobName = resolveCoverForAudioBlob(blob, covers, null, postId);
      const now = blob.lastModified || new Date();

      meta = normalizePostDoc({
        postId,
        recordingId: postId,
        postType: 'audio',
        title: formatTitleFromBlobName(blob.name),
        description: '',
        audioBlobName: blob.name,
        coverBlobName,
        pictureBlobName: null,
        duration: 0,
        status: 'published',
        subtitleFilename: expectedSub,
        subtitleAvailable: hasSubtitle,
        createdAt: now,
        updatedAt: now,
      });

      if (mongoAvailable && recordingsCol) {
        try {
          await recordingsCol.insertOne({ ...meta });
          mongoByAudioBlob.set(key, meta);
        } catch (err) {
          if (err && err.code === 11000) {
            const existing = await findPostById(recordingsCol, postId);
            if (existing) meta = normalizePostDoc(existing);
          }
        }
      }
    } else {
      const resolvedCover = resolveCoverForAudioBlob(blob, covers, meta, meta.postId);
      if (resolvedCover && !meta.coverBlobName) {
        meta.coverBlobName = resolvedCover;
        if (mongoAvailable && recordingsCol) {
          recordingsCol
            .updateOne(
              { recordingId: meta.recordingId },
              { $set: { coverBlobName: resolvedCover, updatedAt: new Date() } }
            )
            .catch(() => {});
        }
      }
      meta.subtitleFilename = expectedSub;
      meta.subtitleAvailable = hasSubtitle;
    }

    if (includeDrafts || meta.status === 'published') {
      posts.push(meta);
    }
  }

  // 2. Picture blobs in Azure
  for (const blob of pictures) {
    const key = blob.name.toLowerCase();
    seenPicture.add(key);
    let meta = mongoByPictureBlob.get(key) || null;

    if (!meta) {
      const preferredId =
        blob.metadata && isValidRecordingId(blob.metadata.postid)
          ? blob.metadata.postid
          : deriveRecordingIdFromBlobName(blob.name, 'pic');
      const postId = allocateUniquePostId(preferredId, usedIds);
      const now = blob.lastModified || new Date();

      meta = normalizePostDoc({
        postId,
        recordingId: postId,
        postType: 'picture',
        title: formatTitleFromBlobName(blob.name),
        description: '',
        audioBlobName: null,
        coverBlobName: null,
        pictureBlobName: blob.name,
        duration: 0,
        status: 'published',
        subtitleFilename: null,
        subtitleAvailable: false,
        createdAt: now,
        updatedAt: now,
      });

      if (mongoAvailable && recordingsCol) {
        try {
          await recordingsCol.insertOne({ ...meta });
          mongoByPictureBlob.set(key, meta);
        } catch (err) {
          if (err && err.code === 11000) {
            const existing = await findPostById(recordingsCol, postId);
            if (existing) meta = normalizePostDoc(existing);
          }
        }
      }
    }

    if (includeDrafts || meta.status === 'published') {
      posts.push(meta);
    }
  }

  // 3. MongoDB-only posts not yet returned above
  for (const rawDoc of mongoDocs) {
    const doc = normalizePostDoc(rawDoc);
    if (!includeDrafts && doc.status !== 'published') continue;

    if (doc.postType === 'picture' && doc.pictureBlobName) {
      if (seenPicture.has(doc.pictureBlobName.toLowerCase())) continue;
      posts.push(doc);
    } else if (doc.audioBlobName) {
      if (seenAudio.has(doc.audioBlobName.toLowerCase())) continue;
      const expectedSub = deriveSubtitleBlobName(doc.audioBlobName);
      doc.subtitleFilename = expectedSub;
      doc.subtitleAvailable = expectedSub
        ? subtitleNames.has(expectedSub.toLowerCase())
        : Boolean(doc.subtitleAvailable);
      posts.push(doc);
    }
  }

  posts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return {
    posts,
    mongoAvailable,
  };
}

/**
 * Resolves a single post by postId/recordingId for engagement (likes/comments),
 * syncing Azure blobs into MongoDB if needed so the post is guaranteed to exist
 * with its canonical postId.
 */
async function resolvePostForEngagement(recordingsCol, id) {
  if (!id) return null;
  const inDb = await findPostById(recordingsCol, id);
  if (inDb) {
    const normalized = normalizePostDoc(inDb);
    return normalized.status === 'published' ? normalized : null;
  }

  try {
    const { posts } = await syncPostsWithMongo({ recordingsCol, includeDrafts: false });
    return posts.find((p) => p.postId === id || p.recordingId === id) || null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  findPostById,
  normalizePostDoc,
  resolveCoverForAudioBlob,
  linkPostBlobsInAzure,
  syncPostsWithMongo,
  resolvePostForEngagement,
};
