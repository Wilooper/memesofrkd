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

  function setPostTypeMode(nextType, { clearOpposite = true } = {}) {
    const postType = nextType === 'picture' ? 'picture' : 'audio';
    const isPicture = postType === 'picture';

    const selectEl = document.getElementById('rec-post-type');
    if (selectEl.value !== postType) {
      selectEl.value = postType;
    }

    const audioTab = document.getElementById('tab-post-audio');
    const picTab = document.getElementById('tab-post-picture');
    audioTab.classList.toggle('is-active', !isPicture);
    audioTab.setAttribute('aria-selected', String(!isPicture));
    picTab.classList.toggle('is-active', isPicture);
    picTab.setAttribute('aria-selected', String(isPicture));

    document.getElementById('audio-upload-panel').classList.toggle('hidden', isPicture);
    document.getElementById('picture-upload-panel').classList.toggle('hidden', !isPicture);
    document.getElementById('audio-fields-group').classList.toggle('hidden', isPicture);
    document.getElementById('picture-fields-group').classList.toggle('hidden', !isPicture);

    // Strictly disable and clear opposite type's inputs so audio+cover and picture can never mix
    const audioInput = document.getElementById('upload-audio-input');
    const coverInput = document.getElementById('upload-cover-input');
    const subInput = document.getElementById('upload-subtitle-input');
    const picInput = document.getElementById('upload-picture-input');

    audioInput.disabled = isPicture;
    coverInput.disabled = isPicture;
    subInput.disabled = isPicture;
    picInput.disabled = !isPicture;

    if (clearOpposite) {
      if (isPicture) {
        audioInput.value = '';
        coverInput.value = '';
        subInput.value = '';
        document.getElementById('rec-audio-blob').value = '';
        document.getElementById('rec-cover-blob').value = '';
        document.getElementById('rec-duration').value = '0';
        document.getElementById('upload-audio-status').textContent = '';
        document.getElementById('upload-cover-status').textContent = '';
        document.getElementById('upload-subtitle-status').textContent = '';
      } else {
        picInput.value = '';
        document.getElementById('rec-picture-blob').value = '';
        document.getElementById('upload-picture-status').textContent = '';
    document.getElementById('upload-bundle-status').textContent = '';
      }
    }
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

  const MAX_SERVER_FALLBACK_BYTES = 4 * 1024 * 1024;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function handleDirectUpload(mediaType, inputId, statusId, targetFieldId) {
    const postType = document.getElementById('rec-post-type').value;

    // Enforce strict separation between Audio Post and Picture Post
    if (postType === 'audio' && mediaType === 'picture') {
      showNotice('Cannot upload a picture post inside an Audio Post. Switch to Picture Post first.', true);
      return null;
    }
    if (postType === 'picture' && mediaType !== 'picture') {
      showNotice('Picture Posts cannot include audio, covers, or subtitles. Switch to Audio Post first.', true);
      return null;
    }

    const input = document.getElementById(inputId);
    const statusEl = document.getElementById(statusId);
    const file = input.files && input.files[0];

    statusEl.classList.remove('form-feedback-error');

    if (!file) {
      statusEl.textContent = 'Select a file first.';
      return null;
    }

    // If uploading a cover or subtitle while an audio file is selected (not yet uploaded),
    // upload and verify the audio file first so the cover/subtitle links to its exact Azure blob.
    let linkedAudioBlob = document.getElementById('rec-audio-blob').value.trim();
    if ((mediaType === 'cover' || mediaType === 'subtitle') && !linkedAudioBlob) {
      const pendingAudioInput = document.getElementById('upload-audio-input');
      if (pendingAudioInput.files && pendingAudioInput.files[0]) {
        const audioResult = await handleDirectUpload(
          'audio',
          'upload-audio-input',
          'upload-audio-status',
          'rec-audio-blob'
        );
        if (!audioResult) {
          statusEl.textContent = 'Audio upload did not complete, so cover was not uploaded.';
          statusEl.classList.add('form-feedback-error');
          return null;
        }
        linkedAudioBlob = audioResult.blobName;
      }
    }

    const editId = document.getElementById('rec-edit-id').value.trim();
    statusEl.textContent = 'Requesting Azure upload access...';

    try {
      let verifiedData = null;
      let targetContainer = '';

      try {
        const tokenData = await api.adminRequestUploadUrl({
          mediaType,
          postType,
          linkedAudioBlob: mediaType === 'cover' || mediaType === 'subtitle' ? linkedAudioBlob : undefined,
          fileName: file.name,
          fileSize: file.size,
        });
        targetContainer = tokenData.container;

        statusEl.textContent = 'Uploading to Azure 0%...';
        await api.uploadFileDirectToAzure(
          tokenData.uploadUrl,
          file,
          tokenData.requiredHeaders,
          (pct) => {
            statusEl.textContent = `Uploading to Azure ${pct}%...`;
          }
        );

        // Mandatory server-side verification: confirm the file genuinely exists in Azure (> 0 bytes)
        // and link audio <-> cover metadata in Azure BEFORE showing "Uploaded"
        statusEl.textContent = 'Verifying file in Azure...';
        verifiedData = await api.adminVerifyUpload({
          mediaType,
          postType,
          blobName: tokenData.blobName,
          linkedAudioBlob: mediaType === 'cover' || mediaType === 'subtitle' ? linkedAudioBlob : undefined,
          postId: editId || undefined,
        });
      } catch (directErr) {
        // Automatic server-to-Azure fallback for small files (<= 4 MB) if browser CORS/network blocks direct PUT
        if (file.size <= MAX_SERVER_FALLBACK_BYTES && (directErr.isNetworkOrCors || directErr.status === 0 || directErr.status === 403)) {
          statusEl.textContent = 'Retrying upload via server to Azure...';
          verifiedData = await api.adminUploadViaServer({
            mediaType,
            file,
            postType,
            linkedAudioBlob: mediaType === 'cover' || mediaType === 'subtitle' ? linkedAudioBlob : undefined,
            postId: editId || undefined,
            onProgress: (pct) => {
              statusEl.textContent = `Uploading via server ${pct}%...`;
            },
          });
          targetContainer = verifiedData.container;
        } else {
          throw directErr;
        }
      }

      if (!verifiedData || !verifiedData.verified || !verifiedData.blobName) {
        throw new Error('Azure did not confirm the uploaded file. Please try again.');
      }

      const sizeText = verifiedData.size ? ` (${formatBytes(verifiedData.size)})` : '';
      statusEl.textContent =
        mediaType === 'cover' && verifiedData.linked
          ? `Uploaded, verified & linked in Azure: ${verifiedData.blobName}${sizeText}`
          : `Uploaded & verified in Azure: ${verifiedData.blobName}${sizeText}`;

      if (targetFieldId) {
        document.getElementById(targetFieldId).value = verifiedData.blobName;
      }

      if (mediaType === 'audio') {
        const durationSec = await detectAudioDuration(file);
        if (durationSec > 0) {
          document.getElementById('rec-duration').value = String(durationSec);
        }
      }

      input.value = '';
      showNotice(
        `Verified ${verifiedData.blobName}${sizeText} in Azure container (${targetContainer || verifiedData.container}).`
      );
      return verifiedData;
    } catch (err) {
      statusEl.textContent = err.message || 'Upload to Azure failed.';
      statusEl.classList.add('form-feedback-error');
      showNotice(err.message || 'Upload to Azure failed.', true);
      return null;
    }
  }

  async function handleAudioBundleUpload() {
    const bundleStatus = document.getElementById('upload-bundle-status');
    const audioInput = document.getElementById('upload-audio-input');
    const coverInput = document.getElementById('upload-cover-input');
    const subInput = document.getElementById('upload-subtitle-input');
    const hasAudioFile = Boolean(audioInput.files && audioInput.files[0]);
    const hasCoverFile = Boolean(coverInput.files && coverInput.files[0]);
    const hasSubFile = Boolean(subInput.files && subInput.files[0]);

    bundleStatus.classList.remove('form-feedback-error');

    if (!hasAudioFile && !hasCoverFile && !hasSubFile) {
      bundleStatus.textContent = 'Select an audio file (and optional cover) first.';
      return;
    }

    bundleStatus.textContent = 'Uploading to Azure...';

    if (hasAudioFile) {
      const audioRes = await handleDirectUpload(
        'audio',
        'upload-audio-input',
        'upload-audio-status',
        'rec-audio-blob'
      );
      if (!audioRes) {
        bundleStatus.textContent = 'Audio upload failed. Cover was not uploaded.';
        bundleStatus.classList.add('form-feedback-error');
        return;
      }
    }

    if (hasCoverFile) {
      const coverRes = await handleDirectUpload(
        'cover',
        'upload-cover-input',
        'upload-cover-status',
        'rec-cover-blob'
      );
      if (!coverRes) {
        bundleStatus.textContent = 'Cover upload failed.';
        bundleStatus.classList.add('form-feedback-error');
        return;
      }
    }

    if (hasSubFile) {
      const subRes = await handleDirectUpload(
        'subtitle',
        'upload-subtitle-input',
        'upload-subtitle-status',
        null
      );
      if (!subRes) {
        bundleStatus.textContent = 'Subtitle upload failed.';
        bundleStatus.classList.add('form-feedback-error');
        return;
      }
    }

    bundleStatus.textContent = 'Uploaded, verified & linked in Azure. Click Save post to publish.';
  }

  function resetRecordingForm() {
    document.getElementById('rec-edit-id').value = '';
    document.getElementById('rec-title').value = '';
    document.getElementById('rec-description').value = '';
    document.getElementById('rec-audio-blob').value = '';
    document.getElementById('rec-cover-blob').value = '';
    document.getElementById('rec-picture-blob').value = '';
    document.getElementById('rec-duration').value = '0';
    document.getElementById('rec-status').value = 'published';
    document.getElementById('upload-audio-input').value = '';
    document.getElementById('upload-cover-input').value = '';
    document.getElementById('upload-subtitle-input').value = '';
    document.getElementById('upload-picture-input').value = '';
    document.getElementById('upload-audio-status').textContent = '';
    document.getElementById('upload-cover-status').textContent = '';
    document.getElementById('upload-subtitle-status').textContent = '';
    document.getElementById('upload-picture-status').textContent = '';
    document.getElementById('upload-bundle-status').textContent = '';
    document.getElementById('editor-heading').textContent = 'Create Post';
    document.getElementById('rec-save-btn').textContent = 'Save post';
    document.getElementById('recording-form-feedback').textContent = '';

    document.getElementById('rec-post-type').disabled = false;
    document.getElementById('tab-post-audio').disabled = false;
    document.getElementById('tab-post-picture').disabled = false;

    setPostTypeMode('audio', { clearOpposite: false });
  }

  function populateFormForEdit(rec) {
    const isPicture = rec.postType === 'picture';
    const postId = rec.postId || rec.recordingId;

    document.getElementById('rec-edit-id').value = postId;
    document.getElementById('rec-title').value = rec.title || '';
    document.getElementById('rec-description').value = rec.description || '';
    document.getElementById('rec-audio-blob').value = isPicture ? '' : rec.audioBlobName || '';
    document.getElementById('rec-cover-blob').value = isPicture ? '' : rec.coverBlobName || '';
    document.getElementById('rec-picture-blob').value = isPicture ? rec.pictureBlobName || '' : '';
    document.getElementById('rec-duration').value = String(isPicture ? 0 : rec.duration || 0);
    document.getElementById('rec-status').value = rec.status || 'draft';
    document.getElementById('editor-heading').textContent = `Edit Post: ${rec.title} (${postId})`;
    document.getElementById('rec-save-btn').textContent = 'Update post';

    setPostTypeMode(isPicture ? 'picture' : 'audio', { clearOpposite: false });

    // Lock post type while editing an existing post so media types never get mixed
    document.getElementById('rec-post-type').disabled = true;
    document.getElementById('tab-post-audio').disabled = true;
    document.getElementById('tab-post-picture').disabled = true;

    document.getElementById('recording-editor-section').scrollIntoView({ behavior: 'smooth' });
  }

  async function previewRecording(rec) {
    const previewSection = document.getElementById('admin-preview-section');
    const previewTitle = document.getElementById('preview-title');
    const previewAudio = document.getElementById('admin-preview-audio');

    try {
      const audioData = await api.fetchAudioUrl(rec.postId || rec.recordingId);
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
      const postId = rec.postId || rec.recordingId;
      const tr = document.createElement('tr');

      const tdTitle = document.createElement('td');
      const titleMain = document.createElement('div');
      titleMain.className = 'table-post-title';
      titleMain.textContent = rec.title;
      const idSub = document.createElement('div');
      idSub.className = 'table-post-id';
      idSub.textContent = `ID: ${postId}`;
      tdTitle.appendChild(titleMain);
      tdTitle.appendChild(idSub);

      const tdType = document.createElement('td');
      const typePill = document.createElement('span');
      typePill.className = 'pill ' + (isPicture ? 'pill-peach' : 'pill-rose');
      typePill.textContent = isPicture ? 'Picture' : 'Audio';
      tdType.appendChild(typePill);

      const tdMedia = document.createElement('td');
      const primaryMedia = document.createElement('div');
      primaryMedia.textContent = isPicture ? rec.pictureBlobName || '' : rec.audioBlobName || '';
      tdMedia.appendChild(primaryMedia);
      if (!isPicture) {
        const coverMeta = document.createElement('div');
        coverMeta.className = 'table-post-id';
        coverMeta.textContent = rec.coverBlobName
          ? `Cover: ${rec.coverBlobName}`
          : 'Cover: none';
        tdMedia.appendChild(coverMeta);
      }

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
          await api.adminUpdateRecording({ postId, recordingId: postId, status: nextStatus });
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
        if (!global.confirm(`Permanently delete "${rec.title}" (${postId})? This removes the post from MongoDB, deletes its media files from Azure Blob Storage, and removes all its comments and likes.`)) {
          return;
        }
        try {
          const result = await api.adminDeleteRecording(postId);
          const removedCount = Array.isArray(result.deletedBlobs) ? result.deletedBlobs.length : 0;
          const previewAudio = document.getElementById('admin-preview-audio');
          if (previewAudio && !previewAudio.paused) {
            previewAudio.pause();
          }
          document.getElementById('admin-preview-section').classList.add('hidden');
          showNotice(`Deleted "${rec.title}" from MongoDB and removed ${removedCount} file(s) from Azure Blob Storage.`);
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

      const postId = cmt.postId || cmt.recordingId;
      const postLabel = cmt.postTitle && cmt.postTitle !== postId
        ? `${cmt.postTitle} [${postId}]`
        : postId;

      const author = document.createElement('span');
      author.className = 'comment-author';
      author.textContent = `${cmt.displayName} — ${postLabel}`;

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
    const title = document.getElementById('rec-title').value.trim();

    feedback.className = 'form-feedback';
    if (!title) {
      feedback.textContent = 'Title is required.';
      feedback.classList.add('form-feedback-error');
      return;
    }

    saveBtn.disabled = true;

    try {
      // Auto-upload any selected files in the active post type before saving
      if (postType === 'picture') {
        const picInput = document.getElementById('upload-picture-input');
        if (picInput.files && picInput.files[0]) {
          feedback.textContent = 'Uploading picture to Azure...';
          const picRes = await handleDirectUpload(
            'picture',
            'upload-picture-input',
            'upload-picture-status',
            'rec-picture-blob'
          );
          if (!picRes) {
            throw new Error('Picture upload failed.');
          }
        }
      } else {
        const audioInput = document.getElementById('upload-audio-input');
        if (audioInput.files && audioInput.files[0]) {
          feedback.textContent = 'Uploading audio to Azure...';
          const audioRes = await handleDirectUpload(
            'audio',
            'upload-audio-input',
            'upload-audio-status',
            'rec-audio-blob'
          );
          if (!audioRes) {
            throw new Error('Audio upload failed.');
          }
        }

        const coverInput = document.getElementById('upload-cover-input');
        if (coverInput.files && coverInput.files[0]) {
          feedback.textContent = 'Uploading linked cover to Azure...';
          const coverRes = await handleDirectUpload(
            'cover',
            'upload-cover-input',
            'upload-cover-status',
            'rec-cover-blob'
          );
          if (!coverRes) {
            throw new Error('Cover upload failed.');
          }
        }

        const subInput = document.getElementById('upload-subtitle-input');
        if (subInput.files && subInput.files[0]) {
          feedback.textContent = 'Uploading subtitle to Azure...';
          const subRes = await handleDirectUpload(
            'subtitle',
            'upload-subtitle-input',
            'upload-subtitle-status',
            null
          );
          if (!subRes) {
            throw new Error('Subtitle upload failed.');
          }
        }
      }

      const payload = {
        postType,
        title,
        description: document.getElementById('rec-description').value.trim(),
        status: document.getElementById('rec-status').value,
      };

      if (postType === 'picture') {
        payload.pictureBlobName = document.getElementById('rec-picture-blob').value.trim();
        if (!payload.pictureBlobName) {
          throw new Error('Select or enter a picture file for a Picture Post.');
        }
      } else {
        payload.audioBlobName = document.getElementById('rec-audio-blob').value.trim();
        payload.coverBlobName = document.getElementById('rec-cover-blob').value.trim();
        payload.duration = Number(document.getElementById('rec-duration').value || 0);
        if (!payload.audioBlobName) {
          throw new Error('Select or enter an audio file for an Audio Post.');
        }
      }

      feedback.textContent = 'Saving post and linking metadata...';

      if (editId) {
        payload.postId = editId;
        payload.recordingId = editId;
        const result = await api.adminUpdateRecording(payload);
        const savedId = (result.recording && result.recording.postId) || editId;
        showNotice(`Updated "${payload.title}" (ID: ${savedId}).`);
      } else {
        const result = await api.adminCreateRecording(payload);
        const savedId = (result.recording && result.recording.postId) || '';
        showNotice(`Created "${payload.title}"${savedId ? ` (ID: ${savedId})` : ''}.`);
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

    document.getElementById('rec-post-type').addEventListener('change', (evt) => {
      setPostTypeMode(evt.target.value, { clearOpposite: true });
    });
    document.getElementById('tab-post-audio').addEventListener('click', () => {
      if (!document.getElementById('tab-post-audio').disabled) {
        setPostTypeMode('audio', { clearOpposite: true });
      }
    });
    document.getElementById('tab-post-picture').addEventListener('click', () => {
      if (!document.getElementById('tab-post-picture').disabled) {
        setPostTypeMode('picture', { clearOpposite: true });
      }
    });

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
    document.getElementById('upload-audio-bundle-btn').addEventListener('click', handleAudioBundleUpload);
    document.getElementById('upload-subtitle-btn').addEventListener('click', () => {
      handleDirectUpload('subtitle', 'upload-subtitle-input', 'upload-subtitle-status', null);
    });

    setPostTypeMode('audio', { clearOpposite: false });
    initAdmin();
  });
})(window);
