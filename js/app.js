(function (global) {
  'use strict';

  const api = global.AudioPlayerApi;
  const ui = global.AudioPlayerUI;

  const state = {
    recordings: [],
    activeIndex: -1,
    features: {
      enableComments: true,
      enableLikes: true,
    },
    commentsLoadedFor: null,
  };

  let player = null;

  function getActiveRecording() {
    if (state.activeIndex < 0 || state.activeIndex >= state.recordings.length) {
      return null;
    }
    return state.recordings[state.activeIndex];
  }

  async function selectRecording(index, { autoplay = false } = {}) {
    if (index < 0 || index >= state.recordings.length) return;
    state.activeIndex = index;
    const recording = state.recordings[index];

    ui.renderRecordingHeader(recording);
    ui.renderRecordingsList(state.recordings, recording.recordingId, (idx) => {
      selectRecording(idx, { autoplay: true });
    });

    player.setNavigationState({
      canPrev: index > 0,
      canNext: index < state.recordings.length - 1,
    });

    await player.loadRecording(recording, { autoplay });

    if (state.features.enableLikes) {
      loadLikes(recording.recordingId);
    }
    if (state.features.enableComments) {
      loadComments(recording.recordingId);
    }
  }

  async function loadLikes(recordingId) {
    const likeBtn = document.getElementById('like-btn');
    const likeCount = document.getElementById('like-count');
    const likeLabel = document.getElementById('like-label');
    const likeFeedback = document.getElementById('like-feedback');

    likeFeedback.textContent = '';
    likeBtn.disabled = true;

    try {
      const data = await api.fetchLikes(recordingId);
      const active = getActiveRecording();
      if (!active || active.recordingId !== recordingId) return;

      likeCount.textContent = String(data.count || 0);
      likeBtn.setAttribute('aria-pressed', String(Boolean(data.liked)));
      likeLabel.textContent = data.liked ? 'Liked' : 'Like';
      likeBtn.disabled = Boolean(data.liked);
    } catch (_) {
      likeBtn.disabled = false;
    }
  }

  async function handleLikeClick() {
    const active = getActiveRecording();
    if (!active) return;

    const likeBtn = document.getElementById('like-btn');
    const likeCount = document.getElementById('like-count');
    const likeLabel = document.getElementById('like-label');
    const likeFeedback = document.getElementById('like-feedback');

    likeBtn.disabled = true;
    likeFeedback.textContent = '';

    try {
      const data = await api.submitLike(active.recordingId);
      likeCount.textContent = String(data.count || 0);
      likeBtn.setAttribute('aria-pressed', 'true');
      likeLabel.textContent = 'Liked';
      likeFeedback.textContent = data.alreadyLiked ? 'Already liked' : 'Thank you';
    } catch (err) {
      likeBtn.disabled = false;
      likeFeedback.textContent = err.message || 'Could not save like.';
    }
  }

  async function loadComments(recordingId) {
    const loadingEl = document.getElementById('comments-loading');
    const errorEl = document.getElementById('comments-error');
    const emptyEl = document.getElementById('comments-empty');
    const listEl = document.getElementById('comments-list');

    loadingEl.classList.remove('hidden');
    errorEl.classList.add('hidden');
    emptyEl.classList.add('hidden');
    listEl.textContent = '';

    try {
      const data = await api.fetchComments(recordingId);
      const active = getActiveRecording();
      if (!active || active.recordingId !== recordingId) return;

      loadingEl.classList.add('hidden');
      ui.renderComments(data.comments || []);
    } catch (_) {
      loadingEl.classList.add('hidden');
      errorEl.classList.remove('hidden');
    }
  }

  async function handleCommentSubmit(evt) {
    evt.preventDefault();
    const active = getActiveRecording();
    if (!active) return;

    const nameInput = document.getElementById('comment-name');
    const textInput = document.getElementById('comment-text');
    const hpInput = document.getElementById('comment-website');
    const feedback = document.getElementById('comment-form-feedback');
    const submitBtn = document.getElementById('comment-submit-btn');

    const displayName = nameInput.value.trim();
    const text = textInput.value.trim();

    feedback.className = 'form-feedback';
    if (displayName.length < 2 || displayName.length > 60) {
      feedback.textContent = 'Please enter a display name between 2 and 60 characters.';
      feedback.classList.add('form-feedback-error');
      nameInput.focus();
      return;
    }
    if (text.length < 2 || text.length > 1000) {
      feedback.textContent = 'Please enter a comment between 2 and 1000 characters.';
      feedback.classList.add('form-feedback-error');
      textInput.focus();
      return;
    }

    submitBtn.disabled = true;
    feedback.textContent = 'Posting comment...';

    try {
      await api.submitComment({
        recordingId: active.recordingId,
        displayName,
        text,
        website: hpInput.value,
      });

      textInput.value = '';
      updateCommentCharCount();
      feedback.textContent = 'Your comment has been posted.';
      feedback.classList.add('form-feedback-success');
      await loadComments(active.recordingId);
    } catch (err) {
      feedback.textContent = err.message || 'Could not post comment.';
      feedback.classList.add('form-feedback-error');
    } finally {
      submitBtn.disabled = false;
    }
  }

  function updateCommentCharCount() {
    const textInput = document.getElementById('comment-text');
    const countEl = document.getElementById('comment-char-count');
    if (textInput && countEl) {
      countEl.textContent = `${textInput.value.length} / 1000`;
    }
  }

  async function initApp() {
    ui.showOnlyGlobalState('loading');

    try {
      const data = await api.fetchSongs();
      state.recordings = data.recordings || [];
      state.features = Object.assign(
        { enableComments: true, enableLikes: true },
        data.features || {}
      );

      document
        .getElementById('like-control-wrapper')
        .classList.toggle('hidden', !state.features.enableLikes);
      document
        .getElementById('comments-section')
        .classList.toggle('hidden', !state.features.enableComments);
      document
        .getElementById('nav-comments-link')
        .classList.toggle('hidden', !state.features.enableComments);

      if (state.recordings.length === 0) {
        ui.showOnlyGlobalState('empty');
        return;
      }

      ui.showOnlyGlobalState('workspace');
      await selectRecording(0, { autoplay: false });
    } catch (err) {
      const msgEl = document.getElementById('app-error-message');
      msgEl.textContent = err.message || 'Could not load recordings.';
      ui.showOnlyGlobalState('error');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    player = new global.AudioPlayerController({
      api,
      ui,
      onNavigate: (delta) => {
        const nextIndex = state.activeIndex + delta;
        if (nextIndex >= 0 && nextIndex < state.recordings.length) {
          selectRecording(nextIndex, { autoplay: true });
        }
      },
    });

    document.getElementById('app-retry-btn').addEventListener('click', initApp);
    document.getElementById('like-btn').addEventListener('click', handleLikeClick);
    document.getElementById('comment-form').addEventListener('submit', handleCommentSubmit);
    document.getElementById('comment-text').addEventListener('input', updateCommentCharCount);

    initApp();
  });
})(window);
