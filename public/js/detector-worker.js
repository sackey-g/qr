/**
 * Module Web Worker running self-hosted ZXing WASM directly.
 * Supports both raw RGBA ArrayBuffer jobs and zero-main-thread-readback ImageBitmap jobs
 * (via Worker OffscreenCanvas when supported).
 */

import {
  prepareZXingModule,
  readBarcodesFromImageData,
  setZXingModuleOverrides,
} from '../vendor/zxing/reader/index.js';

const wasmUrl = new URL('../vendor/zxing/zxing_reader.wasm', import.meta.url).href;

setZXingModuleOverrides({
  locateFile(path, prefix) {
    if (path.endsWith('.wasm')) {
      return wasmUrl;
    }
    return prefix + path;
  },
});

const FULL_OPTIONS = {
  formats: ['QRCode'],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
  downscaleFactor: 2,
  downscaleThreshold: 640,
  binarizer: 'LocalAverage',
  maxNumberOfSymbols: 10,
  textMode: 'Plain',
};

let readyPromise = null;
let offscreen = null;
let offscreenCtx = null;

function ensureReady() {
  if (!readyPromise) {
    readyPromise = prepareZXingModule({ fireImmediately: true });
  }
  return readyPromise;
}

function bitmapToImageData(bitmap, width, height) {
  if (!offscreen) {
    offscreen = new OffscreenCanvas(width, height);
    offscreenCtx = offscreen.getContext('2d', { willReadFrequently: true });
  }
  if (offscreen.width !== width || offscreen.height !== height) {
    offscreen.width = width;
    offscreen.height = height;
  }
  offscreenCtx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return offscreenCtx.getImageData(0, 0, width, height);
}

function formatResults(rawResults) {
  const out = [];
  for (let i = 0; i < rawResults.length; i++) {
    const r = rawResults[i];
    if (!r || !r.isValid || !r.text || !r.position) continue;
    const { topLeft, topRight, bottomRight, bottomLeft } = r.position;
    if (!topLeft || !topRight || !bottomRight || !bottomLeft) continue;
    out.push({
      rawValue: r.text,
      isInverted: Boolean(r.isInverted),
      cornerPoints: [
        { x: topLeft.x, y: topLeft.y },
        { x: topRight.x, y: topRight.y },
        { x: bottomRight.x, y: bottomRight.y },
        { x: bottomLeft.x, y: bottomLeft.y },
      ],
    });
  }
  return out;
}

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      await ensureReady();
      const canOffscreen =
        typeof OffscreenCanvas !== 'undefined' &&
        Boolean(new OffscreenCanvas(2, 2).getContext('2d'));
      self.postMessage({ type: 'ready', canOffscreen });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === 'detectBatch') {
    try {
      await ensureReady();
      const batchResults = [];

      for (let i = 0; i < msg.jobs.length; i++) {
        const job = msg.jobs[i];
        let imageData;
        if (job.bitmap) {
          imageData = bitmapToImageData(job.bitmap, job.width, job.height);
        } else {
          imageData = new ImageData(new Uint8ClampedArray(job.buffer), job.width, job.height);
        }

        const options =
          job.mode === 'roi'
            ? {
                formats: ['QRCode'],
                tryHarder: true,
                tryRotate: false,
                tryInvert: Boolean(job.isInverted),
                tryDownscale: false,
                binarizer: 'LocalAverage',
                maxNumberOfSymbols: 1,
                textMode: 'Plain',
              }
            : FULL_OPTIONS;

        const raw = await readBarcodesFromImageData(imageData, options);
        batchResults.push({
          tag: job.tag,
          results: formatResults(raw),
        });
      }

      self.postMessage({ type: 'batchResult', id: msg.id, batchResults });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
  }
});
