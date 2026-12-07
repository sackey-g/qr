/**
 * Multi-QR 3D Spatial Tracker with One Euro Filter (1€ Filter) and stale-frame protection.
 * Eliminates corner quantization wobble when holding steady while keeping near-zero lag during motion.
 */

import {
  alignCornerRotation,
  computeMatrix3d,
  ensureClockwise,
  quadMetrics,
  scaleQuadToMinEdge,
} from './homography.js';
import { parseQrPayload, renderQrToCanvas } from './qr-renderer.js';

const QUAD_BASE_SIZE = 200;
const HOLD_SOLID_MS = 850;
const GRACE_TOTAL_MS = 2100;
const MATCH_MAX_DIST = 280;

/**
 * 1D One Euro Filter (Casiez et al.) for jitter-free, low-latency spatial tracking.
 */
class OneEuro1D {
  constructor(minCutoff = 1.9, beta = 0.042, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
  }

  _alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  reset(x) {
    this.xPrev = x;
    this.dxPrev = 0;
  }

  filter(x, dt) {
    if (this.xPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      return x;
    }
    const safeDt = Math.max(dt, 1 / 240);
    const dx = (x - this.xPrev) / safeDt;
    const aD = this._alpha(this.dCutoff, safeDt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this._alpha(cutoff, safeDt);
    const xHat = aX * x + (1 - aX) * this.xPrev;
    this.xPrev = xHat;
    this.dxPrev = dxHat;
    return xHat;
  }
}

export class SpatialQrTracker {
  /**
   * @param {object} options
   * @param {HTMLElement} options.layerEl
   * @param {(item: { raw: string, parsed: ReturnType<typeof parseQrPayload> }) => void} options.onSelect
   * @param {(item: { raw: string, parsed: ReturnType<typeof parseQrPayload> }) => void} options.onFirstSeen
   * @param {(count: number) => void} options.onActiveCountChange
   */
  constructor({ layerEl, onSelect, onFirstSeen, onActiveCountChange }) {
    this.layerEl = layerEl;
    this.onSelect = onSelect;
    this.onFirstSeen = onFirstSeen;
    this.onActiveCountChange = onActiveCountChange;

    /** @type {Map<string, object>} */
    this.tracks = new Map();
    this.nextInstanceSeq = 1;
    this.frozen = false;
    this.cameraVisible = false;
    this.currentMinEdge = 82;
    this.lastActiveCount = 0;
  }

  setFrozen(frozen) {
    this.frozen = frozen;
    const now = performance.now();
    if (!frozen) {
      for (const track of this.tracks.values()) {
        track.lastSeen = now;
      }
    }
  }

  setCameraVisible(visible) {
    this.cameraVisible = visible;
  }

  clear() {
    for (const track of this.tracks.values()) {
      track.quadEl.remove();
      track.captionEl.remove();
    }
    this.tracks.clear();
    this._emitCount(0);
  }

  /**
   * Return active track hints for fast 1:1 ROI cropping.
   * @param {number} [now]
   */
  getActiveRoiHints(now = performance.now()) {
    const hints = [];
    for (const track of this.tracks.values()) {
      if (now - track.lastSeen > HOLD_SOLID_MS * 1.15) continue;
      const dtLead = Math.min(0.045, Math.max(0, (now - track.lastCapturedAt) * 0.001));
      const corners = track.targetCorners.map((p) => ({
        x: p.x + track.vx * dtLead * 0.65,
        y: p.y + track.vy * dtLead * 0.65,
      }));
      hints.push({
        id: track.id,
        raw: track.raw,
        isInverted: track.isInverted,
        missCount: track.roiMissCount,
        corners,
      });
    }
    return hints;
  }

  markRoiMiss(trackId) {
    const track = this.tracks.get(trackId);
    if (track) {
      track.roiMissCount = Math.min(track.roiMissCount + 1, 4);
    }
  }

