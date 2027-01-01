'use strict';

const { getConfig } = require('../lib/config');
const { getCollections } = require('../lib/mongodb');
const {
  listContainerBlobs,
  getBlobProperties,
  downloadBlobRange,
  generateReadSasUrl,
} = require('../lib/azure');
const { getAdminSession } = require('../lib/auth');
const {
  isValidRecordingId,
  isValidBlobName,
  deriveRecordingIdFromBlobName,
  getContentTypeForBlob,
} = require('../lib/validation');
const { allowMethods, sendError, setSecurityHeaders, handleUnexpectedError } = require('../lib/responses');

// Warm-instance in-memory cache for the opening audio window (bounded to 16 MB total)
const MAX_WARM_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;
const warmChunkCache = globalThis.__memesOfRkdFastAudioCache || new Map();
globalThis.__memesOfRkdFastAudioCache = warmChunkCache;

function pruneWarmCache(incomingBytes) {
  let total = incomingBytes;
  for (const entry of warmChunkCache.values()) {
    total += entry.buffer.length;
  }
  while (total > MAX_WARM_CACHE_TOTAL_BYTES && warmChunkCache.size > 0) {
    const oldestKey = warmChunkCache.keys().next().value;
    const removed = warmChunkCache.get(oldestKey);
    warmChunkCache.delete(oldestKey);
    if (removed) total -= removed.buffer.length;
  }
}

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const spec = rangeHeader.slice('bytes='.length).split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');

  let start;
  let end;
  if (startStr === '' && endStr !== '') {
    // Suffix range: bytes=-500
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

async function resolveAudioRecording(id, req) {
  try {
    const { recordings } = await getCollections();
    const doc = await recordings.findOne(
      { $or: [{ postId: id }, { recordingId: id }] },
      { projection: { _id: 0, postId: 1, recordingId: 1, status: 1, audioBlobName: 1, postType: 1 } }
    );
    if (doc) {
      if (doc.postType === 'picture' || !doc.audioBlobName) return null;
      if (doc.status !== 'published' && !getAdminSession(req)) return null;
      const canonicalId = doc.postId || doc.recordingId;
      return { postId: canonicalId, recordingId: canonicalId, audioBlobName: doc.audioBlobName, isPublished: doc.status === 'published' };
    }
  } catch (_) {
    // Fallback to direct Azure discovery
  }

  const audioBlobs = await listContainerBlobs('audio');
  const match = audioBlobs.find(
    (b) =>
      (b.metadata && b.metadata.postid === id) ||
      deriveRecordingIdFromBlobName(b.name) === id
  );
  if (!match) return null;

  return { postId: id, recordingId: id, audioBlobName: match.name, isPublished: true };
}

module.exports = async function handler(req, res) {
  if (!allowMethods(req, res, ['GET', 'HEAD'])) return;

  try {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!isValidRecordingId(id)) {
      return sendError(res, 400, 'INVALID_ID', 'A valid recording id query parameter is required.');
    }

    const recording = await resolveAudioRecording(id, req);
    if (!recording || !isValidBlobName(recording.audioBlobName, 'audio')) {
      return sendError(res, 404, 'NOT_FOUND', 'Audio recording not found.');
    }

    const config = getConfig();
    const fastWindowBytes = config.media.fastStartCacheBytes;
    const edgeTtl = config.media.fastStartEdgeTtlSeconds;
    const contentType = getContentTypeForBlob(recording.audioBlobName, 'audio');

    let props;
    try {
      props = await getBlobProperties('audio', recording.audioBlobName);
    } catch (err) {
      if (err && err.code === 'BLOB_NOT_FOUND') {
        return sendError(res, 404, 'AUDIO_UNAVAILABLE', 'Audio file is unavailable.');
      }
      throw err;
    }

    const totalSize = props.contentLength;
    if (!totalSize || totalSize <= 0) {
      return sendError(res, 404, 'AUDIO_UNAVAILABLE', 'Audio file is empty.');
    }

    const parsedRange = parseRangeHeader(req.headers.range, totalSize);
    if (parsedRange && parsedRange.invalid) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }

    const start = parsedRange ? parsedRange.start : 0;

    // For seeks or reads past the Vercel Edge fast-start window, redirect straight to Azure SAS
    if (start >= fastWindowBytes) {
      const sas = await generateReadSasUrl('audio', recording.audioBlobName, {
        contentType,
        skipExistsCheck: true,
      });
      setSecurityHeaders(res);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Location', sas.url);
      return res.status(307).end();
    }

    // Clamp end to the opening fast-start window (stays safely under Vercel's 4.5 MB limit)
    const maxWindowEnd = Math.min(totalSize - 1, fastWindowBytes - 1);
    const end = parsedRange ? Math.min(parsedRange.end, maxWindowEnd) : maxWindowEnd;
    const chunkLength = end - start + 1;
    const isFullFile = start === 0 && end === totalSize - 1 && !parsedRange;

    setSecurityHeaders(res);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(chunkLength));
    res.setHeader('X-Audio-Cache-Window', String(fastWindowBytes));
    res.setHeader(
      'Cache-Control',
      recording.isPublished
        ? `public, max-age=300, s-maxage=${edgeTtl}, stale-while-revalidate=3600`
        : 'private, no-store'
    );

    if (!isFullFile) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    }

    if (req.method === 'HEAD') {
      return res.status(isFullFile ? 200 : 206).end();
    }

    // Check warm-instance opening chunk cache
    const cacheKey = `${recording.audioBlobName}:${props.etag || totalSize}`;
    let cachedEntry = warmChunkCache.get(cacheKey);
    const now = Date.now();

    if (!cachedEntry || cachedEntry.expiresAt <= now) {
      const windowCount = Math.min(totalSize, fastWindowBytes);
      const openingBuffer = await downloadBlobRange('audio', recording.audioBlobName, 0, windowCount);
      pruneWarmCache(openingBuffer.length);
      cachedEntry = {
        buffer: openingBuffer,
        expiresAt: now + edgeTtl * 1000,
      };
      warmChunkCache.set(cacheKey, cachedEntry);
    }

    const slice = cachedEntry.buffer.subarray(start, end + 1);
    return res.status(isFullFile ? 200 : 206).send(slice);
  } catch (err) {
    handleUnexpectedError(res, err, 'GET /api/audio-fast');
  }
};
