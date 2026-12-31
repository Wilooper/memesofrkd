(function (global) {
  'use strict';

  const STORAGE_VOLUME_KEY = 'memesof_rkd_volume';
  const STORAGE_SPEED_KEY = 'memesof_rkd_speed';
  const STORAGE_POSITION_PREFIX = 'memesof_rkd_pos_';

  class AudioPlayerController {
    constructor({ api, ui, onNavigate }) {
      this.api = api;
      this.ui = ui;
      this.onNavigate = onNavigate;

      this.audio = document.getElementById('audio-element');
      this.playPauseBtn = document.getElementById('play-pause-btn');
      this.iconPlay = document.getElementById('icon-play');
      this.iconPause = document.getElementById('icon-pause');
      this.playSpinner = document.getElementById('play-loading-spinner');
      this.prevBtn = document.getElementById('prev-btn');
      this.nextBtn = document.getElementById('next-btn');

      this.seekSlider = document.getElementById('seek-slider');
      this.seekProgress = document.getElementById('seek-progress');
      this.seekBuffered = document.getElementById('seek-buffered');
      this.currentTimeEl = document.getElementById('current-time');
      this.totalDurationEl = document.getElementById('total-duration');

      this.volumeSlider = document.getElementById('volume-slider');
      this.muteBtn = document.getElementById('mute-btn');
      this.iconVolume = document.getElementById('icon-volume');
      this.iconMuted = document.getElementById('icon-muted');
      this.speedSelect = document.getElementById('speed-select');

      this.subtitleToggleBtn = document.getElementById('subtitle-toggle-btn');
      this.subtitleStatusPill = document.getElementById('subtitle-status-pill');
      this.subtitleDisplay = document.getElementById('subtitle-display');
      this.subtitleText = document.getElementById('subtitle-text');

      this.statusBanner = document.getElementById('player-status-banner');
      this.statusText = document.getElementById('player-status-text');
      this.retryBtn = document.getElementById('player-retry-btn');

      this.currentRecording = null;
      this.isSeeking = false;
      this.isLoadingAudio = false;
      this.subtitleAvailable = false;
      this.subtitlesEnabled = false;
      this.activeTrackEl = null;
      this.sasRetryAttempted = false;
      this.lastSavedPositionSec = 0;

      this.restorePreferences();
      this.bindEvents();
    }

    restorePreferences() {
      try {
        const savedVol = Number.parseFloat(global.localStorage.getItem(STORAGE_VOLUME_KEY));
        if (Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) {
          this.audio.volume = savedVol;
          this.volumeSlider.value = String(savedVol);
        }
        const savedSpeed = Number.parseFloat(global.localStorage.getItem(STORAGE_SPEED_KEY));
        if ([0.75, 1, 1.25, 1.5, 2].includes(savedSpeed)) {
          this.audio.playbackRate = savedSpeed;
          this.speedSelect.value = String(savedSpeed);
        }
      } catch (_) {
        // Ignore storage restrictions
      }
      this.syncVolumeIcons();
    }

    bindEvents() {
      this.playPauseBtn.addEventListener('click', () => this.togglePlayPause());
      this.prevBtn.addEventListener('click', () => this.onNavigate(-1));
      this.nextBtn.addEventListener('click', () => this.onNavigate(1));

      this.seekSlider.addEventListener('input', () => {
        this.isSeeking = true;
        const pct = Number.parseFloat(this.seekSlider.value) || 0;
        const dur = this.getEffectiveDuration();
        this.seekProgress.style.width = `${pct}%`;
        this.currentTimeEl.textContent = this.ui.formatTime((pct / 100) * dur);
      });

      this.seekSlider.addEventListener('change', () => {
        const pct = Number.parseFloat(this.seekSlider.value) || 0;
        const dur = this.getEffectiveDuration();
        if (dur > 0) {
          this.audio.currentTime = (pct / 100) * dur;
        }
        this.isSeeking = false;
      });

      this.volumeSlider.addEventListener('input', () => {
        const vol = Number.parseFloat(this.volumeSlider.value);
        if (Number.isFinite(vol)) {
          this.audio.volume = vol;
          this.audio.muted = vol === 0;
          try {
            global.localStorage.setItem(STORAGE_VOLUME_KEY, String(vol));
          } catch (_) {}
          this.syncVolumeIcons();
        }
      });

      this.muteBtn.addEventListener('click', () => this.toggleMute());

      this.speedSelect.addEventListener('change', () => {
        const speed = Number.parseFloat(this.speedSelect.value) || 1;
        this.audio.playbackRate = speed;
        try {
          global.localStorage.setItem(STORAGE_SPEED_KEY, String(speed));
        } catch (_) {}
      });

      this.subtitleToggleBtn.addEventListener('click', () => this.toggleSubtitles());

      this.retryBtn.addEventListener('click', () => {
        if (this.currentRecording) {
          this.loadRecording(this.currentRecording, { autoplay: true });
        }
      });

      // Native Audio API Events
      this.audio.addEventListener('loadstart', () => this.setLoading(true));
      this.audio.addEventListener('waiting', () => this.setLoading(true));
      this.audio.addEventListener('canplay', () => {
        this.setLoading(false);
        this.hideBanner();
      });

      this.audio.addEventListener('loadedmetadata', () => {
        this.updateDurationDisplay();
        this.restorePlaybackPosition();
        // Ensure selected playback speed persists across source switches
        this.audio.playbackRate = Number.parseFloat(this.speedSelect.value) || 1;
      });

      this.audio.addEventListener('durationchange', () => this.updateDurationDisplay());
      this.audio.addEventListener('timeupdate', () => this.handleTimeUpdate());
      this.audio.addEventListener('progress', () => this.updateBufferedBar());

      this.audio.addEventListener('play', () => this.syncPlayButton());
      this.audio.addEventListener('pause', () => {
        this.syncPlayButton();
        this.savePlaybackPosition(true);
      });
      this.audio.addEventListener('ended', () => {
        this.syncPlayButton();
        this.clearSavedPosition();
      });

      this.audio.addEventListener('error', () => this.handleAudioError());

      // Keyboard Shortcuts
      document.addEventListener('keydown', (evt) => this.handleKeydown(evt));
    }

    setNavigationState({ canPrev, canNext }) {
      this.prevBtn.disabled = !canPrev;
      this.nextBtn.disabled = !canNext;
    }

    getEffectiveDuration() {
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        return this.audio.duration;
      }
      return (this.currentRecording && this.currentRecording.duration) || 0;
    }

    updateDurationDisplay() {
      const dur = this.getEffectiveDuration();
      this.totalDurationEl.textContent = this.ui.formatTime(dur);
    }

    updateBufferedBar() {
      const dur = this.getEffectiveDuration();
      if (!dur || !this.audio.buffered || this.audio.buffered.length === 0) {
        this.seekBuffered.style.width = '0%';
        return;
      }
      try {
        const end = this.audio.buffered.end(this.audio.buffered.length - 1);
        const pct = Math.min(100, Math.max(0, (end / dur) * 100));
        this.seekBuffered.style.width = `${pct}%`;
      } catch (_) {
        // Ignore range read error
      }
    }

    handleTimeUpdate() {
      if (this.isSeeking) return;
      const cur = this.audio.currentTime || 0;
      const dur = this.getEffectiveDuration();
      this.currentTimeEl.textContent = this.ui.formatTime(cur);
      if (dur > 0) {
        const pct = Math.min(100, Math.max(0, (cur / dur) * 100));
        this.seekSlider.value = String(pct);
        this.seekProgress.style.width = `${pct}%`;
      }
      this.savePlaybackPosition(false);
    }

    savePlaybackPosition(force) {
      if (!this.currentRecording) return;
      const cur = Math.floor(this.audio.currentTime || 0);
      if (!force && Math.abs(cur - this.lastSavedPositionSec) < 5) return;
      this.lastSavedPositionSec = cur;
      try {
        global.localStorage.setItem(
          STORAGE_POSITION_PREFIX + this.currentRecording.recordingId,
          String(cur)
        );
      } catch (_) {}
    }

    restorePlaybackPosition() {
      if (!this.currentRecording) return;
      try {
        const saved = Number.parseFloat(
          global.localStorage.getItem(STORAGE_POSITION_PREFIX + this.currentRecording.recordingId)
        );
        const dur = this.getEffectiveDuration();
        if (Number.isFinite(saved) && saved > 3 && dur > 10 && saved < dur - 5) {
          this.audio.currentTime = saved;
          this.handleTimeUpdate();
        }
      } catch (_) {}
    }

    clearSavedPosition() {
      if (!this.currentRecording) return;
      try {
        global.localStorage.removeItem(STORAGE_POSITION_PREFIX + this.currentRecording.recordingId);
      } catch (_) {}
    }

    setLoading(loading) {
      this.isLoadingAudio = loading;
      this.playSpinner.classList.toggle('hidden', !loading);
      if (loading) {
        this.iconPlay.classList.add('hidden');
        this.iconPause.classList.add('hidden');
      } else {
        this.syncPlayButton();
      }
    }

    syncPlayButton() {
      if (this.isLoadingAudio) return;
      const paused = this.audio.paused;
      this.iconPlay.classList.toggle('hidden', !paused);
      this.iconPause.classList.toggle('hidden', paused);
      this.playPauseBtn.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    }

    syncVolumeIcons() {
      const muted = this.audio.muted || this.audio.volume === 0;
      this.iconVolume.classList.toggle('hidden', muted);
      this.iconMuted.classList.toggle('hidden', !muted);
      this.muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    }

    showBanner(message, { isError = false, showRetry = false } = {}) {
      this.statusText.textContent = message;
      this.statusBanner.classList.toggle('is-error', isError);
      this.retryBtn.classList.toggle('hidden', !showRetry);
      this.statusBanner.classList.remove('hidden');
    }

    hideBanner() {
      this.statusBanner.classList.add('hidden');
    }

    resetSubtitlesUI() {
      this.subtitleAvailable = false;
      this.subtitlesEnabled = false;
      this.subtitleToggleBtn.classList.add('hidden');
      this.subtitleToggleBtn.setAttribute('aria-pressed', 'false');
      this.subtitleStatusPill.classList.add('hidden');
      this.subtitleDisplay.classList.add('hidden');
      this.subtitleText.textContent = '';

      if (this.activeTrackEl && this.activeTrackEl.parentNode) {
        this.activeTrackEl.parentNode.removeChild(this.activeTrackEl);
      }
      this.activeTrackEl = null;
    }

    async loadRecording(recording, { autoplay = false } = {}) {
      this.currentRecording = recording;
      this.sasRetryAttempted = false;
      this.lastSavedPositionSec = 0;

      this.audio.pause();
      this.resetSubtitlesUI();
      this.seekSlider.value = '0';
      this.seekProgress.style.width = '0%';
      this.seekBuffered.style.width = '0%';
      this.currentTimeEl.textContent = '0:00';
      this.totalDurationEl.textContent = this.ui.formatTime(recording.duration || 0);
      this.setLoading(true);
      this.showBanner('Preparing secure audio stream...');

      try {
        const [audioData, subtitleData] = await Promise.all([
          this.api.fetchAudioUrl(recording.recordingId),
          this.api.fetchSubtitles(recording.recordingId).catch(() => ({
            subtitleAvailable: false,
            url: null,
          })),
        ]);

        // Abort if user switched tracks while loading
        if (!this.currentRecording || this.currentRecording.recordingId !== recording.recordingId) {
          return;
        }

        // Stream directly from Azure Blob Storage SAS URL (HTTP Range preserved natively)
        this.audio.src = audioData.url;
        this.audio.load();

        if (subtitleData && subtitleData.subtitleAvailable && subtitleData.url) {
          this.attachSubtitleTrack(subtitleData.url);
        }

        this.hideBanner();
        if (autoplay) {
          try {
            await this.audio.play();
          } catch (_) {
            // Browser autoplay restriction; user can tap Play
          }
        }
      } catch (err) {
        this.setLoading(false);
        this.showBanner(err.message || 'Unable to load audio stream.', {
          isError: true,
          showRetry: true,
        });
      }
    }

    attachSubtitleTrack(vttUrl) {
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = 'Subtitles';
      track.srclang = 'en';
      track.src = vttUrl;

      track.addEventListener('error', () => {
        // Gracefully hide subtitle controls if VTT fails to load
        this.resetSubtitlesUI();
      });

      this.audio.appendChild(track);
      this.activeTrackEl = track;
      this.subtitleAvailable = true;
      this.subtitlesEnabled = false;

      this.subtitleToggleBtn.classList.remove('hidden');
      this.subtitleStatusPill.classList.remove('hidden');

      const textTrack = track.track;
      if (textTrack) {
        textTrack.mode = 'hidden';
        textTrack.addEventListener('cuechange', () => this.renderActiveCue(textTrack));
      }
    }

    renderActiveCue(textTrack) {
      if (!this.subtitlesEnabled || !textTrack || !textTrack.activeCues) {
        return;
      }
      if (textTrack.activeCues.length === 0) {
        this.subtitleText.textContent = '';
        return;
      }
      const lines = [];
      for (let i = 0; i < textTrack.activeCues.length; i += 1) {
        const cue = textTrack.activeCues[i];
        if (cue && cue.text) {
          lines.push(cue.text);
        }
      }
      this.subtitleText.textContent = lines.join(' ');
    }

    toggleSubtitles() {
      if (!this.subtitleAvailable || !this.activeTrackEl) return;
      this.subtitlesEnabled = !this.subtitlesEnabled;
      this.subtitleToggleBtn.setAttribute('aria-pressed', String(this.subtitlesEnabled));
      this.subtitleDisplay.classList.toggle('hidden', !this.subtitlesEnabled);

      const textTrack = this.activeTrackEl.track;
      if (textTrack) {
        textTrack.mode = this.subtitlesEnabled ? 'hidden' : 'disabled';
        if (this.subtitlesEnabled) {
          this.renderActiveCue(textTrack);
        } else {
          this.subtitleText.textContent = '';
        }
      }
    }

    async togglePlayPause() {
      if (!this.currentRecording) return;
      if (!this.audio.src) {
        await this.loadRecording(this.currentRecording, { autoplay: true });
        return;
      }
      if (this.audio.paused) {
        try {
          await this.audio.play();
        } catch (_) {
          this.showBanner('Playback could not start. Click retry to reload the stream.', {
            isError: true,
            showRetry: true,
          });
        }
      } else {
        this.audio.pause();
      }
    }

    toggleMute() {
      this.audio.muted = !this.audio.muted;
      this.syncVolumeIcons();
    }

    seekBy(deltaSeconds) {
      const dur = this.getEffectiveDuration();
      if (!dur) return;
      const next = Math.min(dur, Math.max(0, (this.audio.currentTime || 0) + deltaSeconds));
      this.audio.currentTime = next;
    }

    async handleAudioError() {
      this.setLoading(false);
      // If a temporary SAS URL expired while paused, automatically refresh once
      if (this.currentRecording && !this.sasRetryAttempted) {
        this.sasRetryAttempted = true;
        const resumeAt = this.audio.currentTime || 0;
        try {
          const fresh = await this.api.fetchAudioUrl(this.currentRecording.recordingId);
          this.audio.src = fresh.url;
          this.audio.load();
          if (resumeAt > 0) {
            this.audio.currentTime = resumeAt;
          }
          return;
        } catch (_) {
          // Fall through to error banner
        }
      }

      this.showBanner('Audio playback encountered an error. Check your network and retry.', {
        isError: true,
        showRetry: true,
      });
    }

    handleKeydown(evt) {
      const tag = (evt.target && evt.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || evt.target.isContentEditable) {
        return;
      }
      if (evt.metaKey || evt.ctrlKey || evt.altKey) return;

      if (evt.code === 'Space') {
        evt.preventDefault();
        this.togglePlayPause();
      } else if (evt.code === 'ArrowRight') {
        evt.preventDefault();
        this.seekBy(5);
      } else if (evt.code === 'ArrowLeft') {
        evt.preventDefault();
        this.seekBy(-5);
      } else if (evt.code === 'ArrowUp') {
        evt.preventDefault();
        const nextVol = Math.min(1, Number((this.audio.volume + 0.1).toFixed(2)));
        this.audio.volume = nextVol;
        this.audio.muted = false;
        this.volumeSlider.value = String(nextVol);
        this.syncVolumeIcons();
      } else if (evt.code === 'ArrowDown') {
        evt.preventDefault();
        const nextVol = Math.max(0, Number((this.audio.volume - 0.1).toFixed(2)));
        this.audio.volume = nextVol;
        this.volumeSlider.value = String(nextVol);
        this.syncVolumeIcons();
      } else if (evt.key === 'm' || evt.key === 'M') {
        this.toggleMute();
      } else if (evt.key === 'c' || evt.key === 'C') {
        this.toggleSubtitles();
      } else if (evt.key === 'n' || evt.key === 'N') {
        this.onNavigate(1);
      } else if (evt.key === 'p' || evt.key === 'P') {
        this.onNavigate(-1);
      }
    }
  }

  global.AudioPlayerController = AudioPlayerController;
})(window);