  /**
   * Ingest detections in stage coordinates tagged with their exact video capture timestamp.
   * Rejects stale discovery frames so slower full-frame scans never pull a QR backward in time.
   *
   * @param {Array<{ rawValue: string, isInverted?: boolean, cornerPoints: Array<{x: number, y: number}> }>} detections
   * @param {number} capturedAt - performance.now() when the source video frame was grabbed
   * @param {number} [now]
   */
  ingest(detections, capturedAt, now = performance.now()) {
    if (this.frozen) return;

    const usedTrackIds = new Set();

    for (const det of detections) {
      if (!det || !det.rawValue || !det.cornerPoints || det.cornerPoints.length !== 4) {
        continue;
      }

      const raw = det.rawValue;
      const incomingCw = ensureClockwise(det.cornerPoints);
      const incomingMetrics = quadMetrics(incomingCw);

      let bestTrack = null;
      let bestDist = Infinity;
      for (const [id, track] of this.tracks.entries()) {
        if (usedTrackIds.has(id) || track.raw !== raw) continue;
        const tm = quadMetrics(track.targetCorners);
        const dist = Math.hypot(incomingMetrics.cx - tm.cx, incomingMetrics.cy - tm.cy);
        if (dist < MATCH_MAX_DIST && dist < bestDist) {
          bestDist = dist;
          bestTrack = track;
        }
      }

      if (bestTrack) {
        usedTrackIds.add(bestTrack.id);

        // Ignore stale frame positions (e.g. a slower discovery scan finishing after a fresher ROI update)
        if (capturedAt < bestTrack.lastCapturedAt - 2) {
          bestTrack.lastSeen = Math.max(bestTrack.lastSeen, now);
          continue;
        }

        const prevMetrics = quadMetrics(bestTrack.targetCorners);
        const dtSec = Math.max(0.012, (capturedAt - bestTrack.lastCapturedAt) * 0.001);
        const instVx = (incomingMetrics.cx - prevMetrics.cx) / dtSec;
        const instVy = (incomingMetrics.cy - prevMetrics.cy) / dtSec;

        bestTrack.vx = bestTrack.vx * 0.5 + instVx * 0.5;
        bestTrack.vy = bestTrack.vy * 0.5 + instVy * 0.5;
        bestTrack.targetCorners = alignCornerRotation(incomingCw, bestTrack.targetCorners);
        bestTrack.lastCapturedAt = capturedAt;
        bestTrack.lastSeen = now;
        bestTrack.seenCount += 1;
        bestTrack.roiMissCount = 0;
        if (det.isInverted !== undefined) {
          bestTrack.isInverted = Boolean(det.isInverted);
        }
      } else {
        const track = this._createTrack(raw, incomingCw, Boolean(det.isInverted), capturedAt, now);
        this.tracks.set(track.id, track);
        usedTrackIds.add(track.id);
        this.onFirstSeen?.({ raw: track.raw, parsed: track.parsed });
      }
    }
  }

  _createTrack(raw, corners, isInverted, capturedAt, now) {
    const id = `qr-${this.nextInstanceSeq++}`;
    const parsed = parseQrPayload(raw);

    const quadEl = document.createElement('button');
    quadEl.type = 'button';
    quadEl.className = 'qr-quad';
    quadEl.setAttribute('aria-label', parsed.label);
    quadEl.style.width = `${QUAD_BASE_SIZE}px`;
    quadEl.style.height = `${QUAD_BASE_SIZE}px`;

    const canvas = document.createElement('canvas');
    canvas.className = 'qr-quad-canvas';
    renderQrToCanvas(canvas, raw, { pixelSize: 320, quietModules: 2 });
    quadEl.appendChild(canvas);

    const captionEl = document.createElement('button');
    captionEl.type = 'button';
    captionEl.className = 'qr-caption';
    captionEl.setAttribute('aria-label', parsed.label);

    const textSpan = document.createElement('span');
    textSpan.className = 'qr-caption-text';
    textSpan.textContent = parsed.label;

    captionEl.append(textSpan);

    const handleActivate = (ev) => {
      ev.stopPropagation();
      quadEl.classList.add('is-selected');
      setTimeout(() => quadEl.classList.remove('is-selected'), 240);
      this.onSelect?.({ raw, parsed });
    };

    quadEl.addEventListener('click', handleActivate);
    captionEl.addEventListener('click', handleActivate);

    this.layerEl.append(quadEl, captionEl);

    const initialCorners = corners.map((p) => ({ x: p.x, y: p.y }));
    const filters = initialCorners.map((p) => {
      const fx = new OneEuro1D(1.9, 0.042, 1.0);
      const fy = new OneEuro1D(1.9, 0.042, 1.0);
      fx.reset(p.x);
      fy.reset(p.y);
      return { fx, fy };
    });

    return {
      id,
      raw,
      parsed,
      isInverted,
      quadEl,
      captionEl,
      createdAt: now,
      lastCapturedAt: capturedAt,
      lastSeen: now,
      seenCount: 1,
      roiMissCount: 0,
      vx: 0,
      vy: 0,
      filters,
      targetCorners: initialCorners,
      displayCorners: initialCorners.map((p) => ({ x: p.x, y: p.y })),
    };
  }

