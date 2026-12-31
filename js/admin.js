(function (global) {
  'use strict';

  const api = global.AudioPlayerApi;

  const state = {
    recordings: [],
    comments: [],
    username: null,
  };

  function showAdminView(view) {
    const map = {
      checking: document.getElementById('admin-checking'),
      login: document.getElementById('admin-login-section'),
      dashboard: document.getElementById('admin-dashboard'),
    };
    Object.keys(map).forEach((key) => {
      if (map[key]) map[key].classList.toggle('hidden', key !== view);
    });

    const isAuthed = view === 'dashboard';
    document.getElementById('admin-logout-btn').classList.toggle('hidden', !isAuthed);
    const badge = document.getElementById('admin-user-badge');
    badge.classList.toggle('hidden', !isAuthed);
    if (isAuthed && state.username) {
      badge.textContent = `Signed in as ${state.username}`;
    }
  }

  function showNotice(message, isError = false) {
    const notice = document.getElementById('admin-notice');
    notice.textContent = message;
    notice.classList.toggle('is-error', isError);
    notice.classList.remove('hidden');
  }

  function hideNotice() {
    document.getElementById('admin-notice').classList.add('hidden');
  }

  function syncPostTypeFields() {
    const postType = document.getElementById('rec-post-type').value;
    const isPicture = postType === 'picture';
    document.getElementById('audio-fields-group').classList.toggle('hidden', isPicture);
    document.getElementById('picture-fields-group').classList.toggle('hidden', !isPicture);
  }

  function detectAudioDuration(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        const dur = Number.isFinite(audio.duration) ? Math.round(audio.duration) : 0;
        URL.revokeObjectURL(url);
        resolve(dur);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(0);
      };
      audio.src = url;
    });
  }

  async function handleDirectUpload(mediaType, inputId, statusId, targetFieldId) {
    const input = document.getElementById(inputId);
    const statusEl = document.getElementById(statusId);
    const file = input.files && input.files[0];

    if (!file) {
      statusEl.textContent = 'Select a file first.';
      return;
    }

    statusEl.textContent = 'Requesting upload access...';
    try {
      const tokenData = await api.adminRequestUploadUrl({
        mediaType,
        fileName: file.name,
        fileSize: file.size,
      });

      statusEl.textContent = 'Uploading 0%...';
      await api.uploadFileDirectToAzure(
        tokenData.uploadUrl,
        file,
        tokenData.requiredHeaders,
        (pct) => {
          statusEl.textContent = `Uploading ${pct}%...`;
        }
      );

      statusEl.textContent = `Uploaded: ${tokenData.blobName}`;
      if (targetFieldId) {
        document.getElementById(targetFieldId).value = tokenData.blobName;
      }

      if (mediaType === 'picture') {
        document.getElementById('rec-post-type').value = 'picture';
        syncPostTypeFields();
      } else if (mediaType === 'audio') {
        document.getElementById('rec-post-type').value = 'audio';
        syncPostTypeFields();
        const durationSec = await detectAudioDuration(file);
        if (durationSec > 0) {
          document.getElementById('rec-duration').value = String(durationSec);
        }
      }

      input.value = '';
      showNotice(`Uploaded ${tokenData.blobName} to private Azure container (${tokenData.container}).`);
    } catch (err) {
      statusEl.textContent = err.message || 'Upload failed.';
    }
  }

  function resetRecordingForm() {
    document.getElementById('rec-edit-id').value = '';
    document.getElementById('rec-title').value = '';
    document.getElementById('rec-post-type').value = 'audio';
    document.getElementById('rec-description').value = '';
    document.getElementById('rec-audio-blob').value = '';
    document.getElementById('rec-cover-blob').value = '';
    document.getElementById('rec-picture-blob').value = '';
    document.getElementById('rec-duration').value = '0';
    document.getElementById('rec-status').value = 'published';
    document.getElementById('editor-heading').textContent = 'Create Post';
    document.getElementById('rec-save-btn').textContent = 'Save post';
    document.getElementById('recording-form-feedback').textContent = '';
    syncPostTypeFields();
  }

  function populateFormForEdit(rec) {
    const isPicture = rec.postType === 'picture';
    document.getElementById('rec-edit-id').value = rec.recordingId;
    document.getElementById('rec-title').value = rec.title || '';
    document.getElementById('rec-post-type').value = isPicture ? 'picture' : 'audio';
    document.getElementById('rec-description').value = rec.description || '';
    document.getElementById('rec-audio-blob').value = rec.audioBlobName || '';
    document.getElementById('rec-cover-blob').value = rec.coverBlobName || '';
    document.getElementById('rec-picture-blob').value = rec.pictureBlobName || '';
    document.getElementById('rec-duration').value = String(rec.duration || 0);
    document.getElementById('rec-status').value = rec.status || 'draft';
    document.getElementById('editor-heading').textContent = `Edit Post: ${rec.title}`;
    document.getElementById('rec-save-btn').textContent = 'Update post';
    syncPostTypeFields();
    document.getElementById('recording-editor-section').scrollIntoView({ behavior: 'smooth' });
  }

  async function previewRecording(rec) {
    const previewSection = document.getElementById('admin-preview-section');
    const previewTitle = document.getElementById('preview-title');
    const previewAudio = document.getElementById('admin-preview-audio');

    try {
      const audioData = await api.fetchAudioUrl(rec.recordingId);
      previewTitle.textContent = `Preview: ${rec.title}`;
      previewAudio.src = audioData.url;
      previewSection.classList.remove('hidden');
      previewAudio.play().catch(() => {});
    } catch (err) {
      showNotice(err.message || 'Could not preview recording.', true);
    }
  }

  function renderRecordingsTable() {
    const tbody = document.getElementById('admin-recordings-tbody');
    const emptyEl = document.getElementById('admin-recordings-empty');
    const countEl = document.getElementById('admin-recordings-count');

    tbody.textContent = '';
    countEl.textContent = `${state.recordings.length} total`;

    if (state.recordings.length === 0) {
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    state.recordings.forEach((rec) => {
      const isPicture = rec.postType === 'picture';
      const tr = document.createElement('tr');

      const tdTitle = document.createElement('td');
      tdTitle.textContent = rec.title;

      const tdType = document.createElement('td');
      const typePill = document.createElement('span');
      typePill.className = 'pill ' + (isPicture ? 'pill-peach' : 'pill-rose');
      typePill.textContent = isPicture ? 'Picture' : 'Audio';
      tdType.appendChild(typePill);

      const tdMedia = document.createElement('td');
      tdMedia.textContent = isPicture ? rec.pictureBlobName || '' : rec.audioBlobName || '';

      const tdSub = document.createElement('td');
      const subPill = document.createElement('span');
      if (isPicture) {
        subPill.className = 'pill pill-muted';
        subPill.textContent = 'Not applicable';
      } else {
        subPill.className = 'pill ' + (rec.subtitleAvailable ? 'pill-lavender' : 'pill-muted');
        subPill.textContent = rec.subtitleAvailable
          ? `Available (${rec.subtitleFilename || '.vtt'})`
          : 'Not found';
      }
      tdSub.appendChild(subPill);

      const tdStatus = document.createElement('td');
      const statusPill = document.createElement('span');
      statusPill.className = 'pill ' + (rec.status === 'published' ? 'pill-blue' : 'pill-peach');
      statusPill.textContent = rec.status === 'published' ? 'Published' : 'Draft';
      tdStatus.appendChild(statusPill);

      const tdActions = document.createElement('td');
      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary btn-sm';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => populateFormForEdit(rec));

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-secondary btn-sm';
      toggleBtn.textContent = rec.status === 'published' ? 'Unpublish' : 'Publish';
      toggleBtn.addEventListener('click', async () => {
        const nextStatus = rec.status === 'published' ? 'draft' : 'published';
        try {
          await api.adminUpdateRecording({ recordingId: rec.recordingId, status: nextStatus });
          showNotice(`Updated "${rec.title}" to ${nextStatus}.`);
          await loadDashboardData();
        } catch (err) {
          showNotice(err.message || 'Status update failed.', true);
        }
      });

      actionsWrap.appendChild(editBtn);
      actionsWrap.appendChild(toggleBtn);

      if (!isPicture) {
        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'btn btn-secondary btn-sm';
        previewBtn.textContent = 'Preview';
        previewBtn.addEventListener('click', () => previewRecording(rec));
        actionsWrap.appendChild(previewBtn);
      }

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn btn-danger btn-sm';
      deleteBtn.textContent = 'Delete';
      deleteBtn.addEventListener('click', async () => {
        if (!global.confirm(`Delete metadata for "${rec.title}"? This also removes its comments and likes.`)) {
          return;
        }
        try {
          await api.adminDeleteRecording(rec.recordingId);
          showNotice(`Deleted "${rec.title}".`);
          await loadDashboardData();
        } catch (err) {
          showNotice(err.message || 'Delete failed.', true);
        }
      });

      actionsWrap.appendChild(deleteBtn);
      tdActions.appendChild(actionsWrap);

      tr.appendChild(tdTitle);
      tr.appendChild(tdType);
      tr.appendChild(tdMedia);
      tr.appendChild(tdSub);
      tr.appendChild(tdStatus);
      tr.appendChild(tdActions);
      tbody.appendChild(tr);
    });
  }

  function renderAdminComments() {
    const listEl = document.getElementById('admin-comments-list');
    const emptyEl = document.getElementById('admin-comments-empty');
    const countEl = document.getElementById('admin-comments-count');

    listEl.textContent = '';
    countEl.textContent = `${state.comments.length} total`;

    if (state.comments.length === 0) {
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    state.comments.forEach((cmt) => {
      const li = document.createElement('li');
      li.className = 'comment-card';

      const header = document.createElement('div');
      header.className = 'comment-header';

      const author = document.createElement('span');
      author.className = 'comment-author';
      author.textContent = `${cmt.displayName} (${cmt.recordingId})`;

      const statusPill = document.createElement('span');
      statusPill.className =
        'pill ' + (cmt.moderationStatus === 'approved' ? 'pill-blue' : 'pill-muted');
      statusPill.textContent = cmt.moderationStatus;

      header.appendChild(author);
      header.appendChild(statusPill);

      const body = document.createElement('p');
      body.className = 'comment-body';
      body.textContent = cmt.text;

      const footer = document.createElement('div');
      footer.className = 'admin-comment-footer';

      const modBtn = document.createElement('button');
      modBtn.type = 'button';
      modBtn.className = 'btn btn-secondary btn-sm';
      const nextStatus = cmt.moderationStatus === 'approved' ? 'hidden' : 'approved';
      modBtn.textContent = nextStatus === 'hidden' ? 'Hide' : 'Approve';
      modBtn.addEventListener('click', async () => {
        try {
          await api.adminModerateComment(cmt.commentId, nextStatus);
          await loadDashboardData();
        } catch (err) {
          showNotice(err.message || 'Moderation update failed.', true);
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        try {
          await api.adminDeleteComment(cmt.commentId);
          await loadDashboardData();
        } catch (err) {
          showNotice(err.message || 'Could not delete comment.', true);
        }
      });

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      actions.appendChild(modBtn);
      actions.appendChild(delBtn);

      footer.appendChild(actions);
      li.appendChild(header);
      li.appendChild(body);
      li.appendChild(footer);
      listEl.appendChild(li);
    });
  }

  async function loadDashboardData({ refreshSubtitles = false } = {}) {
    try {
      const [recData, cmtData] = await Promise.all([
        api.adminListRecordings({ refreshSubtitles }),
        api.adminListComments(),
      ]);
      state.recordings = recData.recordings || [];
      state.comments = cmtData.comments || [];
      renderRecordingsTable();
      renderAdminComments();
    } catch (err) {
      if (err.status === 401) {
        showAdminView('login');
        return;
      }
      showNotice(err.message || 'Failed to load dashboard data.', true);
    }
  }

  async function handleSaveRecording(evt) {
    evt.preventDefault();
    const feedback = document.getElementById('recording-form-feedback');
    const saveBtn = document.getElementById('rec-save-btn');
    const editId = document.getElementById('rec-edit-id').value.trim();
    const postType = document.getElementById('rec-post-type').value;

    const payload = {
      postType,
      title: document.getElementById('rec-title').value.trim(),
      description: document.getElementById('rec-description').value.trim(),
      status: document.getElementById('rec-status').value,
    };

    if (postType === 'picture') {
      payload.pictureBlobName = document.getElementById('rec-picture-blob').value.trim();
    } else {
      payload.audioBlobName = document.getElementById('rec-audio-blob').value.trim();
      payload.coverBlobName = document.getElementById('rec-cover-blob').value.trim();
      payload.duration = Number(document.getElementById('rec-duration').value || 0);
    }

    feedback.className = 'form-feedback';
    if (!payload.title) {
      feedback.textContent = 'Title is required.';
      feedback.classList.add('form-feedback-error');
      return;
    }
    if (postType === 'picture' && !payload.pictureBlobName) {
      feedback.textContent = 'Picture blob filename is required for a Picture Post.';
      feedback.classList.add('form-feedback-error');
      return;
    }
    if (postType === 'audio' && !payload.audioBlobName) {
      feedback.textContent = 'Audio blob filename is required for an Audio Post.';
      feedback.classList.add('form-feedback-error');
      return;
    }

    saveBtn.disabled = true;
    feedback.textContent = 'Saving...';

    try {
      if (editId) {
        payload.recordingId = editId;
        await api.adminUpdateRecording(payload);
        showNotice(`Updated "${payload.title}".`);
      } else {
        await api.adminCreateRecording(payload);
        showNotice(`Created "${payload.title}".`);
      }
      resetRecordingForm();
      await loadDashboardData();
    } catch (err) {
      feedback.textContent = err.message || 'Save failed.';
      feedback.classList.add('form-feedback-error');
    } finally {
      saveBtn.disabled = false;
    }
  }

  async function handleLogin(evt) {
    evt.preventDefault();
    const usernameInput = document.getElementById('login-username');
    const passwordInput = document.getElementById('login-password');
    const errorEl = document.getElementById('login-error');
    const submitBtn = document.getElementById('login-submit-btn');

    errorEl.textContent = '';
    submitBtn.disabled = true;

    try {
      const data = await api.adminLogin(usernameInput.value.trim(), passwordInput.value);
      state.username = data.username;
      passwordInput.value = '';
      showAdminView('dashboard');
      await loadDashboardData();
    } catch (err) {
      errorEl.textContent = err.message || 'Sign in failed.';
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      await api.adminLogout();
    } catch (_) {}
    state.username = null;
    state.recordings = [];
    state.comments = [];
    hideNotice();
    showAdminView('login');
  }

  async function initAdmin() {
    showAdminView('checking');
    try {
      const session = await api.checkAdminSession();
      if (session && session.authenticated) {
        state.username = session.username;
        showAdminView('dashboard');
        await loadDashboardData();
      } else {
        showAdminView('login');
      }
    } catch (_) {
      showAdminView('login');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('admin-login-form').addEventListener('submit', handleLogin);
    document.getElementById('admin-logout-btn').addEventListener('click', handleLogout);
    document.getElementById('recording-form').addEventListener('submit', handleSaveRecording);
    document.getElementById('rec-post-type').addEventListener('change', syncPostTypeFields);
    document.getElementById('editor-reset-btn').addEventListener('click', resetRecordingForm);
    document.getElementById('new-recording-btn').addEventListener('click', () => {
      resetRecordingForm();
      document.getElementById('rec-title').focus();
    });
    document.getElementById('refresh-subtitles-btn').addEventListener('click', () => {
      loadDashboardData({ refreshSubtitles: true });
      showNotice('Refreshed subtitle availability from Azure Blob Storage.');
    });
    document.getElementById('preview-close-btn').addEventListener('click', () => {
      const audio = document.getElementById('admin-preview-audio');
      audio.pause();
      audio.removeAttribute('src');
      document.getElementById('admin-preview-section').classList.add('hidden');
    });

    document.getElementById('upload-audio-btn').addEventListener('click', () => {
      handleDirectUpload('audio', 'upload-audio-input', 'upload-audio-status', 'rec-audio-blob');
    });
    document.getElementById('upload-picture-btn').addEventListener('click', () => {
      handleDirectUpload('picture', 'upload-picture-input', 'upload-picture-status', 'rec-picture-blob');
    });
    document.getElementById('upload-cover-btn').addEventListener('click', () => {
      handleDirectUpload('cover', 'upload-cover-input', 'upload-cover-status', 'rec-cover-blob');
    });
    document.getElementById('upload-subtitle-btn').addEventListener('click', () => {
      handleDirectUpload('subtitle', 'upload-subtitle-input', 'upload-subtitle-status', null);
    });

    syncPostTypeFields();
    initAdmin();
  });
})(window);
