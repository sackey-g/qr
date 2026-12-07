/**
 * Main controller.
 * Coordinates rear camera capture (hidden by default), hybrid native/WASM multi-QR detection,
 * 3D perspective spatial tracking, hardware/software zoom, hold-to-peek, freeze, and demo mode.
 */

import { QrDetectorEngine } from './detector.js';
import { DemoQrSimulator } from './demo.js';
import { mapScanPointToStage } from './homography.js';
import { renderQrToCanvas } from './qr-renderer.js';
import { SpatialQrTracker } from './tracker.js';

const ZOOM_STEPS = [1.0, 1.5, 2.0];
const STORAGE_KEYS = {
  theme: 'qr_theme',
  instantOpen: 'qr_instant_open',
};

const els = {
  metaTheme: document.getElementById('meta-theme-color'),
  statusLabel: document.getElementById('status-label'),
  btnDemo: document.getElementById('btn-demo'),
  btnHistory: document.getElementById('btn-history'),
  historyCount: document.getElementById('history-count'),
  btnTheme: document.getElementById('btn-theme'),

  stage: document.getElementById('stage'),
  video: document.getElementById('camera-video'),
  qrLayer: document.getElementById('qr-layer'),
  idleOverlay: document.getElementById('idle-overlay'),
  btnStart: document.getElementById('btn-start'),
  btnStartDemo: document.getElementById('btn-start-demo'),
  errorBox: document.getElementById('error-box'),

  btnCameraToggle: document.getElementById('btn-camera-toggle'),
  labelCameraToggle: document.getElementById('label-camera-toggle'),
  btnFreeze: document.getElementById('btn-freeze'),
  labelFreeze: document.getElementById('label-freeze'),
  btnZoom: document.getElementById('btn-zoom'),

  sheetBackdrop: document.getElementById('sheet-backdrop'),
  actionSheet: document.getElementById('action-sheet'),
  sheetBadge: document.getElementById('sheet-badge'),
  sheetTitle: document.getElementById('sheet-title'),
  sheetQrCanvas: document.getElementById('sheet-qr-canvas'),
  sheetPayload: document.getElementById('sheet-payload'),
  sheetActions: document.getElementById('sheet-actions'),
  btnOpenLink: document.getElementById('btn-open-link'),
  btnCopyPayload: document.getElementById('btn-copy-payload'),
  btnCloseAction: document.getElementById('btn-close-action'),
  toggleInstantOpen: document.getElementById('toggle-instant-open'),

  historySheet: document.getElementById('history-sheet'),
  historyList: document.getElementById('history-list'),
  btnCloseHistory: document.getElementById('btn-close-history'),

  toast: document.getElementById('toast'),
};

const state = {
  mode: 'idle', // 'idle' | 'camera' | 'demo'
  cameraVisible: false,
  peeking: false,
  frozen: false,
  sheetOpen: null, // null | 'action' | 'history'
  selectedItem: null,
  zoomIndex: 0,
  hwZoomRange: null, // { min, max } if MediaTrack zoom supported
  instantOpen: localStorage.getItem(STORAGE_KEYS.instantOpen) === '1',
  stream: null,
  videoTrack: null,
  history: [],
  historySet: new Set(),
};

const detector = new QrDetectorEngine();
const demoSim = new DemoQrSimulator();
const scanCanvas = document.createElement('canvas');
const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });

let detectorReadyPromise = null;
let rafId = 0;
let lastFrameTime = performance.now();
let lastScanAttempt = 0;
let peekTimer = 0;
let toastTimer = 0;

const tracker = new SpatialQrTracker({
  layerEl: els.qrLayer,
  onSelect(item) {
    if (state.instantOpen && item.parsed.type === 'url' && item.parsed.canOpen) {
      window.open(item.parsed.href, '_blank', 'noopener,noreferrer');
      return;
    }
    openActionSheet(item);
  },
  onFirstSeen(item) {
    if (navigator.vibrate) {
      try {
        navigator.vibrate(12);
      } catch {
        // Ignore on unsupported browsers
      }
    }
    recordHistory(item);
  },
  onActiveCountChange(count) {
    els.stage.classList.toggle('has-qr', count > 0);
    updateStatusText(count);
  },
});