  /**
   * Advance 60fps animation frame with One Euro filtering & GPU matrix3d updates.
   * @param {number} dtSec
   * @param {number} [now]
   */
  render(dtSec, now = performance.now()) {
    const clampedDt = Math.min(Math.max(dtSec, 0.004), 0.05);
    const stageW = this.layerEl.clientWidth || 360;
    const stageH = this.layerEl.clientHeight || 560;

    const desiredMinEdge = this.cameraVisible ? 0 : 82;
    this.currentMinEdge += (desiredMinEdge - this.currentMinEdge) * (1 - Math.exp(-clampedDt * 14));

    const toDelete = [];

    for (const [id, track] of this.tracks.entries()) {
      const ageSinceSeen = this.frozen ? 0 : now - track.lastSeen;
      if (ageSinceSeen > GRACE_TOTAL_MS) {
        toDelete.push(id);
        continue;
      }

      if (!this.frozen) {
        for (let i = 0; i < 4; i++) {
          const target = track.targetCorners[i];
          const f = track.filters[i];
          track.displayCorners[i].x = f.fx.filter(target.x, clampedDt);
          track.displayCorners[i].y = f.fy.filter(target.y, clampedDt);
        }
      }

      const renderCorners =
        this.currentMinEdge > 2
          ? scaleQuadToMinEdge(track.displayCorners, this.currentMinEdge, 2.8)
          : track.displayCorners;

      const introAlpha = Math.min(1, (now - track.createdAt) / 110);
      let visibilityAlpha = 1;
      if (ageSinceSeen > HOLD_SOLID_MS) {
        const fadeProgress = (ageSinceSeen - HOLD_SOLID_MS) / (GRACE_TOTAL_MS - HOLD_SOLID_MS);
        visibilityAlpha = Math.max(0.12, 1 - fadeProgress * 0.88);
      }
      const opacity = introAlpha * visibilityAlpha;

      const matrix = computeMatrix3d(QUAD_BASE_SIZE, renderCorners);
      if (matrix) {
        track.quadEl.style.transform = matrix;
        track.quadEl.style.opacity = opacity.toFixed(3);
      }

      const m = quadMetrics(renderCorners);
      if (!track.halfCapW) {
        const w = track.captionEl.offsetWidth;
        if (w > 0) track.halfCapW = Math.max(48, w * 0.5 + 10);
      }
      const halfCapW = track.halfCapW || 96;
      const capX = Math.max(halfCapW, Math.min(stageW - halfCapW, m.cx));
      const capY = Math.max(24, Math.min(stageH - 36, m.maxY + 12));
      track.captionEl.style.transform = `translate3d(${capX.toFixed(1)}px, ${capY.toFixed(1)}px, 0) translate(-50%, 0)`;
      track.captionEl.style.opacity = (opacity * 0.96).toFixed(3);
      track.quadEl.classList.toggle('is-camera-overlay', this.cameraVisible);
      track.quadEl.classList.toggle('is-fading', ageSinceSeen > HOLD_SOLID_MS);
    }

    for (const id of toDelete) {
      const track = this.tracks.get(id);
      if (track) {
        track.quadEl.remove();
        track.captionEl.remove();
        this.tracks.delete(id);
      }
    }

    this._emitCount(this.tracks.size);
  }

  _emitCount(count) {
    if (count !== this.lastActiveCount) {
      this.lastActiveCount = count;
      this.onActiveCountChange?.(count);
    }
  }
}
