'use strict';

const path = require('path');
const {
  BlobServiceClient,
  StorageSharedKeyCredential,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters,
} = require('@azure/storage-blob');
const { getConfig, validateAzureConfig } = require('./config');
const {
  AUDIO_EXTENSIONS,
  COVER_EXTENSIONS,
  PICTURE_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
} = require('./validation');

const EXISTENCE_CACHE_TTL_MS = 60 * 1000;
const LIST_CACHE_TTL_MS = 30 * 1000;

const existenceCache = globalThis.__memesOfRkdBlobExists || new Map();
globalThis.__memesOfRkdBlobExists = existenceCache;

const listCache = globalThis.__memesOfRkdBlobList || new Map();
globalThis.__memesOfRkdBlobList = listCache;

let cachedAzureClients = null;

function parseConnectionString(connectionString) {
  const parts = {};
  for (const segment of String(connectionString).split(';')) {
    const idx = segment.indexOf('=');
    if (idx > 0) {
      const key = segment.slice(0, idx).trim();
      const val = segment.slice(idx + 1).trim();
      parts[key] = val;
    }
  }
  return parts;
}

function getAzureClients() {
  const azureCfg = validateAzureConfig();

  if (
    cachedAzureClients &&
    cachedAzureClients.accountName === azureCfg.accountName &&
    cachedAzureClients.connectionString === azureCfg.connectionString
  ) {
    return cachedAzureClients;
  }

  const parsed = parseConnectionString(azureCfg.connectionString);
  const accountName = parsed.AccountName || azureCfg.accountName;
  const accountKey = parsed.AccountKey;

  if (!accountName || !accountKey) {
    const err = new Error('AZURE_STORAGE_CONNECTION_STRING must include AccountName and AccountKey.');
    err.code = 'CONFIG_INVALID';
    throw err;
  }

  const serviceClient = BlobServiceClient.fromConnectionString(azureCfg.connectionString);
  const sharedKeyCredential = new StorageSharedKeyCredential(accountName, accountKey);

  cachedAzureClients = {
    accountName,
    connectionString: azureCfg.connectionString,
    serviceClient,
    sharedKeyCredential,
    containers: azureCfg.containers,
  };

  return cachedAzureClients;
}

function resolveContainerName(containerKey) {
  const { containers } = getAzureClients();
  const containerName = containers[containerKey];
  if (!containerName) {
    const err = new Error(`Unsupported Azure container key: ${containerKey}`);
    err.code = 'INVALID_CONTAINER';
    throw err;
  }
  return containerName;
}

function getContainerClient(containerKey) {
  const { serviceClient } = getAzureClients();
  const containerName = resolveContainerName(containerKey);
  return serviceClient.getContainerClient(containerName);
}

function getBlobClient(containerKey, blobName) {
  return getContainerClient(containerKey).getBlockBlobClient(blobName);
}

function cacheKey(containerKey, blobName) {
  return `${containerKey}:${blobName}`;
}

function invalidateBlobCache(containerKey, blobName) {
  if (blobName) {
    existenceCache.delete(cacheKey(containerKey, blobName));
  }
  listCache.delete(containerKey);
}

