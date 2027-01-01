'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { generateReadSasUrl } = require('../lib/azure');
const { syncPostsWithMongo } = require('../lib/posts');
const { isValidBlobName, getContentTypeForBlob } = require('../lib/validation');
const { allowMethods, sendJson, handleUnexpectedError } = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const config = getConfig();

    let recordingsCol = null;
    try {
      const cols = await getCollections();
      recordingsCol = cols.recordings;
    } catch (dbErr) {
      console.warn('[GET /api/songs] MongoDB unavailable; serving directly from Azure:', dbErr.message);
    }

    const { posts, mongoAvailable } = await syncPostsWithMongo({
      recordingsCol,
      includeDrafts: false,
    });

    const enriched = await Promise.all(
      posts.map(async (post) => {
        let coverUrl = null;
        let pictureUrl = null;

        if (
          post.postType === 'picture' &&
          post.pictureBlobName &&
          isValidBlobName(post.pictureBlobName, 'picture')
        ) {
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
        } else if (
          post.postType === 'audio' &&
          post.coverBlobName &&
          isValidBlobName(post.coverBlobName, 'cover')
        ) {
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
          postId: post.postId,
          recordingId: post.postId,
          postType: post.postType,
          title: post.title,
          description: post.description,
          coverUrl,
          pictureUrl,
          fastStreamUrl:
            post.postType === 'audio'
              ? `/api/audio-fast?id=${encodeURIComponent(post.postId)}`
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
