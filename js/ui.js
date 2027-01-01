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
      posts: document.getElementById('posts-view'),
      player: document.getElementById('player-view'),
    };
    Object.keys(map).forEach((key) => {
      if (map[key]) {
        map[key].classList.toggle('hidden', key !== stateName);
      }
    });
  }

  function renderPostsGrid(recordings, onSelect) {
    const grid = document.getElementById('posts-grid');
    const countEl = document.getElementById('posts-count');
    grid.textContent = '';

    countEl.textContent =
      recordings.length === 1 ? '1 post' : `${recordings.length} posts`;

    recordings.forEach((rec, index) => {
      const isPicture = rec.postType === 'picture';
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'post-card-btn';

      const coverWrap = document.createElement('div');
      coverWrap.className = 'post-card-cover';

      const thumbUrl = isPicture ? rec.pictureUrl || rec.coverUrl : rec.coverUrl;
      if (thumbUrl) {
        const img = document.createElement('img');
        img.src = thumbUrl;
        img.alt = `${rec.title || 'Post'} preview`;
        img.loading = 'lazy';
        img.onerror = () => {
          coverWrap.textContent = '';
          const mono = document.createElement('span');
          mono.className = 'post-card-monogram';
          mono.textContent = 'RKD';
          coverWrap.appendChild(mono);
        };
        coverWrap.appendChild(img);
      } else {
        const mono = document.createElement('span');
        mono.className = 'post-card-monogram';
        mono.textContent = 'RKD';
        coverWrap.appendChild(mono);
      }

      const body = document.createElement('div');
      body.className = 'post-card-body';

      const meta = document.createElement('div');
      meta.className = 'post-card-meta';

      const dateSpan = document.createElement('span');
      dateSpan.textContent = formatDate(rec.createdAt) || (isPicture ? 'Picture' : 'Audio');

      const rightMeta = document.createElement('span');
      if (isPicture) {
        rightMeta.textContent = 'Picture';
      } else {
        const metaParts = ['Audio'];
        if (rec.duration > 0) metaParts.push(formatTime(rec.duration));
        if (rec.subtitleAvailable) metaParts.push('Subtitles');
        rightMeta.textContent = metaParts.join(' · ');
      }

      meta.appendChild(dateSpan);
      meta.appendChild(rightMeta);

      const title = document.createElement('h2');
      title.className = 'post-card-title';
      title.textContent = rec.title || 'Untitled Post';

      body.appendChild(meta);
      body.appendChild(title);

      if (rec.description) {
        const desc = document.createElement('p');
        desc.className = 'post-card-desc';
        desc.textContent = rec.description;
        body.appendChild(desc);
      }

      const cta = document.createElement('span');
      cta.className = 'post-card-cta';
      cta.textContent = isPicture ? 'View post' : 'Listen now';
      body.appendChild(cta);

      btn.appendChild(coverWrap);
      btn.appendChild(body);
      btn.addEventListener('click', () => onSelect(index));

      li.appendChild(btn);
      grid.appendChild(li);
    });
  }

  function renderRecordingHeader(recording, index, total) {
    const isPicture = recording.postType === 'picture';
    const audioStage = document.getElementById('audio-post-stage');
    const pictureStage = document.getElementById('picture-post-stage');
    const shortcutsHint = document.getElementById('shortcuts-hint');
    const posLabel = document.getElementById('player-position-label');

    if (posLabel && total > 0) {
      posLabel.textContent = `Post ${index + 1} of ${total}`;
    }

    audioStage.classList.toggle('hidden', isPicture);
    pictureStage.classList.toggle('hidden', !isPicture);
    if (shortcutsHint) {
      shortcutsHint.classList.toggle('hidden', isPicture);
    }

    const downloadBtn = document.getElementById('download-btn');
    if (downloadBtn) {
      if (isPicture) {
        downloadBtn.classList.add('hidden');
        downloadBtn.setAttribute('href', '#');
      } else {
        downloadBtn.setAttribute(
          'href',
          `/api/audio?id=${encodeURIComponent(recording.recordingId)}&download=1`
        );
        downloadBtn.classList.remove('hidden');
      }
    }

    const formatted = formatDate(recording.createdAt);

    if (isPicture) {
      const img = document.getElementById('picture-post-image');
      const titleEl = document.getElementById('picture-post-title');
      const descEl = document.getElementById('picture-post-description');
      const dateEl = document.getElementById('picture-post-date');

      img.src = recording.pictureUrl || recording.coverUrl || '';
      img.alt = recording.title || 'Picture post';
      titleEl.textContent = recording.title || 'Untitled Picture';
      descEl.textContent = recording.description || '';
      descEl.classList.toggle('hidden', !recording.description);
      dateEl.textContent = formatted ? `Published ${formatted}` : 'Published';
      return;
    }

    const titleEl = document.getElementById('recording-title');
    const descEl = document.getElementById('recording-description');
    const dateEl = document.getElementById('recording-date');
    const coverImg = document.getElementById('cover-image');
    const coverPlaceholder = document.getElementById('cover-placeholder');

    titleEl.textContent = recording.title || 'Untitled Post';
    descEl.textContent = recording.description || '';
    descEl.classList.toggle('hidden', !recording.description);
    dateEl.textContent = formatted ? `Published ${formatted}` : 'Published';

    if (recording.coverUrl) {
      coverImg.src = recording.coverUrl;
      coverImg.alt = `${recording.title || 'Post'} cover art`;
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

  function renderComments(comments) {
    const listEl = document.getElementById('comments-list');
    const emptyEl = document.getElementById('comments-empty');
    const countEl = document.getElementById('comments-count');

    listEl.textContent = '';

    if (!comments || comments.length === 0) {
      emptyEl.classList.remove('hidden');
      countEl.textContent = '0 comments';
      return;
    }

    emptyEl.classList.add('hidden');
    countEl.textContent = comments.length === 1 ? '1 comment' : `${comments.length} comments`;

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
    renderPostsGrid,
    renderRecordingHeader,
    renderComments,
  };
})(window);
