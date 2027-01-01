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
      const body = { mediaType, fileName, fileSize };
      if (postType) body.postType = postType;
      if (linkedAudioBlob) body.linkedAudioBlob = linkedAudioBlob;
      return requestJson('/api/admin/upload', {
        method: 'POST',
        body,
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
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            reject(
              new Error(
                `Direct upload failed (HTTP ${xhr.status}). Verify Azure CORS rules allow PUT from this origin.`
              )
            );
          }
        };

        xhr.onerror = () => {
          reject(new Error('Network error during direct upload to Azure Blob Storage.'));
        };

        xhr.send(file);
      });
    },
  };

  global.AudioPlayerApi = Api;
})(window);