/* --------------------------------------------------------------------------
   Initialization & Theme
   -------------------------------------------------------------------------- */

function init() {
  const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
  applyTheme(savedTheme === 'light' ? 'light' : 'dark');
  els.toggleInstantOpen.checked = state.instantOpen;

  bindEvents();
  startRenderLoop();

  detectorReadyPromise = detector.init().catch((err) => {
    console.warn('Detector warmup error:', err);
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  els.metaTheme.setAttribute('content', theme === 'light' ? '#efefe9' : '#0e0f11');
  localStorage.setItem(STORAGE_KEYS.theme, theme);
}

/* --------------------------------------------------------------------------
   Camera Lifecycle
   -------------------------------------------------------------------------- */

async function startCameraMode() {
  hideError();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError('カメラを利用できません（HTTPSが必要）');
    return;
  }

  els.btnStart.disabled = true;

  try {
    await detectorReadyPromise;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });

    state.stream = stream;
    state.videoTrack = stream.getVideoTracks()[0] || null;
    detectHardwareZoomSupport();

    els.video.srcObject = stream;
    await els.video.play();

    state.mode = 'camera';
    state.frozen = false;
    state.cameraVisible = false;
    state.zoomIndex = 0;

    tracker.clear();
    tracker.setFrozen(false);
    tracker.setCameraVisible(false);
    applyZoom();
    syncUi();
  } catch (err) {
    stopCameraStream();
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      showError('カメラ権限が拒否されました');
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      showError('カメラが見つかりません');
    } else {
      showError(`カメラエラー (${err?.message || '不明'})`);
    }
  } finally {
    els.btnStart.disabled = false;
  }
}

function stopCameraStream() {
  if (state.stream) {
    for (const track of state.stream.getTracks()) {
      track.stop();
    }
    state.stream = null;
  }
  state.videoTrack = null;
  state.hwZoomRange = null;
  els.video.srcObject = null;
}

function detectHardwareZoomSupport() {
  state.hwZoomRange = null;
  if (!state.videoTrack || typeof state.videoTrack.getCapabilities !== 'function') return;
  try {
    const caps = state.videoTrack.getCapabilities();
    if (caps && caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max > caps.zoom.min) {
      state.hwZoomRange = { min: caps.zoom.min, max: caps.zoom.max };
    }
  } catch {
    // Ignore capability errors
  }
}

async function applyZoom() {
  const z = ZOOM_STEPS[state.zoomIndex];
  els.btnZoom.textContent = `${z.toFixed(1)}x`;

  if (state.mode !== 'camera') {
    els.video.style.transform = '';
    return;
  }

  if (state.hwZoomRange && state.videoTrack && typeof state.videoTrack.applyConstraints === 'function') {
    const clamped = Math.max(state.hwZoomRange.min, Math.min(state.hwZoomRange.max, z));
    try {
      await state.videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
      els.video.style.transform = '';
      return;
    } catch {
      state.hwZoomRange = null;
    }
  }

  els.video.style.transform = z > 1 ? `scale(${z})` : '';
}

function getEffectiveDigitalZoom() {
  if (state.mode !== 'camera') return 1;
  if (state.hwZoomRange) return 1;
  return ZOOM_STEPS[state.zoomIndex];
}

/* --------------------------------------------------------------------------
   Demo Mode
   -------------------------------------------------------------------------- */

function startDemoMode() {
  hideError();
  stopCameraStream();

  state.mode = 'demo';
  state.cameraVisible = false;
  state.peeking = false;
  state.frozen = false;
  state.zoomIndex = 0;

  tracker.clear();
  tracker.setFrozen(false);
  tracker.setCameraVisible(false);
  demoSim.resetPointer();
  syncUi();
}

function exitDemoMode() {
  state.mode = 'idle';
  state.frozen = false;
  tracker.clear();
  tracker.setFrozen(false);
  syncUi();
}

/* --------------------------------------------------------------------------
   Main Render + Scan Loop
   -------------------------------------------------------------------------- */

