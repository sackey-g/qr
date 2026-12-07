/**
 * Clean monochrome QR code canvas generator & unified payload parser.
 * Recognizes full URLs, scheme-less domains (e.g. "example.com"), mailto/tel, Wi-Fi,
 * and makes plain text directly openable via web search without noisy type labels.
 */

import qrcode from '../vendor/qrcode.mjs';
import { stringToBytes } from '../vendor/qrcode_UTF8.mjs';

qrcode.stringToBytes = stringToBytes;

const MAX_CACHE = 48;
const matrixCache = new Map();

// Matches scheme-less domain/URLs such as "example.com", "sub.example.co.jp/path?a=1#h"
const BARE_URL_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?(?:[/?#]\S*)?$/i;

function getQrModel(text) {
  if (matrixCache.has(text)) {
    const val = matrixCache.get(text);
    matrixCache.delete(text);
    matrixCache.set(text, val);
    return val;
  }

  for (const ecc of ['M', 'L']) {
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

function tryParseUrl(candidate) {
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || !url.hostname.includes('.')) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Parse raw QR payload into display label and safe action href.
 * - Full URLs (`https://...`, `http://...`) and bare domains (`example.com/path`) open directly.
 * - `mailto:` and `tel:` open directly.
 * - `WIFI:...` parses SSID/password nicely (copy only).
 * - Any other text opens via Google Search so the Open button always works reliably.
 *
 * @param {string} raw
 */
export function parseQrPayload(raw) {
  const value = String(raw ?? '').trim();

  // 1. Explicit http(s) URL
  if (/^https?:\/\//i.test(value)) {
    const url = tryParseUrl(value);
    if (url) {
      const host = url.hostname.replace(/^www\./i, '');
      const pathPreview = url.pathname && url.pathname !== '/' ? url.pathname : '';
      return {
        type: 'url',
        raw: value,
        href: url.href,
        label: host,
        subtitle: host + (pathPreview.length > 28 ? pathPreview.slice(0, 28) + '…' : pathPreview),
        canOpen: true,
        isDirectLink: true,
      };
    }
  }

  // 2. Scheme-less URL / bare domain (e.g. "example.com", "www.example.com/foo")
  if (!/\s/.test(value) && BARE_URL_RE.test(value)) {
    const url = tryParseUrl(`https://${value}`);
    if (url) {
      const host = url.hostname.replace(/^www\./i, '');
      const pathPreview = url.pathname && url.pathname !== '/' ? url.pathname : '';
      return {
        type: 'url',
        raw: value,
        href: url.href,
        label: host,
        subtitle: host + (pathPreview.length > 28 ? pathPreview.slice(0, 28) + '…' : pathPreview),
        canOpen: true,
        isDirectLink: true,
      };
    }
  }

  // 3. Wi-Fi configuration string
  if (/^WIFI:/i.test(value)) {
    const ssidMatch = value.match(/(?:^|;)S:([^;]*)/i);
    const passMatch = value.match(/(?:^|;)P:([^;]*)/i);
    const encMatch = value.match(/(?:^|;)T:([^;]*)/i);
    const ssid = ssidMatch ? unescapeWifi(ssidMatch[1]) : 'Wi-Fi';
    const password = passMatch ? unescapeWifi(passMatch[1]) : '';
    const security = encMatch ? encMatch[1] : '';
    return {
      type: 'wifi',
      raw: value,
      label: ssid || 'Wi-Fi',
      subtitle: security ? `${security} Wi-Fi` : 'Wi-Fi',
      wifi: { ssid, password, security },
      canOpen: false,
      isDirectLink: false,
    };
  }

  // 4. Mailto
  if (/^mailto:/i.test(value)) {
    const address = value.replace(/^mailto:/i, '').split('?')[0];
    return {
      type: 'email',
      raw: value,
      href: value,
      label: address || value,
      subtitle: address || value,
      canOpen: true,
      isDirectLink: true,
    };
  }

  // 5. Telephone
  if (/^tel:/i.test(value)) {
    const number = value.replace(/^tel:/i, '');
    return {
      type: 'tel',
      raw: value,
      href: value,
      label: number || value,
      subtitle: number || value,
      canOpen: true,
      isDirectLink: true,
    };
  }

  // 6. Plain text (always safely openable via search)
  const singleLine = value.replace(/\s+/g, ' ');
  const label = singleLine.length > 24 ? singleLine.slice(0, 23) + '…' : singleLine || 'QR';
  return {
    type: 'text',
    raw: value,
    href: singleLine ? `https://www.google.com/search?q=${encodeURIComponent(singleLine)}` : '',
    label,
    subtitle: singleLine,
    canOpen: Boolean(singleLine),
    isDirectLink: false,
  };
}

function unescapeWifi(str) {
  return str.replace(/\\([\\;,:"])/g, '$1');
}
