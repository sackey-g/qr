/**
 * Clean monochrome QR code canvas generator & safe payload parser.
 * Regenerates crisp vector-sharp QR modules so zero camera background leaks into stealth view.
 */

import qrcode from '../vendor/qrcode.mjs';
import { stringToBytes } from '../vendor/qrcode_UTF8.mjs';

// Enable full UTF-8 encoding for Japanese / Unicode QR payloads
qrcode.stringToBytes = stringToBytes;

const MAX_CACHE = 48;
const matrixCache = new Map();

/**
 * Encode string into a boolean module matrix (cached).
 * @param {string} text
 * @returns {{ count: number, isDark: (r: number, c: number) => boolean } | null}
 */
function getQrModel(text) {
  if (matrixCache.has(text)) {
    const val = matrixCache.get(text);
    // LRU touch
    matrixCache.delete(text);
    matrixCache.set(text, val);
    return val;
  }

  // Try Medium ECC first, fall back to Low ECC for very dense payloads
  const levels = ['M', 'L'];
  for (const ecc of levels) {
    try {
      const qr = qrcode(0, ecc);
      qr.addData(text, 'Byte');
      qr.make();
      const model = {
        count: qr.getModuleCount(),
        isDark: (r, c) => qr.isDark(r, c),
      };
      if (matrixCache.size >= MAX_CACHE) {
        const oldestKey = matrixCache.keys().next().value;
        matrixCache.delete(oldestKey);
      }
      matrixCache.set(text, model);
      return model;
    } catch {
      // Try next ECC level
    }
  }
  return null;
}

/**
 * Draw a crisp, quiet-zoned monochrome QR code onto a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.pixelSize=320]
 * @param {number} [opts.quietModules=2]
 * @param {string} [opts.fg='#111214']
 * @param {string} [opts.bg='#F7F7F5']
 */
export function renderQrToCanvas(canvas, text, opts = {}) {
  const pixelSize = opts.pixelSize ?? 320;
  const quietModules = opts.quietModules ?? 2;
  const fg = opts.fg ?? '#111214';
  const bg = opts.bg ?? '#F7F7F5';

  canvas.width = pixelSize;
  canvas.height = pixelSize;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, pixelSize, pixelSize);

  const model = getQrModel(text);
  if (!model) {
    // Fallback minimal badge if payload exceeds QR max capacity
    ctx.fillStyle = fg;
    ctx.font = `600 ${Math.round(pixelSize * 0.14)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('QR', pixelSize / 2, pixelSize / 2);
    return;
  }

  const totalModules = model.count + quietModules * 2;
  const cellSize = pixelSize / totalModules;

  ctx.fillStyle = fg;
  for (let r = 0; r < model.count; r++) {
    for (let c = 0; c < model.count; c++) {
      if (model.isDark(r, c)) {
        const x = Math.floor((c + quietModules) * cellSize);
        const y = Math.floor((r + quietModules) * cellSize);
        const nextX = Math.floor((c + 1 + quietModules) * cellSize);
        const nextY = Math.floor((r + 1 + quietModules) * cellSize);
        ctx.fillRect(x, y, Math.max(1, nextX - x), Math.max(1, nextY - y));
      }
    }
  }
}

/**
 * Safely parse a QR code raw payload into structured display metadata.
 * Only permits safe http/https/mailto/tel navigation schemes.
 * @param {string} raw
 */
export function parseQrPayload(raw) {
  const value = String(raw ?? '').trim();

  // HTTP(S) URL
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const host = url.hostname.replace(/^www\./i, '');
        const pathPreview = url.pathname && url.pathname !== '/' ? url.pathname : '';
        return {
          type: 'url',
          badge: 'URL',
          raw: value,
          href: url.href,
          label: host,
          subtitle: host + (pathPreview.length > 28 ? pathPreview.slice(0, 28) + '…' : pathPreview),
          canOpen: true,
        };
      }
    } catch {
      // Fall through to text
    }
  }

  // Wi-Fi configuration string: WIFI:T:WPA;S:MyNet;P:secret;;
  if (/^WIFI:/i.test(value)) {
    const ssidMatch = value.match(/(?:^|;)S:([^;]*)/i);
    const passMatch = value.match(/(?:^|;)P:([^;]*)/i);
    const encMatch = value.match(/(?:^|;)T:([^;]*)/i);
    const ssid = ssidMatch ? unescapeWifi(ssidMatch[1]) : 'Wi-Fi';
    const password = passMatch ? unescapeWifi(passMatch[1]) : '';
    const security = encMatch ? encMatch[1] : '';
    return {
      type: 'wifi',
      badge: 'Wi-Fi',
      raw: value,
      label: ssid || 'Wi-Fi',
      subtitle: security ? `${security} ネットワーク` : 'Wi-Fi ネットワーク',
      wifi: { ssid, password, security },
      canOpen: false,
    };
  }

  // Mailto
  if (/^mailto:/i.test(value)) {
    const address = value.replace(/^mailto:/i, '').split('?')[0];
    return {
      type: 'email',
      badge: 'メール',
      raw: value,
      href: value,
      label: address || 'メール',
      subtitle: address,
      canOpen: true,
    };
  }

  // Telephone
  if (/^tel:/i.test(value)) {
    const number = value.replace(/^tel:/i, '');
    return {
      type: 'tel',
      badge: '電話',
      raw: value,
      href: value,
      label: number || '電話',
      subtitle: number,
      canOpen: true,
    };
  }

  // Plain text
  const singleLine = value.replace(/\s+/g, ' ');
  const label = singleLine.length > 22 ? singleLine.slice(0, 21) + '…' : singleLine || 'テキスト';
  return {
    type: 'text',
    badge: 'テキスト',
    raw: value,
    label,
    subtitle: singleLine,
    canOpen: false,
  };
}

function unescapeWifi(str) {
  return str.replace(/\\([\\;,:"])/g, '$1');
}
