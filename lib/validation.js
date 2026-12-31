'use strict';

const path = require('path');

const AUDIO_EXTENSIONS = new Set(['.m4a', '.mp3', '.wav', '.ogg', '.aac', '.flac', '.opus', '.webm']);
const COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const PICTURE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const SUBTITLE_EXTENSIONS = new Set(['.vtt']);

const AUDIO_MIME_BY_EXT = {
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.webm': 'audio/webm',
};

const IMAGE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const RECORDING_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;
const COMMENT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;
const VISITOR_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_BLOB_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;

function stripControlChars(str) {
  return String(str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function isValidRecordingId(id) {
  return typeof id === 'string' && RECORDING_ID_REGEX.test(id.trim());
}

function isValidCommentId(id) {
  return typeof id === 'string' && COMMENT_ID_REGEX.test(id.trim());
}

function isValidVisitorId(id) {
  return typeof id === 'string' && VISITOR_ID_REGEX.test(id.trim());
}

function getAllowedExtensions(mediaType) {
  if (mediaType === 'audio') return AUDIO_EXTENSIONS;
  if (mediaType === 'cover') return COVER_EXTENSIONS;
  if (mediaType === 'picture') return PICTURE_EXTENSIONS;
  if (mediaType === 'subtitle') return SUBTITLE_EXTENSIONS;
  return null;
}

function isValidBlobName(blobName, mediaType) {
  if (typeof blobName !== 'string') return false;
  const trimmed = blobName.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return false;
  }
  if (!SAFE_BLOB_NAME_REGEX.test(trimmed)) return false;

  const allowed = getAllowedExtensions(mediaType);
  if (!allowed) return false;
  const ext = path.extname(trimmed).toLowerCase();
  return allowed.has(ext);
}

function sanitizeUploadFileName(rawName, mediaType) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return null;
  }
  const base = path.basename(rawName.trim());
  const ext = path.extname(base).toLowerCase();
  const allowed = getAllowedExtensions(mediaType);
  if (!allowed || !allowed.has(ext)) {
    return null;
  }

  const stemRaw = base.slice(0, base.length - ext.length);
  const stemClean = stemRaw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 120);

  if (!stemClean) {
    return null;
  }

  const candidate = `${stemClean}${ext}`;
  return isValidBlobName(candidate, mediaType) ? candidate : null;
}

function deriveSubtitleBlobName(audioBlobName) {
  if (typeof audioBlobName !== 'string' || !audioBlobName.trim()) {
    return null;
  }
  const trimmed = audioBlobName.trim();
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return null;
  }
  const ext = path.extname(trimmed);
  if (!ext || !AUDIO_EXTENSIONS.has(ext.toLowerCase())) return null;
  const stem = trimmed.slice(0, trimmed.length - ext.length);
  return stem ? `${stem}.vtt` : null;
}

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return hash;
}

function deriveRecordingIdFromBlobName(blobName, prefix = '') {
  const base = path.basename(String(blobName || '').trim());
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  const core = slug.length >= 2 ? slug : `item-${Math.abs(hashCode(base)).toString(36)}`;
  return prefix ? `${prefix}-${core}` : core;
}

function formatTitleFromBlobName(blobName) {
  const base = path.basename(String(blobName || '').trim());
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  const words = stem
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words) return 'Untitled Post';
  return words.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getContentTypeForBlob(blobName, mediaType) {
  const ext = path.extname(String(blobName || '')).toLowerCase();
  if (mediaType === 'audio') return AUDIO_MIME_BY_EXT[ext] || 'application/octet-stream';
  if (mediaType === 'cover' || mediaType === 'picture') {
    return IMAGE_MIME_BY_EXT[ext] || 'application/octet-stream';
  }
  if (mediaType === 'subtitle') return 'text/vtt; charset=utf-8';
  return 'application/octet-stream';
}

function validateWebVttContent(rawText) {
  if (typeof rawText !== 'string') {
    return { valid: false, reason: 'Subtitle content is not text.' };
  }
  const text = rawText.replace(/^\uFEFF/, '');
  const firstLineEnd = text.search(/\r?\n/);
  const firstLine = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).trim();

  if (!/^WEBVTT(?:[\t ].*)?$/.test(firstLine)) {
    return { valid: false, reason: 'File does not start with a valid WEBVTT header.' };
  }

  const hasTimingCue = /\d{2}:\d{2}(?::\d{2})?\.\d{3}\s+-->\s+\d{2}:\d{2}(?::\d{2})?\.\d{3}/.test(text);
  return {
    valid: true,
    hasCues: hasTimingCue,
  };
}