function sanitizeAzureMetadata(metadata = {}) {
  const clean = {};
  for (const [rawKey, rawVal] of Object.entries(metadata || {})) {
    const key = String(rawKey || '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    if (!key) continue;
    const val = String(rawVal == null ? '' : rawVal)
      .replace(/[\r\n\u0000-\u001F\u007F]/g, '')
      .trim()
      .slice(0, 256);
    if (val) {
      clean[key] = val;
    }
  }
  return clean;
}

async function ensureContainerExists(containerKey) {
  const containerClient = getContainerClient(containerKey);
  try {
    await containerClient.createIfNotExists();
  } catch (err) {
    // Ignore if already exists or lacks container-create permission when container already exists
    if (err && (err.statusCode === 409 || err.code === 'ContainerAlreadyExists')) {
      return;
    }
    throw err;
  }
}

async function uploadBufferDirect(containerKey, blobName, buffer, contentType) {
  await ensureContainerExists(containerKey);
  const client = getBlobClient(containerKey, blobName);
  await client.uploadData(buffer, {
    blobHTTPHeaders: contentType ? { blobContentType: contentType } : undefined,
  });
  invalidateBlobCache(containerKey, blobName);
  return {
    container: resolveContainerName(containerKey),
    blobName,
    size: buffer.length,
  };
}

async function listContainerBlobs(containerKey, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache) {
    const cached = listCache.get(containerKey);
    if (cached && cached.expiresAt > now) {
      return cached.items;
    }
  }

  const allowedExt =
    containerKey === 'audio'
      ? AUDIO_EXTENSIONS
      : containerKey === 'covers'
        ? COVER_EXTENSIONS
        : containerKey === 'pictures'
          ? PICTURE_EXTENSIONS
          : containerKey === 'subtitles'
            ? SUBTITLE_EXTENSIONS
            : null;

  const containerClient = getContainerClient(containerKey);
  const items = [];

  try {
    for await (const blob of containerClient.listBlobsFlat({ includeMetadata: true })) {
      const name = blob.name || '';
      if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) {
        continue;
      }
      const ext = path.extname(name).toLowerCase();
      if (allowedExt && !allowedExt.has(ext)) {
        continue;
      }
      const normalizedMeta = {};
      if (blob.metadata && typeof blob.metadata === 'object') {
        for (const [k, v] of Object.entries(blob.metadata)) {
          normalizedMeta[String(k).toLowerCase()] = String(v == null ? '' : v);
        }
      }
      items.push({
        name,
        stem: name.slice(0, name.length - ext.length),
        ext,
        size: (blob.properties && blob.properties.contentLength) || 0,
        lastModified:
          (blob.properties && blob.properties.lastModified) ||
          (blob.properties && blob.properties.createdOn) ||
          new Date(),
        metadata: normalizedMeta,
      });
    }
  } catch (err) {
    if (err && (err.statusCode === 404 || err.code === 'ContainerNotFound')) {
      return [];
    }
    throw err;
  }

  items.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));

  listCache.set(containerKey, {
    items,
    expiresAt: now + LIST_CACHE_TTL_MS,
  });

  return items;
}

async function setBlobMetadata(containerKey, blobName, metadata) {
  if (!blobName) return false;
  const clean = sanitizeAzureMetadata(metadata);
  const client = getBlobClient(containerKey, blobName);
  try {
    await client.setMetadata(clean);
    invalidateBlobCache(containerKey, blobName);
    return true;
  } catch (err) {
    if (err && (err.statusCode === 404 || err.code === 'BlobNotFound' || err.code === 'ContainerNotFound')) {
      return false;
    }
    throw err;
  }
}

async function deleteBlobIfExists(containerKey, blobName) {
  if (!blobName) {
    return { container: containerKey, blobName: null, deleted: false };
  }
  const client = getBlobClient(containerKey, blobName);
  try {
    const res = await client.deleteIfExists();
    invalidateBlobCache(containerKey, blobName);
    return {
      container: containerKey,
      blobName,
      deleted: Boolean(res && res.succeeded),
    };
  } catch (err) {
    if (err && (err.statusCode === 404 || err.code === 'BlobNotFound' || err.code === 'ContainerNotFound')) {
      invalidateBlobCache(containerKey, blobName);
      return { container: containerKey, blobName, deleted: false };
    }
    throw err;
  }
}

async function blobExists(containerKey, blobName, { bypassCache = false } = {}) {
  const key = cacheKey(containerKey, blobName);
  const now = Date.now();

  if (!bypassCache) {
    const cached = existenceCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.exists;
    }
  }

  const client = getBlobClient(containerKey, blobName);
  const exists = await client.exists();
  existenceCache.set(key, {
    exists,
    expiresAt: now + EXISTENCE_CACHE_TTL_MS,
  });
  return exists;
}

async function getBlobProperties(containerKey, blobName) {
  const client = getBlobClient(containerKey, blobName);
  try {
    const props = await client.getProperties();
    return {
      contentLength: props.contentLength || 0,
      contentType: props.contentType || '',
      etag: props.etag || '',
      metadata: props.metadata || {},
    };
  } catch (err) {
    if (err && (err.statusCode === 404 || err.code === 'BlobNotFound')) {
      const notFound = new Error(`Blob "${blobName}" was not found.`);
      notFound.code = 'BLOB_NOT_FOUND';
      throw notFound;
    }
    throw err;
  }
}

