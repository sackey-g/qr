/**
 * Multi-QR 3D Spatial Tracker.
 * Maintains stable identities, 60fps adaptive smoothing, perspective matrix3d rendering,
 * horizontal domain labels, lost-frame grace periods, and freeze mode.
 */

import {
  alignCornerRotation,
  computeMatrix3d,
  ensureClockwise,
  quadMetrics,
  scaleQuadToMinEdge,
} from './homography.js';
import { parseQrPayload, renderQrToCanvas } from './qr-renderer.js';

const QUAD_BASE_SIZE = 200; // Logical CSS size of the warped DOM element (px)
const HOLD_SOLID_MS = 950;  // Keep full opacity for brief focus loss / train jolts
const GRACE_TOTAL_MS = 2300; // Fade out gracefully before removing
const MATCH_MAX_DIST = 280; // Max centroid distance for same-payload instance matching

export class SpatialQrTracker {
  /**
   * @param {object} options
   * @param {HTMLElement} options.layerEl - Container overlay inside the stealth frame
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
      // Refresh timestamps so held items don't immediately disappear on unfreeze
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
   * Ingest a new batch of detections in stage coordinates.
   * @param {Array<{ rawValue: string, cornerPoints: Array<{x: number, y: number}> }>} detections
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

      // Find best matching existing track with the same rawValue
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
        bestTrack.targetCorners = alignCornerRotation(incomingCw, bestTrack.targetCorners);
        bestTrack.lastSeen = now;
        bestTrack.seenCount += 1;
      } else {
        const track = this._createTrack(raw, incomingCw, now);
        this.tracks.set(track.id, track);
        usedTrackIds.add(track.id);
        this.onFirstSeen?.({ raw: track.raw, parsed: track.parsed });
      }
    }
  }

  _createTrack(raw, corners, now) {
    const id = `qr-${this.nextInstanceSeq++}`;
    const parsed = parseQrPayload(raw);

    // 3D-warped QR plane element
    const quadEl = document.createElement('button');
    quadEl.type = 'button';
    quadEl.className = 'qr-quad';
    quadEl.setAttribute('aria-label', `${parsed.badge}: ${parsed.label} を選択`);
    quadEl.style.width = `${QUAD_BASE_SIZE}px`;
    quadEl.style.height = `${QUAD_BASE_SIZE}px`;

    const canvas = document.createElement('canvas');
    canvas.className = 'qr-quad-canvas';
    renderQrToCanvas(canvas, raw, { pixelSize: 320, quietModules: 2 });
    quadEl.appendChild(canvas);

    // Horizontal legible caption chip anchored below the 3D quad
    const captionEl = document.createElement('button');
    captionEl.type = 'button';
    captionEl.className = 'qr-caption';
    captionEl.setAttribute('aria-label', `${parsed.label} を開く`);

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
      setTimeout(() => quadEl.classList.remove('is-selected'), 260);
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
      quadEl,
      captionEl,
      createdAt: now,
      lastSeen: now,
      seenCount: 1,
      targetCorners: initialCorners,
      displayCorners: initialCorners.map((p) => ({ x: p.x, y: p.y })),
    };
  }

  /**
   * Advance 60fps animation frame: smooth corners, apply matrix3d, manage TTL fades.
   * @param {number} dtSec - Delta seconds since last render
   * @param {number} now - performance.now()
   */
  render(dtSec, now = performance.now()) {
    const clampedDt = Math.min(Math.max(dtSec, 0.001), 0.1);
    const stageW = this.layerEl.clientWidth || 360;
    const stageH = this.layerEl.clientHeight || 560;

    // Smoothly transition min-tap-size boost between Stealth (82px) and Camera ON (1:1 exact fit)
    const desiredMinEdge = this.cameraVisible ? 0 : 82;
    this.currentMinEdge += (desiredMinEdge - this.currentMinEdge) * (1 - Math.exp(-clampedDt * 12));

    const toDelete = [];

    for (const [id, track] of this.tracks.entries()) {
      const ageSinceSeen = this.frozen ? 0 : now - track.lastSeen;
      if (ageSinceSeen > GRACE_TOTAL_MS) {
        toDelete.push(id);
        continue;
      }

      // Compute adaptive corner smoothing (snappy on fast motion, rock-steady when still)
      if (!this.frozen) {
        let maxVertexDelta = 0;
        for (let i = 0; i < 4; i++) {
          const d = Math.hypot(
            track.targetCorners[i].x - track.displayCorners[i].x,
            track.targetCorners[i].y - track.displayCorners[i].y,
          );
          if (d > maxVertexDelta) maxVertexDelta = d;
        }
        const speed = maxVertexDelta > 36 ? 26 : maxVertexDelta > 10 ? 18 : 11;
        const alpha = 1 - Math.exp(-clampedDt * speed);

        for (let i = 0; i < 4; i++) {
          track.displayCorners[i].x += (track.targetCorners[i].x - track.displayCorners[i].x) * alpha;
          track.displayCorners[i].y += (track.targetCorners[i].y - track.displayCorners[i].y) * alpha;
        }
      }

      // Apply stealth min-size boost while preserving exact 3D tilt & centroid
      const renderCorners =
        this.currentMinEdge > 2
          ? scaleQuadToMinEdge(track.displayCorners, this.currentMinEdge, 2.7)
          : track.displayCorners;

      // Fade in smoothly on appearance, fade out gently after HOLD_SOLID_MS
      const introAlpha = Math.min(1, (now - track.createdAt) / 140);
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

      // Position crisp horizontal caption below the quad, clamped inside the frame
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