function validateCommentPayload(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, message: 'Invalid request body.' };
  }

  if (body.website && String(body.website).trim() !== '') {
    return { valid: false, spam: true, message: 'Submission rejected.' };
  }

  const recordingId = typeof body.recordingId === 'string' ? body.recordingId.trim() : '';
  if (!isValidRecordingId(recordingId)) {
    return { valid: false, message: 'A valid post ID is required.' };
  }

  const displayName = stripControlChars(body.displayName || '').trim();
  if (displayName.length < 2 || displayName.length > 60) {
    return { valid: false, message: 'Display name must be between 2 and 60 characters.' };
  }

  const text = stripControlChars(body.text || '').trim();
  if (text.length < 2 || text.length > 1000) {
    return { valid: false, message: 'Comment must be between 2 and 1000 characters.' };
  }

  const urlMatches = text.match(/https?:\/\/|www\./gi);
  if (urlMatches && urlMatches.length > 2) {
    return { valid: false, message: 'Comments cannot contain more than two links.' };
  }

  return {
    valid: true,
    value: {
      recordingId,
      displayName,
      text,
    },
  };
}

function validateRecordingPayload(body, { isUpdate = false } = {}) {
  if (!body || typeof body !== 'object') {
    return { valid: false, message: 'Invalid post payload.' };
  }

  const errors = [];
  const data = {};

  const postTypeRaw =
    typeof body.postType === 'string' ? body.postType.trim().toLowerCase() : undefined;
  const effectivePostType = postTypeRaw || (body.pictureBlobName && !body.audioBlobName ? 'picture' : 'audio');

  if (!isUpdate || body.postType !== undefined) {
    if (effectivePostType !== 'audio' && effectivePostType !== 'picture') {
      errors.push('postType must be either "audio" or "picture".');
    } else {
      data.postType = effectivePostType;
    }
  }

  if (!isUpdate || body.title !== undefined) {
    const title = stripControlChars(body.title || '').trim();
    if (title.length < 1 || title.length > 160) {
      errors.push('Title must be between 1 and 160 characters.');
    } else {
      data.title = title;
    }
  }

  if (!isUpdate || body.description !== undefined) {
    const description = stripControlChars(body.description || '').trim();
    if (description.length > 2000) {
      errors.push('Description cannot exceed 2000 characters.');
    } else {
      data.description = description;
    }
  }

  if (effectivePostType === 'picture') {
    if (!isUpdate || body.pictureBlobName !== undefined) {
      const pictureBlobName =
        typeof body.pictureBlobName === 'string' ? body.pictureBlobName.trim() : '';
      if (!isValidBlobName(pictureBlobName, 'picture')) {
        errors.push('Picture blob name must be a valid image filename (.jpg, .jpeg, .png, .webp, .gif).');
      } else {
        data.pictureBlobName = pictureBlobName;
      }
    }
    if (!isUpdate) {
      data.audioBlobName = null;
      data.coverBlobName = null;
      data.duration = 0;
    }
  } else {
    if (!isUpdate || body.audioBlobName !== undefined) {
      const audioBlobName = typeof body.audioBlobName === 'string' ? body.audioBlobName.trim() : '';
      if (!isValidBlobName(audioBlobName, 'audio')) {
        errors.push('Audio blob name must be a valid filename with a supported audio extension.');
      } else {
        data.audioBlobName = audioBlobName;
      }
    }

    if (body.coverBlobName !== undefined) {
      const coverBlobName = typeof body.coverBlobName === 'string' ? body.coverBlobName.trim() : '';
      if (coverBlobName === '') {
        data.coverBlobName = null;
      } else if (!isValidBlobName(coverBlobName, 'cover')) {
        errors.push('Cover blob name must be a valid image filename (.jpg, .jpeg, .png, .webp).');
      } else {
        data.coverBlobName = coverBlobName;
      }
    } else if (!isUpdate) {
      data.coverBlobName = null;
    }

    if (body.duration !== undefined) {
      const duration = Number(body.duration);
      if (!Number.isFinite(duration) || duration < 0 || duration > 86400) {
        errors.push('Duration must be a valid number of seconds.');
      } else {
        data.duration = Math.round(duration);
      }
    } else if (!isUpdate) {
      data.duration = 0;
    }

    if (!isUpdate) {
      data.pictureBlobName = null;
    }
  }

  if (!isUpdate || body.status !== undefined) {
    const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : 'draft';
    if (status !== 'published' && status !== 'draft') {
      errors.push('Status must be either "published" or "draft".');
    } else {
      data.status = status;
    }
  }

  if (errors.length > 0) {
    return { valid: false, message: errors[0], details: errors };
  }

  return { valid: true, value: data };
}

function generateRecordingSlugId(title) {
  const slug = String(title || 'post')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${slug || 'post'}-${suffix}`;
}

module.exports = {
  AUDIO_EXTENSIONS,
  COVER_EXTENSIONS,
  PICTURE_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  isValidRecordingId,
  isValidCommentId,
  isValidVisitorId,
  isValidBlobName,
  sanitizeUploadFileName,
  deriveSubtitleBlobName,
  deriveRecordingIdFromBlobName,
  formatTitleFromBlobName,
  getContentTypeForBlob,
  validateWebVttContent,
  validateCommentPayload,
  validateRecordingPayload,
  generateRecordingSlugId,
};
