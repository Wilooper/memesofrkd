'use strict';

const {
  BlobServiceClient,
  StorageSharedKeyCredential,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters,
} = require('@azure/storage-blob');
const { getConfig, validateAzureConfig } = require('./config');

/**
 * Modular Azure Blob Storage integration.
 * - Uses private containers configured strictly via environment variables.
 * - Issues short-lived, least-privilege SAS URLs for direct streaming and admin uploads.
 * - Caches blob existence checks briefly to reduce redundant Azure HEAD requests.
 * - Structured cleanly so future companion subtitle files can be added without breaking changes.
 */

const EXISTENCE_CACHE_TTL_MS = 60 * 1000;
const existenceCache = globalThis.__memesOfRkdBlobExists || new Map();
globalThis.__memesOfRkdBlobExists = existenceCache;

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
  existenceCache.delete(cacheKey(containerKey, blobName));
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

/**
 * Generates a short-lived, read-only SAS URL for direct browser streaming/loading.
 * Permissions are strictly read-only ("r") — never write, delete, or list.
 */
async function generateReadSasUrl(
  containerKey,
  blobName,
  { expirySeconds, contentType, bypassCache = false } = {}
) {
  const exists = await blobExists(containerKey, blobName, { bypassCache });
  if (!exists) {
    const err = new Error(`Blob "${blobName}" was not found in container "${containerKey}".`);
    err.code = 'BLOB_NOT_FOUND';
    throw err;
  }

  const config = getConfig();
  const ttlSeconds = Math.min(Math.max(expirySeconds || config.media.sasExpirySeconds, 60), 3600);
  const { sharedKeyCredential } = getAzureClients();
  const containerName = resolveContainerName(containerKey);
  const blobClient = getBlobClient(containerKey, blobName);

  // Backdate startsOn slightly to tolerate clock skew between Vercel and Azure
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

/**
 * Generates a restricted, short-lived SAS URL for authenticated administrator uploads.
 * Permissions are strictly create + write ("cw") scoped to one exact blob — never delete or list.
 */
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
      ...(contentType ? { contentType } : {}),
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

/**
 * Downloads a small text blob (such as a WebVTT subtitle file) for validation.
 * Enforces a strict byte cap so large media files are never buffered in memory.
 */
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
  blobExists,
  invalidateBlobCache,
  generateReadSasUrl,
  generateUploadSasUrl,
  downloadSmallTextBlob,
};
