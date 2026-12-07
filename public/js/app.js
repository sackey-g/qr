/**
 * Main controller.
 * - Dual independent Worker pipeline: dedicated 30-60Hz 1:1 ROI tracking worker
 *   + background high-sensitivity discovery worker (zero stutter/cross-blocking)
 * - Off-main-thread ImageBitmap + OffscreenCanvas capture when supported (with canvas fallback)
 * - Exact capture timestamps to prevent stale-frame snap-backs
 * - Site-wide pinch & double-tap zoom lock for iOS Safari
 */

import { QrDetectorEngine } from './detector.js';
import {
  computeVisibleVideoRect,
  mapPatchPointToStage,
  stagePointToVideo,
} from './homography.js';
import { renderQrToCanvas } from './qr-renderer.js';
import { SpatialQrTracker } from './tracker.js';

const ZOOM_STEPS = [1.0, 1.5, 2.0, 3.0];
const STORAGE_KEYS = {
  instantOpen: 'qr_instant_open',
};

// Background discovery cadence while actively tracking ROIs (ms) — runs on a separate worker
const DISCOVERY_INTERVAL_TRACKING_MS = 450;
const MAX_ROI_TRACKS = 6;

const els = {
  statusLabel: document.getElementById('status-label'),
  btnStop: document.getElementById('btn-stop'),
  btnHistory: document.getElementById('btn-history'),
  historyCount: document.getElementById('history-count'),

  stage: document.getElementById('stage'),
  video: document.getElementById('camera-video'),
  qrLayer: document.getElementById('qr-layer'),
  idleOverlay: document.getElementById('idle-overlay'),
  btnStart: document.getElementById('btn-start'),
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
  active: false,
  cameraVisible: false,
  peeking: false,
  frozen: false,
  sheetOpen: null, // null | 'action' | 'history'
  selectedItem: null,
  zoomIndex: 0,
  hwZoomRange: null,
  instantOpen: localStorage.getItem(STORAGE_KEYS.instantOpen) === '1',
  stream: null,
  videoTrack: null,
  history: [],
  historySet: new Set(),
};

const detector = new QrDetectorEngine();

// Reusable offscreen canvas pool for ROI and fallback discovery
const fullCanvas = document.createElement('canvas');
const fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
const roiCanvases = Array.from({ length: MAX_ROI_TRACKS }, () => {
  const c = document.createElement('canvas');
  return { canvas: c, ctx: c.getContext('2d', { willReadFrequently: true }) };
});

let detectorReadyPromise = null;
let bitmapCropSupported = true;
let rafId = 0;
let lastFrameTime = performance.now();
let lastDiscoveryDispatch = 0;
let discoveryPassIndex = 0;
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
   Initialization & Global Zoom Prevention
   -------------------------------------------------------------------------- */

function init() {
  els.toggleInstantOpen.checked = state.instantOpen;
  disablePageZoom();
  bindEvents();
  startRenderLoop();

  detectorReadyPromise = detector.init().catch((err) => {
    console.warn('Detector warmup error:', err);
  });
}

function disablePageZoom() {
  // iOS Safari ignores viewport user-scalable=no; block gesture & multi-touch pinch events directly
  const prevent = (ev) => ev.preventDefault();
  document.addEventListener('gesturestart', prevent, { passive: false });
  document.addEventListener('gesturechange', prevent, { passive: false });
  document.addEventListener('gestureend', prevent, { passive: false });

  document.addEventListener(
    'touchmove',
    (ev) => {
      if (ev.touches && ev.touches.length > 1) {
        ev.preventDefault();
      }
    },
    { passive: false },
  );

  // Prevent trackpad / Ctrl+wheel pinch zoom on desktop browsers
  window.addEventListener(
    'wheel',
    (ev) => {
      if (ev.ctrlKey) {
        ev.preventDefault();
      }
    },
    { passive: false },
  );
}

/* --------------------------------------------------------------------------
   Camera Lifecycle (1080p + Continuous Autofocus)
   -------------------------------------------------------------------------- */

