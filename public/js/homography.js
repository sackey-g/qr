/**
 * Exact 2D projective homography and quad geometry utilities
 * for mapping an SxS DOM plane onto 4 detected QR corner points via CSS matrix3d().
 */

/**
 * Signed area of a 4-point polygon in screen coordinates (+Y downward).
 * Positive means clockwise winding (TL -> TR -> BR -> BL).
 * @param {Array<{x: number, y: number}>} pts
 */
export function signedQuadArea(pts) {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

/**
 * Ensure 4 corners are wound clockwise in screen coordinates.
 * Preserves corner 0 (typically the top-left finder pattern).
 * @param {Array<{x: number, y: number}>} pts
 * @returns {Array<{x: number, y: number}>}
 */
export function ensureClockwise(pts) {
  const copy = pts.map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  if (signedQuadArea(copy) < 0) {
    return [copy[0], copy[3], copy[2], copy[1]];
  }
  return copy;
}

/**
 * Align incoming 4 corners to an existing tracked quad by testing all 4 cyclic rotations
 * and picking the one with minimal squared vertex distance.
 * Prevents sudden 90/180-degree flipping glitches while tracking.
 * @param {Array<{x: number, y: number}>} incoming
 * @param {Array<{x: number, y: number}>} previous
 * @returns {Array<{x: number, y: number}>}
 */
export function alignCornerRotation(incoming, previous) {
  const cw = ensureClockwise(incoming);
  if (!previous || previous.length !== 4) {
    return cw;
  }

  let bestShift = 0;
  let bestDist = Infinity;

  for (let shift = 0; shift < 4; shift++) {
    let dist = 0;
    for (let i = 0; i < 4; i++) {
      const a = cw[(i + shift) % 4];
      const b = previous[i];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      dist += dx * dx + dy * dy;
    }
    if (dist < bestDist) {
      bestDist = dist;
      bestShift = shift;
    }
  }

  if (bestShift === 0) return cw;
  return [
    cw[bestShift % 4],
    cw[(bestShift + 1) % 4],
    cw[(bestShift + 2) % 4],
    cw[(bestShift + 3) % 4],
  ];
}

/**
 * Compute quad centroid, average edge length, and bounding metrics.
 * @param {Array<{x: number, y: number}>} pts
 */
export function quadMetrics(pts) {
  let cx = 0;
  let cy = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < 4; i++) {
    const p = pts[i];
    cx += p.x;
    cy += p.y;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  cx /= 4;
  cy /= 4;

  let edgeSum = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    edgeSum += Math.hypot(b.x - a.x, b.y - a.y);
  }

  return {
    cx,
    cy,
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    avgEdge: edgeSum / 4,
  };
}

/**
 * Uniformly expand a small quad around its centroid to guarantee comfortable tap size
 * while preserving exact center position and 3D perspective tilt.
 * @param {Array<{x: number, y: number}>} pts
 * @param {number} minEdgePx
 * @param {number} maxBoost
 * @returns {Array<{x: number, y: number}>}
 */
export function scaleQuadToMinEdge(pts, minEdgePx = 78, maxBoost = 2.6) {
  if (minEdgePx <= 0) return pts;
  const m = quadMetrics(pts);
  if (m.avgEdge < 4 || m.avgEdge >= minEdgePx) {
    return pts;
  }
  const scale = Math.min(minEdgePx / m.avgEdge, maxBoost);
  return pts.map((p) => ({
    x: m.cx + (p.x - m.cx) * scale,
    y: m.cy + (p.y - m.cy) * scale,
  }));
}

/**
 * Verify that a clockwise quad is strictly convex (all cross products positive in +Y-down coords).
 * @param {Array<{x: number, y: number}>} pts
 */
export function isStrictlyConvexQuad(pts) {
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross <= 1e-2) {
      return false;
    }
  }
  return true;
}

/**
 * Compute CSS `matrix3d(...)` string mapping an SxS square element
 * (corners [0,0], [S,0], [S,S], [0,S] with transform-origin: 0 0)
 * onto arbitrary convex quad [q0, q1, q2, q3] in screen coordinates.
 *
 * Uses Paul Heckbert's closed-form unit-square-to-quad projective homography.
 * Returns null if the quad is degenerate or non-convex.
 *
 * @param {number} size
 * @param {Array<{x: number, y: number}>} rawPts
 * @returns {string | null}
 */
