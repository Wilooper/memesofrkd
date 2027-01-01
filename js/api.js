(function (global) {
  'use strict';

  const VISITOR_STORAGE_KEY = 'memesof_rkd_visitor_id';

  function getOrCreateVisitorId() {
    try {
      let existing = global.localStorage.getItem(VISITOR_STORAGE_KEY);
      if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
        return existing;
      }
      const bytes = new Uint8Array(16);
      if (global.crypto && global.crypto.getRandomValues) {
        global.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i += 1) {
          bytes[i] = Math.floor(Math.random() * 256);
        }
      }
      existing = 'vis_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      global.localStorage.setItem(VISITOR_STORAGE_KEY, existing);
      return existing;
    } catch (_) {
      return 'vis_session_' + Math.random().toString(36).slice(2, 14);
    }
  }

  async function requestJson(url, options = {}) {
    const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
    if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(url, {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers,
      body:
        options.body && typeof options.body === 'object' && !(options.body instanceof FormData)
          ? JSON.stringify(options.body)
          : options.body,
    });

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }

    if (!response.ok) {
      const message =
        (data && data.error && data.error.message) ||
        `Request failed with status ${response.status}.`;
      const error = new Error(message);
      error.status = response.status;
      error.code = (data && data.error && data.error.code) || 'REQUEST_FAILED';
      throw error;
    }

    return data;
  }

  function extractAzureXmlError(xmlText) {
    if (!xmlText || typeof xmlText !== 'string') return '';
    const codeMatch = xmlText.match(/<Code>([^<]+)<\/Code>/i);
    const msgMatch = xmlText.match(/<Message>([^<\n]+)/i);
    const parts = [];
    if (codeMatch && codeMatch[1]) parts.push(codeMatch[1].trim());
    if (msgMatch && msgMatch[1]) parts.push(msgMatch[1].trim());
    return parts.join(': ');
  }

  const Api = {
    getVisitorId: getOrCreateVisitorId,

    fetchSongs() {
      return requestJson('/api/songs');
    },

    fetchAudioUrl(recordingId) {
      return requestJson(`/api/audio?id=${encodeURIComponent(recordingId)}`);
    },

    fetchSubtitles(recordingId) {
      return requestJson(`/api/subtitles?id=${encodeURIComponent(recordingId)}`);
    },

    fetchLikes(recordingId) {
      const visitorId = getOrCreateVisitorId();
      return requestJson(
        `/api/likes?id=${encodeURIComponent(recordingId)}&visitorId=${encodeURIComponent(visitorId)}`
      );
    },

    submitLike(recordingId) {
      return requestJson('/api/likes', {
        method: 'POST',
        body: {
          postId: recordingId,
          recordingId,
          visitorId: getOrCreateVisitorId(),
        },
      });
    },

    fetchComments(recordingId) {
      return requestJson(`/api/comments?id=${encodeURIComponent(recordingId)}`);
    },

    submitComment({ recordingId, displayName, text, website }) {
      return requestJson('/api/comments', {
        method: 'POST',
        body: {
          postId: recordingId,
          recordingId,
          displayName,
          text,
          website: website || '',
        },
      });
    },

    // Admin APIs
    checkAdminSession() {
      return requestJson('/api/admin/session');
    },

    adminLogin(username, password) {
      return requestJson('/api/admin/login', {
        method: 'POST',
        body: { username, password },
      });
    },

    adminLogout() {
      return requestJson('/api/admin/logout', { method: 'POST' });
    },

    adminListRecordings({ refreshSubtitles = false } = {}) {
      const qs = refreshSubtitles ? '?refreshSubtitles=1' : '';
      return requestJson(`/api/admin/manage${qs}`);
    },

    adminCreateRecording(payload) {
      return requestJson('/api/admin/manage', {
        method: 'POST',
        body: payload,
      });
    },

    adminUpdateRecording(payload) {
      return requestJson('/api/admin/manage', {
        method: 'PUT',
        body: payload,
      });
    },

    adminDeleteRecording(recordingId) {
      return requestJson(`/api/admin/manage?id=${encodeURIComponent(recordingId)}`, {
        method: 'DELETE',
      });
    },

    adminListComments() {
      return requestJson('/api/admin/manage?resource=comments');
    },

    adminModerateComment(commentId, moderationStatus) {
      return requestJson('/api/admin/manage?resource=comments', {
        method: 'PATCH',
        body: { commentId, moderationStatus },
      });
    },

    adminDeleteComment(commentId) {
      return requestJson(
        `/api/admin/manage?resource=comments&id=${encodeURIComponent(commentId)}`,
        { method: 'DELETE' }
      );
    },

    adminRequestUploadUrl({ mediaType, fileName, fileSize, postType, linkedAudioBlob }) {
      const body = { action: 'sign', mediaType, fileName, fileSize };
      if (postType) body.postType = postType;
      if (linkedAudioBlob) body.linkedAudioBlob = linkedAudioBlob;
      return requestJson('/api/admin/upload', {
        method: 'POST',
        body,
      });
    },

    adminVerifyUpload({ mediaType, blobName, postType, linkedAudioBlob, postId }) {
      const body = { action: 'verify', mediaType, blobName };
      if (postType) body.postType = postType;
      if (linkedAudioBlob) body.linkedAudioBlob = linkedAudioBlob;
      if (postId) body.postId = postId;
      return requestJson('/api/admin/upload', {
        method: 'POST',
        body,
      });
    },

    /**
     * Server-relayed binary upload to Azure for files <= 4 MB (covers, pictures, subtitles, small audio)
     * used automatically if direct browser-to-Azure PUT is blocked by CORS or mobile networks.
     */
    adminUploadViaServer({ mediaType, file, postType, linkedAudioBlob, postId, onProgress }) {
      return new Promise((resolve, reject) => {
        const params = new URLSearchParams({
          mediaType,
          fileName: file.name,
        });
        if (postType) params.set('postType', postType);
        if (linkedAudioBlob) params.set('linkedAudioBlob', linkedAudioBlob);
        if (postId) params.set('postId', postId);

        const xhr = new XMLHttpRequest();
        xhr.open('PUT', `/api/admin/upload?${params.toString()}`, true);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && typeof onProgress === 'function') {
            const pct = Math.round((evt.loaded / evt.total) * 100);
            onProgress(pct);
          }
        };

        xhr.onload = () => {
          let data = null;
          try {
            data = JSON.parse(xhr.responseText || '{}');
          } catch (_) {
            data = null;
          }
          if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
            resolve(data);
          } else {
            const msg =
              (data && data.error && data.error.message) ||
              `Server upload to Azure failed (HTTP ${xhr.status}).`;
            reject(new Error(msg));
          }
        };

        xhr.onerror = () => {
          reject(new Error('Network error while uploading via server to Azure.'));
        };

        xhr.send(file);
      });
    },

    /**
     * Uploads a file directly from the browser to private Azure Blob Storage
     * using a short-lived, single-blob SAS URL.
     */
    uploadFileDirectToAzure(uploadUrl, file, requiredHeaders, onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl, true);
        xhr.timeout = 0;

        const headers = requiredHeaders || {};
        Object.keys(headers).forEach((key) => {
          xhr.setRequestHeader(key, headers[key]);
        });

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && typeof onProgress === 'function') {
            const pct = Math.round((evt.loaded / evt.total) * 100);
            onProgress(pct);
          }
        };

        xhr.onload = () => {
          if (xhr.status === 200 || xhr.status === 201) {
            resolve();
          } else {
            const azureDetail = extractAzureXmlError(xhr.responseText);
            const err = new Error(
              azureDetail
                ? `Azure upload failed (HTTP ${xhr.status} — ${azureDetail}).`
                : `Direct Azure upload failed (HTTP ${xhr.status}). Verify Azure CORS allows PUT from this origin.`
            );
            err.status = xhr.status;
            reject(err);
          }
        };

        xhr.onerror = () => {
          const err = new Error(
            'Direct upload to Azure was blocked (network or CORS error). Check Azure Blob CORS rules for PUT.'
          );
          err.isNetworkOrCors = true;
          reject(err);
        };

        xhr.onabort = () => {
          reject(new Error('Upload was cancelled before completing.'));
        };

        xhr.send(file);
      });
    },
  };

  global.AudioPlayerApi = Api;
})(window);
