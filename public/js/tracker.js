/**
 * Multi-QR 3D Spatial Tracker.
 * Maintains stable identities, snappy 60fps adaptive smoothing, velocity-assisted ROI hints,
 * perspective matrix3d rendering, horizontal domain labels, lost-frame grace periods, and freeze mode.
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
   * Return active track hints for fast 1:1 ROI cropping in the scanner loop.
   * @param {number} [now]
   */
  getActiveRoiHints(now = performance.now()) {
    const hints = [];
    for (const track of this.tracks.values()) {
      if (now - track.lastSeen > HOLD_SOLID_MS * 1.15) continue;
      const dtLead = Math.min(0.05, Math.max(0, (now - track.lastSeen) * 0.001));
      const corners = track.targetCorners.map((p) => ({
        x: p.x + track.vx * dtLead * 0.55,
        y: p.y + track.vy * dtLead * 0.55,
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

  /**
   * Record that an ROI fast pass missed a specific track so its next ROI can widen slightly.
   * @param {string} trackId
   */
  markRoiMiss(trackId) {
    const track = this.tracks.get(trackId);
    if (track) {
      track.roiMissCount = Math.min(track.roiMissCount + 1, 4);
    }
  }

  /**
   * Ingest detections in stage coordinates.
   * @param {Array<{ rawValue: string, isInverted?: boolean, cornerPoints: Array<{x: number, y: number}> }>} detections
   * @param {number} [now]
   */
  ingest(detections, now = performance.now()) {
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
        const prevMetrics = quadMetrics(bestTrack.targetCorners);
        const dtSec = Math.max(0.012, (now - bestTrack.lastSeen) * 0.001);
        const instVx = (incomingMetrics.cx - prevMetrics.cx) / dtSec;
        const instVy = (incomingMetrics.cy - prevMetrics.cy) / dtSec;

        // Smooth velocity estimate for ROI prediction
        bestTrack.vx = bestTrack.vx * 0.55 + instVx * 0.45;
        bestTrack.vy = bestTrack.vy * 0.55 + instVy * 0.45;
        bestTrack.targetCorners = alignCornerRotation(incomingCw, bestTrack.targetCorners);
        bestTrack.lastSeen = now;
        bestTrack.seenCount += 1;
        bestTrack.roiMissCount = 0;
        if (det.isInverted !== undefined) {
          bestTrack.isInverted = Boolean(det.isInverted);
        }
      } else {
        const track = this._createTrack(raw, incomingCw, Boolean(det.isInverted), now);
        this.tracks.set(track.id, track);
        usedTrackIds.add(track.id);
        this.onFirstSeen?.({ raw: track.raw, parsed: track.parsed });
      }
    }
  }

  _createTrack(raw, corners, isInverted, now) {
    const id = `qr-${this.nextInstanceSeq++}`;
    const parsed = parseQrPayload(raw);

    const quadEl = document.createElement('button');
    quadEl.type = 'button';
    quadEl.className = 'qr-quad';
    quadEl.setAttribute('aria-label', `${parsed.badge}: ${parsed.label}`);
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

    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'qr-caption-badge';
    badgeSpan.textContent = parsed.badge;

    const textSpan = document.createElement('span');
    textSpan.className = 'qr-caption-text';
    textSpan.textContent = parsed.label;

    captionEl.append(badgeSpan, textSpan);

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
    return {
      id,
      raw,
      parsed,
      isInverted,
      quadEl,
      captionEl,
      createdAt: now,
      lastSeen: now,
      seenCount: 1,
      roiMissCount: 0,
      vx: 0,
      vy: 0,
      targetCorners: initialCorners,
      displayCorners: initialCorners.map((p) => ({ x: p.x, y: p.y })),
    };
  }

  /**
   * Advance 60fps animation frame: snappy adaptive smoothing, matrix3d update, TTL fade.
   * @param {number} dtSec
   * @param {number} [now]
   */
  render(dtSec, now = performance.now()) {
    const clampedDt = Math.min(Math.max(dtSec, 0.001), 0.1);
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
        let maxVertexDelta = 0;
        for (let i = 0; i < 4; i++) {
          const d = Math.hypot(
            track.targetCorners[i].x - track.displayCorners[i].x,
            track.targetCorners[i].y - track.displayCorners[i].y,
          );
          if (d > maxVertexDelta) maxVertexDelta = d;
        }

        // Tiny sub-pixel deadzone prevents stationary shimmer while keeping motion ultra-snappy
        if (maxVertexDelta >= 0.65) {
          const speed = maxVertexDelta > 26 ? 38 : maxVertexDelta > 8 ? 26 : 16;
          const alpha = 1 - Math.exp(-clampedDt * speed);

          for (let i = 0; i < 4; i++) {
            track.displayCorners[i].x += (track.targetCorners[i].x - track.displayCorners[i].x) * alpha;
            track.displayCorners[i].y += (track.targetCorners[i].y - track.displayCorners[i].y) * alpha;
          }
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
      const capX = Math.max(76, Math.min(stageW - 76, m.cx));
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