/**
 * Downloads a bounded byte range from Azure Blob Storage into a Buffer.
 * Used exclusively by /api/audio-fast for the edge-cached opening audio window.
 */
async function downloadBlobRange(containerKey, blobName, offset, count) {
  const client = getBlobClient(containerKey, blobName);
  const response = await client.download(offset, count);
  const chunks = [];
  for await (const chunk of response.readableStreamBody) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function generateReadSasUrl(
  containerKey,
  blobName,
  { expirySeconds, contentType, contentDisposition, bypassCache = false, skipExistsCheck = false } = {}
) {
  if (!skipExistsCheck) {
    const exists = await blobExists(containerKey, blobName, { bypassCache });
    if (!exists) {
      const err = new Error(`Blob "${blobName}" was not found in container "${containerKey}".`);
      err.code = 'BLOB_NOT_FOUND';
      throw err;
    }
  }

  const config = getConfig();
  const ttlSeconds = Math.min(Math.max(expirySeconds || config.media.sasExpirySeconds, 60), 3600);
  const { sharedKeyCredential } = getAzureClients();
  const containerName = resolveContainerName(containerKey);
  const blobClient = getBlobClient(containerKey, blobName);

  const startsOn = new Date(Date.now() - 2 * 60 * 1000);
  const expiresOn = new Date(Date.now() + ttlSeconds * 1000);

  const sasParams = generateBlobSASQueryParameters(
    {
      containerName,
      blobName,
      permissions: BlobSASPermissions.parse('r'),
      startsOn,
      expiresOn,
      protocol: SASProtocol.Https,
      ...(contentType ? { contentType } : {}),
      ...(contentDisposition ? { contentDisposition } : {}),
    },
    sharedKeyCredential
  );

  return {
    url: `${blobClient.url}?${sasParams.toString()}`,
    expiresAt: expiresOn.toISOString(),
    container: containerName,
    blobName,
  };
}

function generateUploadSasUrl(containerKey, blobName, { contentType, expirySeconds } = {}) {
  const config = getConfig();
  const ttlSeconds = Math.min(Math.max(expirySeconds || config.media.uploadSasExpirySeconds, 60), 900);
  const { sharedKeyCredential } = getAzureClients();
  const containerName = resolveContainerName(containerKey);
  const blobClient = getBlobClient(containerKey, blobName);

  const startsOn = new Date(Date.now() - 2 * 60 * 1000);
  const expiresOn = new Date(Date.now() + ttlSeconds * 1000);

  const sasParams = generateBlobSASQueryParameters(
    {
      containerName,
      blobName,
      permissions: BlobSASPermissions.parse('cw'),
      startsOn,
      expiresOn,
      protocol: SASProtocol.Https,
    },
    sharedKeyCredential
  );

  invalidateBlobCache(containerKey, blobName);

  return {
    uploadUrl: `${blobClient.url}?${sasParams.toString()}`,
    expiresAt: expiresOn.toISOString(),
    container: containerName,
    blobName,
  };
}

async function downloadSmallTextBlob(containerKey, blobName, maxBytes = 2 * 1024 * 1024) {
  const blobClient = getBlobClient(containerKey, blobName);
  const props = await blobClient.getProperties();
  if (props.contentLength && props.contentLength > maxBytes) {
    const err = new Error('Subtitle file exceeds maximum supported size.');
    err.code = 'BLOB_TOO_LARGE';
    throw err;
  }

  const downloadResponse = await blobClient.download(0, maxBytes);
  const chunks = [];
  let total = 0;

  for await (const chunk of downloadResponse.readableStreamBody) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Subtitle file exceeds maximum supported size.');
      err.code = 'BLOB_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
}

module.exports = {
  getAzureClients,
  resolveContainerName,
  getContainerClient,
  getBlobClient,
  ensureContainerExists,
  uploadBufferDirect,
  listContainerBlobs,
  setBlobMetadata,
  deleteBlobIfExists,
  blobExists,
  getBlobProperties,
  downloadBlobRange,
  invalidateBlobCache,
  generateReadSasUrl,
  generateUploadSasUrl,
  downloadSmallTextBlob,
};
