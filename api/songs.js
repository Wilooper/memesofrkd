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

    // 1. Pull media directly from Azure Blob Storage containers
    const [audioBlobs, coverBlobs, subtitleBlobs] = await Promise.all([
      listContainerBlobs('audio'),
      listContainerBlobs('covers').catch(() => []),
      listContainerBlobs('subtitles').catch(() => []),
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
    for (const doc of mongoDocs) {
      if (doc.audioBlobName) {
        mongoByAudioBlob.set(doc.audioBlobName.toLowerCase(), doc);
      }
    }

    // 3. Build unified post list from Azure audio blobs + MongoDB metadata
    const mergedPosts = [];
    const seenAudio = new Set();

    for (const blob of audioBlobs) {
      const key = blob.name.toLowerCase();
      seenAudio.add(key);
      const meta = mongoByAudioBlob.get(key);

      // Respect explicit admin draft status when metadata exists
      if (meta && meta.status === 'draft') {
        continue;
      }

      const expectedSub = deriveSubtitleBlobName(blob.name);
      const hasSubtitle = expectedSub ? subtitleNames.has(expectedSub.toLowerCase()) : false;
      const coverBlobName =
        (meta && meta.coverBlobName) || coverByStem.get(blob.stem.toLowerCase()) || null;

      mergedPosts.push({
        recordingId: (meta && meta.recordingId) || deriveRecordingIdFromBlobName(blob.name),
        title: (meta && meta.title) || formatTitleFromBlobName(blob.name),
        description: (meta && meta.description) || '',
        coverBlobName,
        duration: (meta && meta.duration) || 0,
        createdAt: (meta && meta.createdAt) || blob.lastModified,
        updatedAt: (meta && meta.updatedAt) || blob.lastModified,
        subtitleAvailable: hasSubtitle,
        subtitleFilename: expectedSub,
      });
    }

    // Also include any published MongoDB records whose audio blob wasn't returned in the first list
    for (const doc of mongoDocs) {
      if (doc.status !== 'published' || !doc.audioBlobName) continue;
      const key = doc.audioBlobName.toLowerCase();
      if (seenAudio.has(key)) continue;

      const expectedSub = deriveSubtitleBlobName(doc.audioBlobName);
      const hasSubtitle = expectedSub ? subtitleNames.has(expectedSub.toLowerCase()) : Boolean(doc.subtitleAvailable);

      mergedPosts.push({
        recordingId: doc.recordingId,
        title: doc.title,
        description: doc.description || '',
        coverBlobName: doc.coverBlobName || null,
        duration: doc.duration || 0,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        subtitleAvailable: hasSubtitle,
        subtitleFilename: expectedSub,
      });
    }

    mergedPosts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const enriched = await Promise.all(
      mergedPosts.map(async (post) => {
        let coverUrl = null;
        if (post.coverBlobName && isValidBlobName(post.coverBlobName, 'cover')) {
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
          title: post.title,
          description: post.description,
          coverUrl,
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
