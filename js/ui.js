(function (global) {
  'use strict';

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return '0:00';
    }
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const paddedSecs = String(secs).padStart(2, '0');
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${paddedSecs}`;
    }
    return `${mins}:${paddedSecs}`;
  }

  function formatDate(isoString) {
    if (!isoString) return '';
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  function showOnlyGlobalState(stateName) {
    const map = {
      loading: document.getElementById('app-loading'),
      error: document.getElementById('app-error'),
      empty: document.getElementById('app-empty'),
      workspace: document.getElementById('listening-workspace'),
    };
    Object.keys(map).forEach((key) => {
      if (map[key]) {
        map[key].classList.toggle('hidden', key !== stateName);
      }
    });
  }

  function renderRecordingHeader(recording) {
    const titleEl = document.getElementById('recording-title');
    const descEl = document.getElementById('recording-description');
    const dateEl = document.getElementById('recording-date');
    const coverImg = document.getElementById('cover-image');
    const coverPlaceholder = document.getElementById('cover-placeholder');

    titleEl.textContent = recording.title || 'Untitled Recording';
    descEl.textContent = recording.description || '';
    descEl.classList.toggle('hidden', !recording.description);

    const formatted = formatDate(recording.createdAt);
    dateEl.textContent = formatted ? `Published ${formatted}` : 'Published';

    if (recording.coverUrl) {
      coverImg.src = recording.coverUrl;
      coverImg.alt = `${recording.title || 'Recording'} cover art`;
      coverImg.classList.remove('hidden');
      coverPlaceholder.classList.add('hidden');
      coverImg.onerror = () => {
        coverImg.classList.add('hidden');
        coverPlaceholder.classList.remove('hidden');
      };
    } else {
      coverImg.removeAttribute('src');
      coverImg.classList.add('hidden');
      coverPlaceholder.classList.remove('hidden');
    }
  }

  function renderRecordingsList(recordings, activeId, onSelect) {
    const section = document.getElementById('recordings-section');
    const listEl = document.getElementById('recordings-list');
    const countEl = document.getElementById('recordings-count');

    if (!recordings || recordings.length <= 1) {
      section.classList.add('hidden');
      listEl.textContent = '';
      return;
    }

    section.classList.remove('hidden');
    countEl.textContent = `${recordings.length} recordings`;
    listEl.textContent = '';

    recordings.forEach((rec, index) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recording-item-btn' + (rec.recordingId === activeId ? ' is-active' : '');
      btn.setAttribute('aria-current', rec.recordingId === activeId ? 'true' : 'false');

      const mainWrap = document.createElement('span');
      mainWrap.className = 'recording-item-main';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'recording-item-title';
      titleSpan.textContent = `${index + 1}. ${rec.title}`;

      const subSpan = document.createElement('span');
      subSpan.className = 'recording-item-sub';
      const dateStr = formatDate(rec.createdAt);
      const subParts = [];
      if (dateStr) subParts.push(dateStr);
      if (rec.subtitleAvailable) subParts.push('Subtitles');
      subSpan.textContent = subParts.join(' · ');

      mainWrap.appendChild(titleSpan);
      if (subSpan.textContent) {
        mainWrap.appendChild(subSpan);
      }

      const durSpan = document.createElement('span');
      durSpan.className = 'recording-item-duration';
      durSpan.textContent = rec.duration > 0 ? formatTime(rec.duration) : '';

      btn.appendChild(mainWrap);
      btn.appendChild(durSpan);
      btn.addEventListener('click', () => onSelect(index));

      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }

  /**
   * Renders comments strictly using textContent to prevent XSS.
   */
  function renderComments(comments) {
    const listEl = document.getElementById('comments-list');
    const emptyEl = document.getElementById('comments-empty');
    const countEl = document.getElementById('comments-count');

    listEl.textContent = '';

    if (!comments || comments.length === 0) {
      emptyEl.classList.remove('hidden');
      countEl.textContent = '0 notes';
      return;
    }

    emptyEl.classList.add('hidden');
    countEl.textContent = comments.length === 1 ? '1 note' : `${comments.length} notes`;

    comments.forEach((comment) => {
      const li = document.createElement('li');
      li.className = 'comment-card';

      const header = document.createElement('div');
      header.className = 'comment-header';

      const author = document.createElement('span');
      author.className = 'comment-author';
      author.textContent = comment.displayName || 'Listener';

      const date = document.createElement('span');
      date.className = 'comment-date';
      date.textContent = formatDate(comment.createdAt);

      header.appendChild(author);
      header.appendChild(date);

      const body = document.createElement('p');
      body.className = 'comment-body';
      body.textContent = comment.text || '';

      li.appendChild(header);
      li.appendChild(body);
      listEl.appendChild(li);
    });
  }

  global.AudioPlayerUI = {
    formatTime,
    formatDate,
    showOnlyGlobalState,
    renderRecordingHeader,
    renderRecordingsList,
    renderComments,
  };
})(window);
