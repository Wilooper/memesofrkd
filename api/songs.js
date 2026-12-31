'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const { generateReadSasUrl } = require('../lib/azure');
const { isValidBlobName, getContentTypeForBlob } = require('../lib/validation');
const { allowMethods, sendJson, handleUnexpectedError } = require('../lib/responses');

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const config = getConfig();
    const { recordings } = await getCollections();

    const docs = await recordings
      .find({ status: 'published' })
      .sort({ createdAt: -1 })
      .project({
        _id: 0,
        recordingId: 1,
        title: 1,
        description: 1,
        coverBlobName: 1,
        duration: 1,
        createdAt: 1,
        updatedAt: 1,
        subtitleFilename: 1,
        subtitleAvailable: 1,
      })
      .toArray();

    const enriched = await Promise.all(
      docs.map(async (doc) => {
        let coverUrl = null;
        if (doc.coverBlobName && isValidBlobName(doc.coverBlobName, 'cover')) {
          try {
            const sas = await generateReadSasUrl('covers', doc.coverBlobName, {
              contentType: getContentTypeForBlob(doc.coverBlobName, 'cover'),
            });
            coverUrl = sas.url;
          } catch (_) {
            coverUrl = null;
          }
        }

        return {
          recordingId: doc.recordingId,
          title: doc.title,
          description: doc.description || '',
          coverUrl,
          duration: doc.duration || 0,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          subtitleAvailable: Boolean(doc.subtitleAvailable),
          subtitleFilename: doc.subtitleFilename || null,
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
          enableComments: config.features.enableComments,
          enableLikes: config.features.enableLikes,
        },
        recordings: enriched,
      },
      'public, s-maxage=30, stale-while-revalidate=60'
    );
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/songs');
  }
};
