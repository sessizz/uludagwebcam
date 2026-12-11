import { computeGridDimensions } from './grid.js';

const REFRESH_INTERVAL_MS = 300_000;
const RETRY_DELAYS_MS = [3000, 6000, 12000, 24000, 30000];
const MEDIA_RECOVER_COOLDOWN_MS = 5000;
const OVERLAY_AUTOHIDE_MS = 2000;
const SINGLE_CLICK_DELAY_MS = 220;

const gridEl = document.getElementById('camera-grid');
const gridBadgeEl = document.getElementById('grid-badge');
const updatedAtEl = document.getElementById('updated-at');
const refreshBtn = document.getElementById('refresh-btn');
const statusPanelEl = document.getElementById('status-panel');
const statusMessageEl = document.getElementById('status-message');
const retryBtn = document.getElementById('retry-btn');

/** @type {Map<string, any>} */
const tiles = new Map();
let refreshInFlight = false;

function showStatus(message, { showRetry = false } = {}) {
  statusMessageEl.textContent = message;
  retryBtn.hidden = !showRetry;
  statusPanelEl.hidden = false;
}

function hideStatus() {
  statusPanelEl.hidden = true;
}

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function applyGridLayout(count) {
  const dims = computeGridDimensions(count);
  gridEl.style.setProperty('--cols', String(dims.cols));
  gridEl.style.setProperty('--rows', String(dims.rows));
  gridEl.classList.toggle('is-scrollable', dims.scrollable);
  gridBadgeEl.textContent = `${count} Aktif · ${dims.label}`;
}

function setTileState(record, state, labelText) {
  record.dotEl.dataset.state = state;
  record.stateEl.textContent = labelText;
}

function isTileFullscreen(tileEl) {
  return (
    document.fullscreenElement === tileEl ||
    document.webkitFullscreenElement === tileEl ||
    tileEl.classList.contains('is-expanded')
  );
}

function clearOverlayTimers(record) {
  if (record.overlayHideTimer) {
    clearTimeout(record.overlayHideTimer);
    record.overlayHideTimer = null;
  }
  if (record.singleClickTimer) {
    clearTimeout(record.singleClickTimer);
    record.singleClickTimer = null;
  }
}

function scheduleOverlayAutoHide(record) {
  if (record.overlayHideTimer) {
    clearTimeout(record.overlayHideTimer);
    record.overlayHideTimer = null;
  }
  if (!isTileFullscreen(record.tileEl) || record.overlayManuallyHidden || record.destroyed) {
    return;
  }
  record.overlayHideTimer = setTimeout(() => {
    record.overlayHideTimer = null;
    if (!record.destroyed && isTileFullscreen(record.tileEl) && !record.overlayManuallyHidden) {
      record.tileEl.classList.add('is-overlay-hidden');
    }
  }, OVERLAY_AUTOHIDE_MS);
}

function showFullscreenOverlay(record) {
  record.overlayManuallyHidden = false;
  record.tileEl.classList.remove('is-overlay-hidden');
  scheduleOverlayAutoHide(record);
}

function hideFullscreenOverlayManually(record) {
  if (record.overlayHideTimer) {
    clearTimeout(record.overlayHideTimer);
    record.overlayHideTimer = null;
  }
  record.overlayManuallyHidden = true;
  record.tileEl.classList.add('is-overlay-hidden');
}

function resetFullscreenOverlay(record) {
  clearOverlayTimers(record);
  record.overlayManuallyHidden = false;
  record.lastMouseX = null;
  record.lastMouseY = null;
  record.tileEl.classList.remove('is-overlay-hidden');
}

function syncFullscreenClasses() {
  const nativeFsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
  for (const record of tiles.values()) {
    const active = nativeFsEl === record.tileEl || record.tileEl.classList.contains('is-expanded');
    const wasFullscreen = record.isFullscreen;
    record.isFullscreen = active;
    record.tileEl.classList.toggle('is-fullscreen', active);
    record.fsBtn.textContent = active ? '⤢' : '⛶';
    record.fsBtn.title = active ? 'Tam ekrandan çık' : 'Tam ekran yap';
    record.fsBtn.setAttribute('aria-label', record.fsBtn.title);

    if (!wasFullscreen && active) {
      record.lastMouseX = null;
      record.lastMouseY = null;
      showFullscreenOverlay(record);
    } else if (wasFullscreen && !active) {
      resetFullscreenOverlay(record);
    }
  }
}

