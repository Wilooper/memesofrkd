'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { listContainerBlobs, generateReadSasUrl } = require('../lib/azure');
const {
  isValidBlobName,
  deriveSubtitleBlobName,
  deriveRecordingIdFromBlobName,
  formatTitleFromBlobName,
  getContentTypeForBlob,
} = require('../lib/validation');
const { allowMethods, sendJson, handleUnexpectedError } = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const config = getConfig();

    // 1. Pull audio, cover, subtitle, and picture blobs directly from Azure Blob Storage
    const [audioBlobs, coverBlobs, subtitleBlobs, pictureBlobs] = await Promise.all([
      listContainerBlobs('audio'),
      listContainerBlobs('covers').catch(() => []),
      listContainerBlobs('subtitles').catch(() => []),
      listContainerBlobs('pictures').catch(() => []),
    ]);

    const coverByStem = new Map();
    for (const c of coverBlobs) {
      coverByStem.set(c.stem.toLowerCase(), c.name);
    }
    const subtitleNames = new Set(subtitleBlobs.map((s) => s.name.toLowerCase()));

    // 2. Load optional MongoDB metadata overrides (degrades gracefully if MongoDB is unavailable)
    let mongoDocs = [];
    let mongoAvailable = false;
    try {
      const { recordings } = await getCollections();
      mongoDocs = await recordings
        .find({})
        .sort({ createdAt: -1 })
        .project({ _id: 0 })
        .toArray();
      mongoAvailable = true;
    } catch (dbErr) {
      console.warn('[GET /api/songs] MongoDB metadata unavailable; serving directly from Azure:', dbErr.message);
    }

    const mongoByAudioBlob = new Map();
    const mongoByPictureBlob = new Map();
    for (const doc of mongoDocs) {
      if (doc.postType === 'picture' && doc.pictureBlobName) {
        mongoByPictureBlob.set(doc.pictureBlobName.toLowerCase(), doc);
      } else if (doc.audioBlobName) {
        mongoByAudioBlob.set(doc.audioBlobName.toLowerCase(), doc);
      }
    }

    const mergedPosts = [];
    const seenAudio = new Set();
    const seenPicture = new Set();

    // 3a. Audio posts from Azure + MongoDB metadata
    for (const blob of audioBlobs) {
      const key = blob.name.toLowerCase();
      seenAudio.add(key);
      const meta = mongoByAudioBlob.get(key);
      if (meta && meta.status === 'draft') continue;

      const recordingId = (meta && meta.recordingId) || deriveRecordingIdFromBlobName(blob.name);
      const expectedSub = deriveSubtitleBlobName(blob.name);
      const hasSubtitle = expectedSub ? subtitleNames.has(expectedSub.toLowerCase()) : false;
      const coverBlobName =
        (meta && meta.coverBlobName) || coverByStem.get(blob.stem.toLowerCase()) || null;

      mergedPosts.push({
        recordingId,
        postType: 'audio',
        title: (meta && meta.title) || formatTitleFromBlobName(blob.name),
        description: (meta && meta.description) || '',
        coverBlobName,
        pictureBlobName: null,
        duration: (meta && meta.duration) || 0,
        createdAt: (meta && meta.createdAt) || blob.lastModified,
        updatedAt: (meta && meta.updatedAt) || blob.lastModified,
        subtitleAvailable: hasSubtitle,
        subtitleFilename: expectedSub,
      });
    }

    // 3b. Picture posts from Azure 'pictures' container + MongoDB metadata
    for (const blob of pictureBlobs) {
      const key = blob.name.toLowerCase();
      seenPicture.add(key);
      const meta = mongoByPictureBlob.get(key);
      if (meta && meta.status === 'draft') continue;

      const recordingId =
        (meta && meta.recordingId) || deriveRecordingIdFromBlobName(blob.name, 'pic');

      mergedPosts.push({
        recordingId,
        postType: 'picture',
        title: (meta && meta.title) || formatTitleFromBlobName(blob.name),
        description: (meta && meta.description) || '',
        coverBlobName: null,
        pictureBlobName: blob.name,
        duration: 0,
        createdAt: (meta && meta.createdAt) || blob.lastModified,
        updatedAt: (meta && meta.updatedAt) || blob.lastModified,
        subtitleAvailable: false,
        subtitleFilename: null,
      });
    }

    // 3c. Any published MongoDB posts not already matched above
    for (const doc of mongoDocs) {
      if (doc.status !== 'published') continue;

      if (doc.postType === 'picture' && doc.pictureBlobName) {
        const key = doc.pictureBlobName.toLowerCase();
        if (seenPicture.has(key)) continue;
        mergedPosts.push({
          recordingId: doc.recordingId,
          postType: 'picture',
          title: doc.title,
          description: doc.description || '',
          coverBlobName: null,
          pictureBlobName: doc.pictureBlobName,
          duration: 0,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          subtitleAvailable: false,
          subtitleFilename: null,
        });
      } else if (doc.audioBlobName) {
        const key = doc.audioBlobName.toLowerCase();
        if (seenAudio.has(key)) continue;
        const expectedSub = deriveSubtitleBlobName(doc.audioBlobName);
        const hasSubtitle = expectedSub
          ? subtitleNames.has(expectedSub.toLowerCase())
          : Boolean(doc.subtitleAvailable);

        mergedPosts.push({
          recordingId: doc.recordingId,
          postType: 'audio',
          title: doc.title,
          description: doc.description || '',
          coverBlobName: doc.coverBlobName || null,
          pictureBlobName: null,
          duration: doc.duration || 0,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          subtitleAvailable: hasSubtitle,
          subtitleFilename: expectedSub,
        });
      }
    }

    mergedPosts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const enriched = await Promise.all(
      mergedPosts.map(async (post) => {
        let coverUrl = null;
        let pictureUrl = null;

        if (post.postType === 'picture' && post.pictureBlobName && isValidBlobName(post.pictureBlobName, 'picture')) {
          try {
            const sas = await generateReadSasUrl('pictures', post.pictureBlobName, {
              contentType: getContentTypeForBlob(post.pictureBlobName, 'picture'),
              skipExistsCheck: true,
            });
            pictureUrl = sas.url;
            coverUrl = sas.url;
          } catch (_) {
            pictureUrl = null;
          }
        } else if (post.coverBlobName && isValidBlobName(post.coverBlobName, 'cover')) {
          try {
            const sas = await generateReadSasUrl('covers', post.coverBlobName, {
              contentType: getContentTypeForBlob(post.coverBlobName, 'cover'),
              skipExistsCheck: true,
            });
            coverUrl = sas.url;
          } catch (_) {
            coverUrl = null;
          }
        }

        return {
          recordingId: post.recordingId,
          postType: post.postType,
          title: post.title,
          description: post.description,
          coverUrl,
          pictureUrl,
          fastStreamUrl:
            post.postType === 'audio'
              ? `/api/audio-fast?id=${encodeURIComponent(post.recordingId)}`
              : null,
          duration: post.duration,
          createdAt: post.createdAt,
          updatedAt: post.updatedAt,
          subtitleAvailable: post.subtitleAvailable,
          subtitleFilename: post.subtitleFilename,
        };
      })
    );

    sendJson(
      res,
      200,
      {
        ok: true,
        appName: config.appName,
        features: {
          enableComments: config.features.enableComments && mongoAvailable,
          enableLikes: config.features.enableLikes && mongoAvailable,
        },
        recordings: enriched,
      },
      'public, s-maxage=30, stale-while-revalidate=60'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/songs');
  }
};