function startRenderLoop() {
  const tick = (now) => {
    const dt = (now - lastFrameTime) * 0.001;
    lastFrameTime = now;

    if (state.mode === 'demo' && !state.frozen && !state.sheetOpen) {
      const stageW = els.stage.clientWidth || 360;
      const stageH = els.stage.clientHeight || 560;
      const simulated = demoSim.sample(stageW, stageH, now);
      tracker.ingest(simulated, now);
    } else if (state.mode === 'camera' && !state.frozen && !state.sheetOpen) {
      const minIntervalMs = detector.mode === 'native' ? 40 : 65;
      if (!detector.busy && now - lastScanAttempt >= minIntervalMs) {
        lastScanAttempt = now;
        runCameraScanFrame();
      }
    }

    tracker.render(dt, now);
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

async function runCameraScanFrame() {
  const video = els.video;
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    return;
  }

  const videoW = video.videoWidth;
  const videoH = video.videoHeight;
  const stageW = els.stage.clientWidth;
  const stageH = els.stage.clientHeight;
  if (!stageW || !stageH) return;

  const digitalZoom = getEffectiveDigitalZoom();

  const cropW = videoW / digitalZoom;
  const cropH = videoH / digitalZoom;
  const cropX = (videoW - cropW) * 0.5;
  const cropY = (videoH - cropH) * 0.5;

  const maxLongEdge = detector.mode === 'native' ? 1024 : 840;
  const downscale = Math.min(1, maxLongEdge / Math.max(cropW, cropH));
  const scanW = Math.max(64, Math.round(cropW * downscale));
  const scanH = Math.max(64, Math.round(cropH * downscale));

  if (scanCanvas.width !== scanW || scanCanvas.height !== scanH) {
    scanCanvas.width = scanW;
    scanCanvas.height = scanH;
  }

  scanCtx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, scanW, scanH);

  const meta = {
    scanW,
    scanH,
    cropX,
    cropY,
    cropW,
    cropH,
    videoW,
    videoH,
    stageW,
    stageH,
    digitalZoom,
  };

  try {
    const rawDetections = await detector.detectFromCanvas(scanCanvas);
    if (!rawDetections || state.mode !== 'camera' || state.frozen) return;

    const mapped = rawDetections.map((det) => ({
      rawValue: det.rawValue,
      cornerPoints: det.cornerPoints.map((pt) => mapScanPointToStage(pt.x, pt.y, meta)),
    }));

    tracker.ingest(mapped, performance.now());
  } catch (err) {
    console.warn('Frame detect error:', err);
  }
}

/* --------------------------------------------------------------------------
   UI Sync
   -------------------------------------------------------------------------- */

function syncUi() {
  const isIdle = state.mode === 'idle';
  const isCamera = state.mode === 'camera';
  const isDemo = state.mode === 'demo';

  els.stage.classList.toggle('is-idle', isIdle);
  els.idleOverlay.classList.toggle('is-hidden', !isIdle);
  els.stage.classList.toggle('is-camera-on', isCamera && state.cameraVisible);
  els.stage.classList.toggle('is-peeking', isCamera && !state.cameraVisible && state.peeking);
  els.stage.classList.toggle('is-frozen', state.frozen);

  els.btnDemo.classList.toggle('is-active', isDemo);
  els.btnDemo.setAttribute('aria-pressed', String(isDemo));

  els.btnCameraToggle.disabled = !isCamera;
  els.btnCameraToggle.classList.toggle('is-active', isCamera && state.cameraVisible);
  els.btnCameraToggle.setAttribute('aria-pressed', String(isCamera && state.cameraVisible));
  els.labelCameraToggle.textContent = state.cameraVisible ? 'カメラ ON' : 'カメラ';

  els.btnFreeze.disabled = isIdle;
  els.btnFreeze.classList.toggle('is-active', state.frozen);
  els.btnFreeze.setAttribute('aria-pressed', String(state.frozen));
  els.labelFreeze.textContent = state.frozen ? '固定中' : '固定';

  els.btnZoom.disabled = !isCamera;
  els.btnZoom.textContent = `${ZOOM_STEPS[state.zoomIndex].toFixed(1)}x`;

  updateStatusText(tracker.tracks.size);
}

function updateStatusText(activeCount) {
  if (state.mode === 'idle') {
    els.statusLabel.textContent = '';
    els.statusLabel.classList.remove('is-live');
    return;
  }
  if (state.frozen) {
    els.statusLabel.textContent = activeCount > 0 ? `固定 · ${activeCount}` : '固定';
    els.statusLabel.classList.add('is-live');
    return;
  }
  els.statusLabel.textContent = activeCount > 0 ? `${activeCount}件` : '';
  els.statusLabel.classList.toggle('is-live', activeCount > 0);
}

