/**
 * Module Web Worker running self-hosted ZXing WASM BarcodeDetector ponyfill
 * so iOS Safari and desktop browsers stay silky-smooth at 60fps.
 */

import {
  BarcodeDetector,
  setZXingModuleOverrides,
  prepareZXingModule,
} from '../vendor/ponyfill.js';

const wasmUrl = new URL('../vendor/zxing_reader.wasm', import.meta.url).href;

setZXingModuleOverrides({
  locateFile(path, prefix) {
    if (path.endsWith('.wasm')) {
      return wasmUrl;
    }
    return prefix + path;
  },
});

let detector = null;
let readyPromise = null;

async function ensureReady() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    await prepareZXingModule();
    detector = new BarcodeDetector({ formats: ['qr_code'] });
  })();
  return readyPromise;
}

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      await ensureReady();
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === 'detect') {
    try {
      await ensureReady();
      const imageData = new ImageData(new Uint8ClampedArray(msg.buffer), msg.width, msg.height);
      const rawResults = await detector.detect(imageData);
      const results = rawResults
        .filter((r) => r && r.rawValue && Array.isArray(r.cornerPoints) && r.cornerPoints.length === 4)
        .map((r) => ({
          rawValue: r.rawValue,
          cornerPoints: r.cornerPoints.map((p) => ({ x: p.x, y: p.y })),
        }));
      self.postMessage({ type: 'result', id: msg.id, results });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
  }
});