async function requestBestRearStream() {
  const attempts = [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 60, min: 24 },
      },
    },
    {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    },
    {
      audio: false,
      video: { facingMode: 'environment' },
    },
  ];

  let lastErr = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function startCameraMode() {
  hideError();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError('カメラを利用できません（HTTPSが必要）');
    return;
  }

  els.btnStart.disabled = true;

  try {
    await detectorReadyPromise;

    const stream = await requestBestRearStream();
    state.stream = stream;
    state.videoTrack = stream.getVideoTracks()[0] || null;

    await configureTrackCapabilities();

    els.video.srcObject = stream;
    await els.video.play();

    state.active = true;
    state.frozen = false;
    state.cameraVisible = false;
    state.zoomIndex = 0;
    lastDiscoveryDispatch = 0;
    discoveryPassIndex = 0;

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

function stopCameraMode() {
  clearTimeout(peekTimer);
  stopCameraStream();
  state.active = false;
  state.cameraVisible = false;
  state.peeking = false;
  state.frozen = false;
  state.zoomIndex = 0;

  els.video.style.transform = '';
  tracker.clear();
  tracker.setFrozen(false);
  tracker.setCameraVisible(false);
  syncUi();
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

async function configureTrackCapabilities() {
  state.hwZoomRange = null;
  if (!state.videoTrack || typeof state.videoTrack.getCapabilities !== 'function') return;

  try {
    const caps = state.videoTrack.getCapabilities();
    if (
      caps &&
      caps.zoom &&
      typeof caps.zoom.min === 'number' &&
      typeof caps.zoom.max === 'number' &&
      caps.zoom.max > caps.zoom.min
    ) {
      state.hwZoomRange = { min: caps.zoom.min, max: caps.zoom.max };
    }

    if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      await state.videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }
  } catch {
    // Ignore capability errors
  }
}

async function applyZoom() {
  const z = ZOOM_STEPS[state.zoomIndex];
  els.btnZoom.textContent = `${z.toFixed(1)}x`;

  if (!state.active) {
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
  if (!state.active || state.hwZoomRange) return 1;
  return ZOOM_STEPS[state.zoomIndex];
}

/* --------------------------------------------------------------------------
   Parallel Dual-Worker Scan Loop
   - Channel 1 (ROI Worker): runs non-stop at 30-60Hz on tight 1:1 ROI crops
   - Channel 2 (Discovery Worker): runs independently in background without
     ever stalling ROI tracking updates
   -------------------------------------------------------------------------- */

function startRenderLoop() {
  const tick = (now) => {
    const dt = (now - lastFrameTime) * 0.001;
    lastFrameTime = now;

    if (state.active && !state.frozen && !state.sheetOpen) {
      scheduleScans(now);
    }

    tracker.render(dt, now);
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

function scheduleScans(now) {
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
  const vis = computeVisibleVideoRect(videoW, videoH, stageW, stageH, digitalZoom);
  const roiHints = tracker.getActiveRoiHints(now);

  // 1. Dedicated fast ROI channel — fires every available frame with zero discovery stall
  if (roiHints.length > 0 && !detector.roiBusy) {
    runFastRoiPass(video, videoW, videoH, vis, roiHints, now);
  }

  // 2. Independent discovery channel — back-to-back when searching, periodic when tracking
  if (!detector.discoveryBusy) {
    const shouldDiscover =
      roiHints.length === 0 || now - lastDiscoveryDispatch >= DISCOVERY_INTERVAL_TRACKING_MS;
    if (shouldDiscover) {
      lastDiscoveryDispatch = now;
      runDiscoveryPass(video, videoW, videoH, vis, roiHints.length > 0, now);
    }
  }
}

async function runFastRoiPass(video, videoW, videoH, vis, roiHints, capturedAt) {
  const patches = [];
  const patchMeta = new Map();
  const count = Math.min(roiHints.length, MAX_ROI_TRACKS);

  for (let i = 0; i < count; i++) {
    const hint = roiHints[i];

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of hint.corners) {
      const vp = stagePointToVideo(pt.x, pt.y, vis);
      if (vp.x < minX) minX = vp.x;
      if (vp.x > maxX) maxX = vp.x;
      if (vp.y < minY) minY = vp.y;
      if (vp.y > maxY) maxY = vp.y;
    }

    const boxW = Math.max(24, maxX - minX);
    const boxH = Math.max(24, maxY - minY);
    const missBoost = 1 + hint.missCount * 0.4;
    const pad = Math.max(56, Math.max(boxW, boxH) * 0.65) * missBoost;

    const cropX = Math.max(0, Math.floor(minX - pad));
    const cropY = Math.max(0, Math.floor(minY - pad));
    const cropR = Math.min(videoW, Math.ceil(maxX + pad));
    const cropB = Math.min(videoH, Math.ceil(maxY + pad));
    const cropW = cropR - cropX;
    const cropH = cropB - cropY;

    if (cropW < 32 || cropH < 32) continue;

    // 1:1 native pixels for small/medium QRs; cap large close-up QRs at 280px for <3ms decode
    const maxRoiEdge = 280;
    const scale = Math.min(1, maxRoiEdge / Math.max(cropW, cropH));
    const scanW = Math.max(32, Math.round(cropW * scale));
    const scanH = Math.max(32, Math.round(cropH * scale));

    const slot = roiCanvases[i];
    if (slot.canvas.width !== scanW || slot.canvas.height !== scanH) {
      slot.canvas.width = scanW;
      slot.canvas.height = scanH;
    }
    slot.ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, scanW, scanH);

    const tag = hint.id;
    patchMeta.set(tag, { cropX, cropY, cropW, cropH, scanW, scanH });
    patches.push({
      canvas: slot.canvas,
      tag,
      mode: 'roi',
      isInverted: hint.isInverted,
    });
  }

  if (!patches.length) return;

  try {
    const batchResults = await detector.detectRoiBatch(patches);
    if (!batchResults || !state.active || state.frozen) return;

    const mapped = [];
    for (const entry of batchResults) {
      const meta = patchMeta.get(entry.tag);
      if (!meta) continue;
      if (!entry.results.length) {
        tracker.markRoiMiss(entry.tag);
        continue;
      }
      for (const det of entry.results) {
        mapped.push({
          rawValue: det.rawValue,
          isInverted: det.isInverted,
          cornerPoints: det.cornerPoints.map((pt) => mapPatchPointToStage(pt.x, pt.y, meta, vis)),
        });
      }
    }

    if (mapped.length) {
      tracker.ingest(mapped, capturedAt, performance.now());
    }
  } catch (err) {
    console.warn('ROI detect error:', err);
  }
}

async function runDiscoveryPass(video, videoW, videoH, vis, hasActiveTracks, capturedAt) {
  const maxVisibleEdge = Math.max(vis.visW, vis.visH);
  const needsCenterNativePass = !hasActiveTracks && maxVisibleEdge > 880 && discoveryPassIndex % 2 === 1;
  discoveryPassIndex += 1;

  let cropX;
  let cropY;
  let cropW;
  let cropH;
  let scanW;
  let scanH;

  if (needsCenterNativePass) {
    // Center 60% of visible viewport at 1:1 native sensor pixels for tiny distant QRs
    cropW = Math.min(videoW, vis.visW * 0.6);
    cropH = Math.min(videoH, vis.visH * 0.6);
    cropX = Math.max(0, Math.min(videoW - cropW, vis.visX + (vis.visW - cropW) * 0.5));
    cropY = Math.max(0, Math.min(videoH - cropH, vis.visY + (vis.visH - cropH) * 0.5));
    const cap = 960;
    const scale = Math.min(1, cap / Math.max(cropW, cropH));
    scanW = Math.max(64, Math.round(cropW * scale));
    scanH = Math.max(64, Math.round(cropH * scale));
  } else {
    // Full visible viewport strictly cropped to stage frame
    cropX = Math.max(0, vis.visX);
    cropY = Math.max(0, vis.visY);
    cropW = Math.min(videoW - cropX, vis.visW);
    cropH = Math.min(videoH - cropY, vis.visH);
    const maxLongEdge = detector.mode === 'native' ? 1280 : 960;
    const scale = Math.min(1, maxLongEdge / Math.max(cropW, cropH));
    scanW = Math.max(64, Math.round(cropW * scale));
    scanH = Math.max(64, Math.round(cropH * scale));
  }

  const sx = Math.floor(cropX);
  const sy = Math.floor(cropY);
  const sw = Math.max(32, Math.min(videoW - sx, Math.floor(cropW)));
  const sh = Math.max(32, Math.min(videoH - sy, Math.floor(cropH)));
  const meta = { cropX: sx, cropY: sy, cropW: sw, cropH: sh, scanW, scanH };

  let patch = null;

  // Prefer zero-main-thread-readback ImageBitmap transfer when Worker OffscreenCanvas is available
  if (bitmapCropSupported && detector.canUseBitmapInWorker) {
    try {
      const bitmap = await createImageBitmap(video, sx, sy, sw, sh);
      patch = { bitmap, width: scanW, height: scanH, tag: 'full', mode: 'full' };
    } catch {
      bitmapCropSupported = false;
    }
  }

  if (!patch) {
    if (fullCanvas.width !== scanW || fullCanvas.height !== scanH) {
      fullCanvas.width = scanW;
      fullCanvas.height = scanH;
    }
    fullCtx.drawImage(video, sx, sy, sw, sh, 0, 0, scanW, scanH);
    patch = { canvas: fullCanvas, tag: 'full', mode: 'full' };
  }

  try {
    const batchResults = await detector.detectDiscoveryBatch([patch]);
    if (!batchResults || !batchResults.length || !state.active || state.frozen) return;

    const rawDetections = batchResults[0].results;
    if (!rawDetections.length) return;

    const mapped = rawDetections.map((det) => ({
      rawValue: det.rawValue,
      isInverted: det.isInverted,
      cornerPoints: det.cornerPoints.map((pt) => mapPatchPointToStage(pt.x, pt.y, meta, vis)),
    }));

    tracker.ingest(mapped, capturedAt, performance.now());
  } catch (err) {
    console.warn('Discovery detect error:', err);
  }
}

/* --------------------------------------------------------------------------
   UI Sync
   -------------------------------------------------------------------------- */

function syncUi() {
  const isIdle = !state.active;

  els.btnStop.hidden = isIdle;
  els.stage.classList.toggle('is-idle', isIdle);
  els.idleOverlay.classList.toggle('is-hidden', !isIdle);
  els.stage.classList.toggle('is-camera-on', state.active && state.cameraVisible);
  els.stage.classList.toggle('is-peeking', state.active && !state.cameraVisible && state.peeking);
  els.stage.classList.toggle('is-frozen', state.frozen);

  els.btnCameraToggle.disabled = isIdle;
  els.btnCameraToggle.classList.toggle('is-active', state.active && state.cameraVisible);
  els.btnCameraToggle.setAttribute('aria-pressed', String(state.active && state.cameraVisible));
  els.labelCameraToggle.textContent = state.cameraVisible ? 'カメラ ON' : 'カメラ';

  els.btnFreeze.disabled = isIdle;
  els.btnFreeze.classList.toggle('is-active', state.frozen);
  els.btnFreeze.setAttribute('aria-pressed', String(state.frozen));
  els.labelFreeze.textContent = state.frozen ? '固定中' : '固定';

  els.btnZoom.disabled = isIdle;
  els.btnZoom.textContent = `${ZOOM_STEPS[state.zoomIndex].toFixed(1)}x`;

  updateStatusText(tracker.tracks.size);
}

function updateStatusText(activeCount) {
  if (!state.active) {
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

  els.btnCopyPayload.textContent =
    parsed.type === 'wifi' && parsed.wifi?.password ? 'パスワードをコピー' : 'コピー';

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
  els.btnStop.addEventListener('click', () => stopCameraMode());
  els.btnHistory.addEventListener('click', () => openHistorySheet());

  els.btnCameraToggle.addEventListener('click', () => {
    if (!state.active) return;
    state.cameraVisible = !state.cameraVisible;
    state.peeking = false;
    tracker.setCameraVisible(state.cameraVisible);
    syncUi();
  });

  els.btnFreeze.addEventListener('click', () => {
    if (!state.active) return;
    state.frozen = !state.frozen;
    tracker.setFrozen(state.frozen);
    syncUi();
  });

  els.btnZoom.addEventListener('click', () => {
    if (!state.active) return;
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

    if (state.active && !state.cameraVisible) {
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => {
        state.peeking = true;
        syncUi();
      }, 220);
    }
  });

  els.stage.addEventListener('pointerup', cancelPeek);
  els.stage.addEventListener('pointercancel', cancelPeek);
  els.stage.addEventListener('pointerleave', cancelPeek);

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
    if (document.hidden && state.active) {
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