/* --------------------------------------------------------------------------
   Sheets & History
   -------------------------------------------------------------------------- */

function recordHistory(item) {
  if (state.historySet.has(item.raw)) return;
  state.historySet.add(item.raw);

  const now = new Date();
  const timeLabel = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  state.history.unshift({ ...item, timeLabel });
  if (state.history.length > 30) {
    const removed = state.history.pop();
    if (removed) state.historySet.delete(removed.raw);
  }
  els.historyCount.textContent = String(state.history.length);
  renderHistoryList();
}

function renderHistoryList() {
  els.historyList.innerHTML = '';
  if (state.history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'なし';
    els.historyList.appendChild(empty);
    return;
  }

  for (const entry of state.history) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-item';

    const thumb = document.createElement('div');
    thumb.className = 'history-thumb';
    const canvas = document.createElement('canvas');
    renderQrToCanvas(canvas, entry.raw, { pixelSize: 96, quietModules: 1 });
    thumb.appendChild(canvas);

    const meta = document.createElement('div');
    meta.className = 'history-meta';

    const top = document.createElement('div');
    top.className = 'history-top';

    const badge = document.createElement('span');
    badge.className = 'qr-caption-badge';
    badge.textContent = entry.parsed.badge;

    const label = document.createElement('span');
    label.className = 'history-label';
    label.textContent = entry.parsed.label;

    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = entry.timeLabel;

    top.append(badge, label, time);

    const sub = document.createElement('div');
    sub.className = 'history-sub';
    sub.textContent = entry.parsed.subtitle;

    meta.append(top, sub);
    btn.append(thumb, meta);

    btn.addEventListener('click', () => {
      openActionSheet(entry);
    });

    els.historyList.appendChild(btn);
  }
}

function openActionSheet(item) {
  state.selectedItem = item;
  state.sheetOpen = 'action';
  tracker.setFrozen(true);

  const { parsed, raw } = item;
  els.sheetBadge.textContent = parsed.badge;
  els.sheetTitle.textContent = parsed.label;
  renderQrToCanvas(els.sheetQrCanvas, raw, { pixelSize: 180, quietModules: 2 });

  els.sheetPayload.innerHTML = '';
  if (parsed.type === 'wifi' && parsed.wifi) {
    const grid = document.createElement('div');
    grid.className = 'wifi-grid';
    const rows = [
      ['SSID', parsed.wifi.ssid || '—'],
      ['パスワード', parsed.wifi.password || '(なし)'],
      ['暗号化', parsed.wifi.security || '—'],
    ];
    for (const [k, v] of rows) {
      const row = document.createElement('div');
      row.className = 'wifi-row';
      const kEl = document.createElement('span');
      kEl.className = 'wifi-key';
      kEl.textContent = k;
      const vEl = document.createElement('span');
      vEl.className = 'wifi-val';
      vEl.textContent = v;
      row.append(kEl, vEl);
      grid.appendChild(row);
    }
    els.sheetPayload.appendChild(grid);
  } else {
    els.sheetPayload.textContent = raw;
  }

  if (parsed.canOpen && parsed.href) {
    els.btnOpenLink.href = parsed.href;
    els.btnOpenLink.hidden = false;
    els.btnOpenLink.textContent = '開く';
    els.sheetActions.classList.remove('is-single');
  } else {
    els.btnOpenLink.hidden = true;
    els.sheetActions.classList.add('is-single');
  }

  els.btnCopyPayload.textContent = parsed.type === 'wifi' && parsed.wifi?.password ? 'パスワードをコピー' : 'コピー';

  els.historySheet.classList.remove('is-open');
  els.historySheet.setAttribute('aria-hidden', 'true');
  els.actionSheet.classList.add('is-open');
  els.actionSheet.setAttribute('aria-hidden', 'false');
  els.sheetBackdrop.classList.add('is-open');
}

function openHistorySheet() {
  state.sheetOpen = 'history';
  renderHistoryList();
  els.actionSheet.classList.remove('is-open');
  els.actionSheet.setAttribute('aria-hidden', 'true');
  els.historySheet.classList.add('is-open');
  els.historySheet.setAttribute('aria-hidden', 'false');
  els.sheetBackdrop.classList.add('is-open');
}