async function toggleTileFullscreen(tileEl) {
  if (isTileFullscreen(tileEl)) {
    if (document.fullscreenElement === tileEl && document.exitFullscreen) {
      await document.exitFullscreen().catch(() => {});
    } else if (document.webkitFullscreenElement === tileEl && document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
    tileEl.classList.remove('is-expanded');
    document.body.classList.remove('has-expanded-tile');
    syncFullscreenClasses();
    return;
  }

  // Exit any previously expanded fallback tile
  for (const record of tiles.values()) {
    if (record.tileEl !== tileEl) {
      record.tileEl.classList.remove('is-expanded');
    }
  }

  let enteredNative = false;
  try {
    if (tileEl.requestFullscreen) {
      await tileEl.requestFullscreen();
      enteredNative = document.fullscreenElement === tileEl;
    } else if (tileEl.webkitRequestFullscreen) {
      tileEl.webkitRequestFullscreen();
      enteredNative = document.webkitFullscreenElement === tileEl;
    }
  } catch {
    enteredNative = false;
  }

  if (!enteredNative) {
    tileEl.classList.add('is-expanded');
    document.body.classList.add('has-expanded-tile');
  }

  syncFullscreenClasses();
}

function updateMuteButton(record) {
  const isMuted = record.videoEl.muted;
  record.muteBtn.textContent = isMuted ? '🔇' : '🔊';
  record.muteBtn.title = isMuted ? 'Sesi aç' : 'Sesi kapat';
  record.muteBtn.setAttribute('aria-label', record.muteBtn.title);
}

function stopStream(record) {
  if (record.retryTimer) {
    clearTimeout(record.retryTimer);
    record.retryTimer = null;
  }
  if (record.hls) {
    record.hls.destroy();
    record.hls = null;
  }
  record.videoEl.removeAttribute('src');
  record.videoEl.load();
}

function scheduleRetry(record) {
  if (record.destroyed || record.retryTimer) return;
  const delayIdx = Math.min(record.retryAttempt, RETRY_DELAYS_MS.length - 1);
  const delayMs = RETRY_DELAYS_MS[delayIdx];
  record.retryAttempt += 1;
  setTileState(record, 'retrying', `Yeniden deneniyor (${Math.round(delayMs / 1000)}s)`);

  record.retryTimer = setTimeout(() => {
    record.retryTimer = null;
    if (!record.destroyed) {
      startStream(record);
    }
  }, delayMs);
}

function getStreamSourceUrl(record) {
  if (record.useProxy) {
    return `/api/proxy?url=${encodeURIComponent(record.camera.streamUrl)}`;
  }
  return record.camera.streamUrl;
}

function startStream(record) {
  if (record.destroyed) return;
  stopStream(record);

  const { videoEl, camera } = record;
  videoEl.muted = record.muted;
  videoEl.autoplay = true;
  videoEl.playsInline = true;
  if (camera.snapshotUrl) {
    videoEl.poster = camera.snapshotUrl;
  }

  setTileState(record, 'connecting', 'Bağlanıyor');

  const sourceUrl = getStreamSourceUrl(record);

  if (window.Hls && window.Hls.isSupported()) {
    const hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: false,
      liveSyncDurationCount: 2,
      liveMaxLatencyDurationCount: 5,
      maxBufferLength: 10,
      maxMaxBufferLength: 20,
      backBufferLength: 0,
      startFragPrefetch: false,
    });

    record.hls = hls;

    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      videoEl.play().catch(() => {});
    });

    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      if (!data?.fatal || record.destroyed) return;

      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
        const now = Date.now();
        if (now - record.lastMediaRecoverAt > MEDIA_RECOVER_COOLDOWN_MS) {
          record.lastMediaRecoverAt = now;
          hls.recoverMediaError();
          return;
        }
      }

      if (
        data.type === window.Hls.ErrorTypes.NETWORK_ERROR &&
        !record.useProxy &&
        (data.details === window.Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
          data.details === window.Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
          data.details === window.Hls.ErrorDetails.FRAG_LOAD_ERROR)
      ) {
        record.useProxy = true;
        startStream(record);
        return;
      }

      stopStream(record);
      scheduleRetry(record);
    });

    hls.loadSource(sourceUrl);
    hls.attachMedia(videoEl);
    return;
  }

  if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
    videoEl.src = sourceUrl;
    videoEl.play().catch(() => {});
    return;
  }

  setTileState(record, 'error', 'HLS desteklenmiyor');
}

