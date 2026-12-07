/**
 * Interactive 3D perspective demo generator.
 * Projects multiple virtual QR planes through a true 3D pinhole camera model
 * so Option B (3D perspective tracking) can be tested immediately without a physical camera.
 */

const DEMO_CARDS = [
  {
    rawValue: 'https://developer.mozilla.org/ja/docs/Web/API/Barcode_Detection_API',
    cx: -0.22,
    cy: -0.44,
    size: 0.29,
    phase: 0.0,
    baseTiltX: 0.24,
    baseTiltY: -0.34,
    baseTiltZ: -0.05,
  },
  {
    rawValue: 'https://github.com/sackey-g/qr',
    cx: 0.23,
    cy: 0.01,
    size: 0.31,
    phase: 1.9,
    baseTiltX: -0.18,
    baseTiltY: 0.36,
    baseTiltZ: 0.07,
  },
  {
    rawValue: 'WIFI:T:WPA;S:Metro-Free-WiFi;P:quiet-train-2026;;',
    cx: -0.14,
    cy: 0.44,
    size: 0.26,
    phase: 3.7,
    baseTiltX: 0.30,
    baseTiltY: 0.14,
    baseTiltZ: -0.03,
  },
];

/**
 * Rotate a 3D point around X, Y, Z axes and project via pinhole perspective.
 */
function projectCorner(lx, ly, card, t, pointerX, pointerY, stageW, stageH) {
  const rx = card.baseTiltX + Math.sin(t * 0.75 + card.phase) * 0.20 + pointerY * 0.38;
  const ry = card.baseTiltY + Math.cos(t * 0.62 + card.phase) * 0.26 + pointerX * 0.45;
  const rz = card.baseTiltZ + Math.sin(t * 0.45 + card.phase) * 0.08;

  // Local 3D point on card plane (z = 0)
  let x = lx;
  let y = ly;
  let z = 0;

  // Rotate Z
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  [x, y] = [x * cz - y * sz, x * sz + y * cz];

  // Rotate X
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  [y, z] = [y * cx - z * sx, y * sx + z * cx];

  // Rotate Y
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  [x, z] = [x * cy + z * sy, -x * sy + z * cy];

  // Gentle sway simulating train movement + subtle parallax
  const swayX = Math.sin(t * 0.55 + card.phase) * 0.045 - pointerX * 0.06;
  const swayY = Math.cos(t * 0.48 + card.phase) * 0.035 - pointerY * 0.05;

  const worldX = card.cx + swayX + x;
  const worldY = card.cy + swayY + y;
  const camDist = 2.15;
  const worldZ = camDist + z;

  const focal = Math.min(stageW, stageH) * 1.45;
  const sxOut = stageW * 0.5 + (worldX / worldZ) * focal;
  const syOut = stageH * 0.5 + (worldY / worldZ) * focal;

  return { x: sxOut, y: syOut };
}

export class DemoQrSimulator {
  constructor() {
    this.pointerX = 0;
    this.pointerY = 0;
    this.targetPointerX = 0;
    this.targetPointerY = 0;
    this.startTime = performance.now();
  }

  setPointerNormalized(nx, ny) {
    // nx, ny in [-1, 1]
    this.targetPointerX = Math.max(-1, Math.min(1, nx));
    this.targetPointerY = Math.max(-1, Math.min(1, ny));
  }

  resetPointer() {
    this.targetPointerX = 0;
    this.targetPointerY = 0;
  }

  /**
   * Generate simulated multi-QR detections with realistic 3D perspective quads.
   * @param {number} stageW
   * @param {number} stageH
   * @param {number} [now]
   */
  sample(stageW, stageH, now = performance.now()) {
    this.pointerX += (this.targetPointerX - this.pointerX) * 0.1;
    this.pointerY += (this.targetPointerY - this.pointerY) * 0.1;

    const t = (now - this.startTime) * 0.001;
    return DEMO_CARDS.map((card) => {
      const half = card.size * 0.5;
      const localCorners = [
        [-half, -half], // TL
        [half, -half],  // TR
        [half, half],   // BR
        [-half, half],  // BL
      ];
      return {
        rawValue: card.rawValue,
        cornerPoints: localCorners.map(([lx, ly]) =>
          projectCorner(lx, ly, card, t, this.pointerX, this.pointerY, stageW, stageH),
        ),
      };
    });
  }
}