function closeSheets() {
  state.sheetOpen = null;
  els.actionSheet.classList.remove('is-open');
  els.actionSheet.setAttribute('aria-hidden', 'true');
  els.historySheet.classList.remove('is-open');
  els.historySheet.setAttribute('aria-hidden', 'true');
  els.sheetBackdrop.classList.remove('is-open');

  tracker.setFrozen(state.frozen);
}

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

function showError(msg) {
  els.errorBox.textContent = msg;
  els.errorBox.hidden = false;
}

function hideError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = '';
}

function showToast(msg) {
  clearTimeout(toastTimer);
  els.toast.textContent = msg;
  els.toast.classList.add('is-visible');
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, 1600);
}

/* --------------------------------------------------------------------------
   Event Listeners
   -------------------------------------------------------------------------- */

function bindEvents() {
  els.btnStart.addEventListener('click', () => startCameraMode());
  els.btnStartDemo.addEventListener('click', () => startDemoMode());

  els.btnDemo.addEventListener('click', () => {
    if (state.mode === 'demo') {
      exitDemoMode();
    } else {
      startDemoMode();
    }
  });

  els.btnHistory.addEventListener('click', () => openHistorySheet());

  els.btnTheme.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'light' ? 'dark' : 'light');
  });

  els.btnCameraToggle.addEventListener('click', () => {
    if (state.mode !== 'camera') return;
    state.cameraVisible = !state.cameraVisible;
    state.peeking = false;
    tracker.setCameraVisible(state.cameraVisible);
    syncUi();
  });

  els.btnFreeze.addEventListener('click', () => {
    if (state.mode === 'idle') return;
    state.frozen = !state.frozen;
    tracker.setFrozen(state.frozen);
    syncUi();
  });

  els.btnZoom.addEventListener('click', () => {
    if (state.mode !== 'camera') return;
    state.zoomIndex = (state.zoomIndex + 1) % ZOOM_STEPS.length;
    applyZoom();
    syncUi();
  });

  const cancelPeek = () => {
    clearTimeout(peekTimer);
    if (state.peeking) {
      state.peeking = false;
      syncUi();
    }
  };

  els.stage.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.qr-quad, .qr-caption, .stage-overlay')) return;

    if (state.mode === 'camera' && !state.cameraVisible) {
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => {
        state.peeking = true;
        syncUi();
      }, 220);
    }
  });

  els.stage.addEventListener('pointermove', (ev) => {
    if (state.mode !== 'demo') return;
    const rect = els.stage.getBoundingClientRect();
    const nx = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((ev.clientY - rect.top) / rect.height) * 2 - 1;
    demoSim.setPointerNormalized(nx, ny);
  });

  els.stage.addEventListener('pointerup', cancelPeek);
  els.stage.addEventListener('pointercancel', cancelPeek);
  els.stage.addEventListener('pointerleave', () => {
    cancelPeek();
    if (state.mode === 'demo') {
      demoSim.resetPointer();
    }
  });

  els.sheetBackdrop.addEventListener('click', closeSheets);
  els.btnCloseAction.addEventListener('click', closeSheets);
  els.btnCloseHistory.addEventListener('click', closeSheets);

  els.btnCopyPayload.addEventListener('click', async () => {
    if (!state.selectedItem) return;
    const { parsed, raw } = state.selectedItem;
    const textToCopy = parsed.type === 'wifi' && parsed.wifi?.password ? parsed.wifi.password : raw;
    try {
      await navigator.clipboard.writeText(textToCopy);
      showToast('コピーしました');
    } catch {
      showToast('コピー失敗');
    }
  });

  els.toggleInstantOpen.addEventListener('change', (ev) => {
    state.instantOpen = Boolean(ev.target.checked);
    localStorage.setItem(STORAGE_KEYS.instantOpen, state.instantOpen ? '1' : '0');
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.sheetOpen) {
      closeSheets();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.mode === 'camera') {
      cancelPeek();
    }
  });

  window.addEventListener('beforeunload', () => {
    cancelAnimationFrame(rafId);
    stopCameraStream();
    detector.dispose();
  });
}

init();