function createTileRecord(camera) {
  const tileEl = document.createElement('article');
  tileEl.className = 'camera-tile';
  tileEl.dataset.slug = camera.slug;
  tileEl.tabIndex = 0;

  const videoEl = document.createElement('video');
  videoEl.muted = true;
  videoEl.autoplay = true;
  videoEl.playsInline = true;
  videoEl.setAttribute('playsinline', '');
  videoEl.setAttribute('webkit-playsinline', '');

  const fsTopEl = document.createElement('div');
  fsTopEl.className = 'tile-fs-top';

  const fsHintEl = document.createElement('span');
  fsHintEl.className = 'tile-fs-hint';
  fsHintEl.textContent = 'Çıkmak için çift tıklayın veya ESC';

  const fsExitBtn = document.createElement('button');
  fsExitBtn.className = 'tile-fs-exit';
  fsExitBtn.type = 'button';
  fsExitBtn.textContent = '✕ Tam Ekrandan Çık';

  fsTopEl.append(fsHintEl, fsExitBtn);

  const overlayEl = document.createElement('div');
  overlayEl.className = 'tile-overlay';

  const metaEl = document.createElement('div');
  metaEl.className = 'tile-meta';

  const pillEl = document.createElement('div');
  pillEl.className = 'tile-pill';

  const dotEl = document.createElement('span');
  dotEl.className = 'tile-status-dot';
  dotEl.dataset.state = 'connecting';

  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  nameEl.textContent = camera.name;

  const stateEl = document.createElement('span');
  stateEl.className = 'tile-state-label';
  stateEl.textContent = 'Bağlanıyor';

  pillEl.append(dotEl, nameEl, stateEl);

  const descEl = document.createElement('p');
  descEl.className = 'tile-desc';
  descEl.textContent = camera.description || '';

  metaEl.append(pillEl, descEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'tile-actions';

  const muteBtn = document.createElement('button');
  muteBtn.className = 'tile-btn';
  muteBtn.type = 'button';

  const fsBtn = document.createElement('button');
  fsBtn.className = 'tile-btn';
  fsBtn.type = 'button';
  fsBtn.textContent = '⛶';
  fsBtn.title = 'Tam ekran yap';
  fsBtn.setAttribute('aria-label', 'Tam ekran yap');

  actionsEl.append(muteBtn, fsBtn);
  overlayEl.append(metaEl, actionsEl);
  tileEl.append(videoEl, fsTopEl, overlayEl);

  const record = {
    camera,
    tileEl,
    videoEl,
    dotEl,
    nameEl,
    stateEl,
    descEl,
    muteBtn,
    fsBtn,
    hls: null,
    retryTimer: null,
    retryAttempt: 0,
    useProxy: false,
    muted: true,
    destroyed: false,
    lastMediaRecoverAt: 0,
    isFullscreen: false,
    overlayManuallyHidden: false,
    overlayHideTimer: null,
    singleClickTimer: null,
    lastMouseX: null,
    lastMouseY: null,
  };

  updateMuteButton(record);

  videoEl.addEventListener('playing', () => {
    record.retryAttempt = 0;
    setTileState(record, 'live', 'CANLI');
  });

  videoEl.addEventListener('waiting', () => {
    setTileState(record, 'buffering', 'Yükleniyor');
  });

  videoEl.addEventListener('stalled', () => {
    setTileState(record, 'buffering', 'Bekleniyor');
  });

  videoEl.addEventListener('error', () => {
    if (!window.Hls?.isSupported()) {
      if (!record.useProxy) {
        record.useProxy = true;
        startStream(record);
      } else {
        scheduleRetry(record);
      }
    }
  });

  const stopProp = (e) => {
    e.stopPropagation();
  };

  muteBtn.addEventListener('dblclick', stopProp);
  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    record.muted = !record.muted;
    videoEl.muted = record.muted;
    updateMuteButton(record);
    if (isTileFullscreen(tileEl)) {
      showFullscreenOverlay(record);
    }
  });

  fsBtn.addEventListener('dblclick', stopProp);
  fsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleTileFullscreen(tileEl);
  });

  fsExitBtn.addEventListener('dblclick', stopProp);
  fsExitBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isTileFullscreen(tileEl)) {
      toggleTileFullscreen(tileEl);
    }
  });

  tileEl.addEventListener('mousemove', (e) => {
    if (!isTileFullscreen(tileEl)) return;
    if (e.clientX === record.lastMouseX && e.clientY === record.lastMouseY) return;
    record.lastMouseX = e.clientX;
    record.lastMouseY = e.clientY;
    if (record.overlayManuallyHidden) return;
    showFullscreenOverlay(record);
  });

  tileEl.addEventListener('click', (e) => {
    if (!isTileFullscreen(tileEl)) return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    if (e.detail >= 2) {
      if (record.singleClickTimer) {
        clearTimeout(record.singleClickTimer);
        record.singleClickTimer = null;
      }
      return;
    }

    if (record.singleClickTimer) {
      clearTimeout(record.singleClickTimer);
    }

    record.singleClickTimer = setTimeout(() => {
      record.singleClickTimer = null;
      if (!isTileFullscreen(tileEl) || record.destroyed) return;
      if (tileEl.classList.contains('is-overlay-hidden')) {
        showFullscreenOverlay(record);
      } else {
        hideFullscreenOverlayManually(record);
      }
    }, SINGLE_CLICK_DELAY_MS);
  });

  tileEl.addEventListener('dblclick', () => {
    if (record.singleClickTimer) {
      clearTimeout(record.singleClickTimer);
      record.singleClickTimer = null;
    }
    toggleTileFullscreen(tileEl);
  });

  return record;
}

