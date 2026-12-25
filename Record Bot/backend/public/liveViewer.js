/**
 * backend/public/liveViewer.js
 * Live Meeting Viewer & Remote Control Dock for the Apple Dark Glass dashboard.
 * Polls /api/recording/live-frame and /api/recording/controls while open,
 * letting the user watch the meeting and toggle Mic, Camera, Captions,
 * focus the Chromium window, or stop recording directly from the GUI.
 */

(function () {
  const FRAME_INTERVAL_MS = 1000;
  let pollTimer = null;
  let controlsTimer = null;
  let currentObjectUrl = null;
  let isOpen = false;
  let inFlight = false;

  const $ = (id) => document.getElementById(id);

  function setStatus(text) {
    const el = $('live-viewer-status-line');
    if (el) el.textContent = text;
  }

  function applyControlState(state) {
    const pill = $('live-viewer-pill');
    const pillText = $('live-viewer-pill-text');
    const platformEl = $('live-viewer-platform');
    const micBtn = $('lv-btn-mic');
    const micLabel = $('lv-mic-label');
    const camBtn = $('lv-btn-cam');
    const camLabel = $('lv-cam-label');
    const capBtn = $('lv-btn-captions');
    const capLabel = $('lv-captions-label');
    const focusBtn = $('lv-btn-focus');
    const stopBtn = $('lv-btn-stop');

    const active = !!state?.active;
    [micBtn, camBtn, capBtn, focusBtn, stopBtn].forEach((b) => {
      if (b) b.disabled = !active;
    });

    if (pill && pillText) {
      pill.classList.toggle('idle', !active);
      pillText.textContent = active ? (state.isRecording ? 'LIVE REC' : 'IN LOBBY') : 'NO SESSION';
    }

    if (platformEl) {
      platformEl.textContent = state?.platform?.name || (active ? 'Meeting Room' : 'Idle');
    }

    if (micBtn && micLabel) {
      const muted = state?.micMuted !== false;
      micBtn.classList.toggle('is-muted', active && muted);
      micBtn.classList.toggle('is-on', active && !muted);
      micLabel.textContent = muted ? 'Mic Off' : 'Mic On';
    }

    if (camBtn && camLabel) {
      const off = state?.cameraOff !== false;
      camBtn.classList.toggle('is-muted', active && off);
      camBtn.classList.toggle('is-on', active && !off);
      camLabel.textContent = off ? 'Cam Off' : 'Cam On';
    }

    if (capBtn && capLabel) {
      const on = !!state?.captionsOn;
      capBtn.classList.toggle('is-on', active && on);
      capLabel.textContent = on ? 'Captions On' : 'Captions Off';
    }
  }

  async function refreshControls() {
    try {
      const res = await fetch('/api/recording/controls', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      applyControlState(data);
    } catch {}
  }

  async function refreshFrame() {
    if (!isOpen || inFlight) return;
    inFlight = true;
    const img = $('live-viewer-img');
    const placeholder = $('live-viewer-placeholder');
    try {
      const res = await fetch(`/api/recording/live-frame?t=${Date.now()}`, { cache: 'no-store' });
      if (res.status === 204 || !res.ok) {
        if (img) img.classList.remove('has-frame');
        if (placeholder) placeholder.style.display = 'block';
        setStatus('No active meeting frame yet. Start a recording to preview live.');
        return;
      }
      const blob = await res.blob();
      const nextUrl = URL.createObjectURL(blob);
      if (img) {
        img.src = nextUrl;
        img.classList.add('has-frame');
      }
      if (placeholder) placeholder.style.display = 'none';
      if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = nextUrl;
      setStatus(`Live preview updating every ${FRAME_INTERVAL_MS / 1000}s`);
    } catch {
      setStatus('Waiting for live preview stream...');
    } finally {
      inFlight = false;
    }
  }

  async function sendAction(action, extraBody = {}) {
    setStatus(`Sending "${action}"...`);
    try {
      const res = await fetch('/api/recording/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...extraBody }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setStatus(data.error || 'Action failed.');
        return;
      }
      if (action === 'stop') {
        const left = extraBody.leaveMeeting !== false;
        setStatus(left ? 'Recording saved and left the meeting.' : 'Recording saved! Still inside the meeting.');
        await refreshControls();
        return;
      }
      applyControlState(data);
      setStatus(`Updated: ${action}`);
      setTimeout(refreshFrame, 250);
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  }

  function openViewer() {
    const overlay = $('live-viewer-overlay');
    if (!overlay) return;
    isOpen = true;
    overlay.classList.add('open');
    refreshControls();
    refreshFrame();
    if (!pollTimer) pollTimer = setInterval(refreshFrame, FRAME_INTERVAL_MS);
    if (!controlsTimer) controlsTimer = setInterval(refreshControls, 2500);
  }

  function isFullscreenActive() {
    const overlay = $('live-viewer-overlay');
    return !!(overlay && overlay.classList.contains('is-fullscreen'));
  }

  function setFullscreenState(enable) {
    const overlay = $('live-viewer-overlay');
    if (!overlay) return;
    overlay.classList.toggle('is-fullscreen', enable);

    if (enable) {
      if (!document.fullscreenElement && typeof overlay.requestFullscreen === 'function') {
        overlay.requestFullscreen().catch(() => {});
      }
    } else if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => {});
    }
  }

  function toggleFullscreen() {
    setFullscreenState(!isFullscreenActive());
  }

  function closeViewer() {
    const overlay = $('live-viewer-overlay');
    if (!overlay) return;
    isOpen = false;
    setFullscreenState(false);
    overlay.classList.remove('open');
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (controlsTimer) {
      clearInterval(controlsTimer);
      controlsTimer = null;
    }
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
  }

  function init() {
    $('btn-open-live-viewer')?.addEventListener('click', openViewer);
    $('btn-nav-live-viewer')?.addEventListener('click', openViewer);
    $('live-viewer-fullscreen')?.addEventListener('click', toggleFullscreen);
    $('live-viewer-exit-fs')?.addEventListener('click', () => setFullscreenState(false));
    $('live-viewer-stage')?.addEventListener('dblclick', () => {
      if (isOpen) toggleFullscreen();
    });
    $('live-viewer-close')?.addEventListener('click', closeViewer);
    $('live-viewer-overlay')?.addEventListener('click', (e) => {
      if (e.target === $('live-viewer-overlay') && !isFullscreenActive()) closeViewer();
    });

    $('lv-btn-mic')?.addEventListener('click', () => sendAction('toggle-mic'));
    $('lv-btn-cam')?.addEventListener('click', () => sendAction('toggle-camera'));
    $('lv-btn-captions')?.addEventListener('click', () => sendAction('toggle-captions'));
    $('lv-btn-focus')?.addEventListener('click', () => sendAction('focus-window'));
    $('lv-btn-stop')?.addEventListener('click', () => {
      const leaveMeeting = window.confirm(
        'Stop recording and save now?\n\n' +
        'OK = Stop, save & LEAVE the meeting\n' +
        'Cancel = Stop & save, but STAY in the meeting'
      );
      sendAction('stop', { leaveMeeting });
    });

    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && isFullscreenActive()) {
        $('live-viewer-overlay')?.classList.remove('is-fullscreen');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (!isOpen) return;
      if (e.key === 'Escape') {
        if (isFullscreenActive()) {
          setFullscreenState(false);
        } else {
          closeViewer();
        }
      } else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        toggleFullscreen();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