export function computeMatrix3d(size, rawPts) {
  if (!rawPts || rawPts.length !== 4 || size <= 0) return null;

  const pts = ensureClockwise(rawPts);
  if (!isStrictlyConvexQuad(pts)) {
    // Graceful axis-aligned fallback if a noisy frame produces a non-convex quad
    const m = quadMetrics(pts);
    const w = Math.max(m.width, 20);
    const h = Math.max(m.height, 20);
    return `matrix3d(${(w / size).toFixed(6)},0,0,0,0,${(h / size).toFixed(6)},0,0,0,0,1,0,${m.minX.toFixed(2)},${m.minY.toFixed(2)},0,1)`;
  }

  const [{ x: x0, y: y0 }, { x: x1, y: y1 }, { x: x2, y: y2 }, { x: x3, y: y3 }] = pts;

  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;

  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-6) return null;

  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;

  // Guard against vanishing line intersecting the quad interior
  if (1 + g <= 0.05 || 1 + h <= 0.05 || 1 + g + h <= 0.05) {
    const m = quadMetrics(pts);
    const w = Math.max(m.width, 20);
    const hVal = Math.max(m.height, 20);
    return `matrix3d(${(w / size).toFixed(6)},0,0,0,0,${(hVal / size).toFixed(6)},0,0,0,0,1,0,${m.minX.toFixed(2)},${m.minY.toFixed(2)},0,1)`;
  }

  const invS = 1 / size;
  const a = (x1 - x0 + g * x1) * invS;
  const b = (x3 - x0 + h * x3) * invS;
  const c = x0;
  const d = (y1 - y0 + g * y1) * invS;
  const e = (y3 - y0 + h * y3) * invS;
  const f = y0;
  const gp = g * invS;
  const hp = h * invS;

  const vals = [
    a, d, 0, gp,
    b, e, 0, hp,
    0, 0, 1, 0,
    c, f, 0, 1,
  ];

  for (let i = 0; i < vals.length; i++) {
    if (!Number.isFinite(vals[i])) return null;
  }

  return `matrix3d(${vals.map((v) => (Math.abs(v) < 1e-12 ? '0' : Number(v.toPrecision(10)))).join(',')})`;
}

/**
 * Map a point from a captured scan canvas back to stage viewport coordinates,
 * accounting for `object-fit: cover` and optional software digital crop zoom.
 *
 * @param {number} px - X in scan canvas pixels
 * @param {number} py - Y in scan canvas pixels
 * @param {object} meta
 * @param {number} meta.scanW - scan canvas width
 * @param {number} meta.scanH - scan canvas height
 * @param {number} meta.cropX - source video crop left in video pixels
 * @param {number} meta.cropY - source video crop top in video pixels
 * @param {number} meta.cropW - source video crop width in video pixels
 * @param {number} meta.cropH - source video crop height in video pixels
 * @param {number} meta.videoW - full videoWidth
 * @param {number} meta.videoH - full videoHeight
 * @param {number} meta.stageW - stage element clientWidth
 * @param {number} meta.stageH - stage element clientHeight
 * @param {number} meta.digitalZoom - CSS scale factor applied to the video preview (>= 1)
 */
export function mapScanPointToStage(px, py, meta) {
  // 1. Scan canvas pixel -> full video pixel
  const vx = meta.cropX + (px / meta.scanW) * meta.cropW;
  const vy = meta.cropY + (py / meta.scanH) * meta.cropH;

  // 2. Full video pixel -> unzoomed object-fit:cover stage pixel
  const coverScale = Math.max(meta.stageW / meta.videoW, meta.stageH / meta.videoH);
  const offsetX = (meta.stageW - meta.videoW * coverScale) * 0.5;
  const offsetY = (meta.stageH - meta.videoH * coverScale) * 0.5;

  const ux = vx * coverScale + offsetX;
  const uy = vy * coverScale + offsetY;

  // 3. Apply digital zoom around stage center (matches video CSS scale(digitalZoom))
  const z = meta.digitalZoom || 1;
  if (z === 1) {
    return { x: ux, y: uy };
  }
  const cx = meta.stageW * 0.5;
  const cy = meta.stageH * 0.5;
  return {
    x: cx + (ux - cx) * z,
    y: cy + (uy - cy) * z,
  };
}