function destroyTileRecord(record) {
  record.destroyed = true;
  clearOverlayTimers(record);
  if (isTileFullscreen(record.tileEl)) {
    toggleTileFullscreen(record.tileEl);
  }
  stopStream(record);
  record.tileEl.remove();
}

function reconcileCameras(cameras) {
  const nextSlugs = new Set(cameras.map((cam) => cam.slug));

  // Remove inactive or vanished cameras
  for (const [slug, record] of tiles.entries()) {
    if (!nextSlugs.has(slug)) {
      destroyTileRecord(record);
      tiles.delete(slug);
    }
  }

  const existingOrder = Array.from(gridEl.children).map((el) => el.dataset.slug);
  const desiredOrder = cameras.map((cam) => cam.slug);
  const orderMatches =
    existingOrder.length === desiredOrder.length &&
    existingOrder.every((slug, i) => slug === desiredOrder[i]);

  for (const cam of cameras) {
    let record = tiles.get(cam.slug);
    if (!record) {
      record = createTileRecord(cam);
      tiles.set(cam.slug, record);
      gridEl.appendChild(record.tileEl);
      startStream(record);
    } else {
      const streamChanged = record.camera.streamUrl !== cam.streamUrl;
      record.camera = cam;
      record.nameEl.textContent = cam.name;
      record.descEl.textContent = cam.description || '';
      if (streamChanged) {
        record.retryAttempt = 0;
        record.useProxy = false;
        startStream(record);
      }
      if (!orderMatches) {
        gridEl.appendChild(record.tileEl);
        record.videoEl.play().catch(() => {});
      }
    }
  }

  applyGridLayout(cameras.length);

  if (cameras.length === 0) {
    showStatus('Şu anda aktif canlı kamera bulunamadı.', { showRetry: true });
  } else {
    hideStatus();
  }
}

async function loadWebcams({ forceRefresh = false } = {}) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  refreshBtn.disabled = true;

  if (tiles.size === 0) {
    showStatus('Aktif kameralar yükleniyor…');
  }

  try {
    const endpoint = forceRefresh ? '/api/webcams?refresh=1' : '/api/webcams';
    const response = await fetch(endpoint, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`Sunucu hatası: HTTP ${response.status}`);
    }

    const payload = await response.json();
    const activeCameras = Array.isArray(payload.active) ? payload.active : [];
    reconcileCameras(activeCameras);

    const ts = formatTime(payload.fetchedAt || new Date().toISOString());
    if (ts) {
      updatedAtEl.textContent = `Güncelleme: ${ts}`;
    }
  } catch (error) {
    if (tiles.size === 0) {
      const msg = error instanceof Error ? error.message : 'Kamera verileri alınamadı.';
      showStatus(`Kameralar yüklenemedi (${msg})`, { showRetry: true });
      gridBadgeEl.textContent = 'Bağlantı Hatası';
    }
  } finally {
    refreshInFlight = false;
    refreshBtn.disabled = false;
  }
}

document.addEventListener('fullscreenchange', syncFullscreenClasses);
document.addEventListener('webkitfullscreenchange', syncFullscreenClasses);

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  for (const record of tiles.values()) {
    if (record.tileEl.classList.contains('is-expanded')) {
      record.tileEl.classList.remove('is-expanded');
    }
  }
  document.body.classList.remove('has-expanded-tile');
  syncFullscreenClasses();
});

refreshBtn.addEventListener('click', () => loadWebcams({ forceRefresh: true }));
retryBtn.addEventListener('click', () => loadWebcams({ forceRefresh: true }));

loadWebcams();
setInterval(() => loadWebcams({ forceRefresh: false }), REFRESH_INTERVAL_MS);
