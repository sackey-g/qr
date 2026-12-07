/**
 * Dual-channel hybrid QR detector engine:
 * - Separate ROI tracking worker and Discovery worker so heavy full-frame discovery scans
 *   NEVER stall 30-60Hz ROI tracking updates on iPhone Safari!
 * - Uses native window.BarcodeDetector when supported (Android Chrome),
 *   and dual self-hosted ZXing WASM Web Workers on iOS Safari / Desktop.
 */

class WorkerChannel {
  constructor() {
    this.worker = null;
    this.canOffscreen = false;
    this.busy = false;
    this.pendingId = 0;
    this.pendingResolve = null;
    this.pendingReject = null;
  }

  init() {
    return new Promise((resolve, reject) => {
      const workerUrl = new URL('./detector-worker.js', import.meta.url);
      const worker = new Worker(workerUrl, { type: 'module' });
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error('Worker init timeout'));
      }, 9000);

      worker.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'ready') {
          clearTimeout(timeout);
          this.worker = worker;
          this.canOffscreen = Boolean(msg.canOffscreen);
          worker.onmessage = (e) => this._onMessage(e);
          worker.onerror = (err) => this._onError(err);
          resolve();
        } else if (msg.type === 'error' && !this.worker) {
          clearTimeout(timeout);
          worker.terminate();
          reject(new Error(msg.message || 'Worker init error'));
        }
      };

      worker.onerror = (err) => {
        clearTimeout(timeout);
        worker.terminate();
        reject(err);
      };

      worker.postMessage({ type: 'init' });
    });
  }

  _onMessage(event) {
    const msg = event.data;
    if (!msg || !this.pendingResolve || msg.id !== this.pendingId) return;

    const resolve = this.pendingResolve;
    const reject = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;

    if (msg.type === 'batchResult') {
      resolve(msg.batchResults || []);
    } else if (msg.type === 'error') {
      reject(new Error(msg.message || 'Worker detect error'));
    }
  }

  _onError(err) {
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingResolve = null;
      this.pendingReject = null;
      reject(err);
    }
  }

  async runBatch(patches) {
    if (this.busy || !this.worker || !patches.length) return null;
    this.busy = true;
    try {
      const jobs = [];
      const transferables = [];

      for (const p of patches) {
        if (p.bitmap) {
          jobs.push({
            tag: p.tag,
            mode: p.mode,
            isInverted: Boolean(p.isInverted),
            width: p.width,
            height: p.height,
            bitmap: p.bitmap,
          });
          transferables.push(p.bitmap);
        } else {
          const ctx = p.canvas.getContext('2d', { willReadFrequently: true });
          const imgData = ctx.getImageData(0, 0, p.canvas.width, p.canvas.height);
          const buffer = imgData.data.buffer;
          jobs.push({
            tag: p.tag,
            mode: p.mode,
            isInverted: Boolean(p.isInverted),
            width: p.canvas.width,
            height: p.canvas.height,
            buffer,
          });
          transferables.push(buffer);
        }
      }

      const id = ++this.pendingId;
      return await new Promise((resolve, reject) => {
        this.pendingResolve = resolve;
        this.pendingReject = reject;
        this.worker.postMessage({ type: 'detectBatch', id, jobs }, transferables);
      });
    } finally {
      this.busy = false;
    }
  }

  dispose() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

export class QrDetectorEngine {
  constructor() {
    this.mode = 'initializing';
    this.nativeDetector = null;
    this.roiChannel = new WorkerChannel();
    this.discoveryChannel = new WorkerChannel();
    this.mainReader = null;
    this.nativeRoiBusy = false;
    this.nativeDiscoveryBusy = false;
    this.mainBusy = false;
  }

  get roiBusy() {
    if (this.mode === 'native') return this.nativeRoiBusy;
    if (this.mode === 'wasm-worker') return this.roiChannel.busy;
    return this.mainBusy;
  }

  get discoveryBusy() {
    if (this.mode === 'native') return this.nativeDiscoveryBusy;
    if (this.mode === 'wasm-worker') return this.discoveryChannel.busy;
    return this.mainBusy;
  }

  get canUseBitmapInWorker() {
    return (
      this.mode === 'wasm-worker' &&
      this.discoveryChannel.canOffscreen &&
      typeof createImageBitmap === 'function'
    );
  }

  async init() {
    if ('BarcodeDetector' in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(formats) && formats.includes('qr_code')) {
          this.nativeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
          this.mode = 'native';
          return this.mode;
        }
      } catch {
        // Fall through to WASM
      }
    }

    try {
      await Promise.all([this.roiChannel.init(), this.discoveryChannel.init()]);
      this.mode = 'wasm-worker';
      return this.mode;
    } catch {
      this.roiChannel.dispose();
      this.discoveryChannel.dispose();
    }

    const zxing = await import('../vendor/zxing/reader/index.js');
    const wasmUrl = new URL('../vendor/zxing/zxing_reader.wasm', import.meta.url).href;
    zxing.setZXingModuleOverrides({
      locateFile(path, prefix) {
        return path.endsWith('.wasm') ? wasmUrl : prefix + path;
      },
    });
    await zxing.prepareZXingModule({ fireImmediately: true });
    this.mainReader = zxing.readBarcodesFromImageData;
    this.mode = 'wasm-main';
    return this.mode;
  }

  async detectRoiBatch(patches) {
    if (this.roiBusy || !patches.length) return null;

    if (this.mode === 'wasm-worker') {
      return this.roiChannel.runBatch(patches);
    }
    if (this.mode === 'native') {
      this.nativeRoiBusy = true;
      try {
        return await this._detectNativeBatch(patches);
      } finally {
        this.nativeRoiBusy = false;
      }
    }
    return this._detectMainThreadBatch(patches);
  }

  async detectDiscoveryBatch(patches) {
    if (this.discoveryBusy || !patches.length) return null;

    if (this.mode === 'wasm-worker') {
      return this.discoveryChannel.runBatch(patches);
    }
    if (this.mode === 'native') {
      this.nativeDiscoveryBusy = true;
      try {
        return await this._detectNativeBatch(patches);
      } finally {
        this.nativeDiscoveryBusy = false;
      }
    }
    return this._detectMainThreadBatch(patches);
  }

  async _detectNativeBatch(patches) {
    const batchResults = [];
    for (const p of patches) {
      const source = p.bitmap || p.canvas;
      const detected = await this.nativeDetector.detect(source);
      if (p.bitmap) p.bitmap.close();
      batchResults.push({
        tag: p.tag,
        results: detected
          .filter((r) => r && r.rawValue && Array.isArray(r.cornerPoints) && r.cornerPoints.length === 4)
          .map((r) => ({
            rawValue: r.rawValue,
            isInverted: false,
            cornerPoints: r.cornerPoints.map((pt) => ({ x: pt.x, y: pt.y })),
          })),
      });
    }
    return batchResults;
  }

  async _detectMainThreadBatch(patches) {
    if (this.mainBusy || !this.mainReader) return null;
    this.mainBusy = true;
    try {
      const batchResults = [];
      for (const p of patches) {
        const ctx = p.canvas.getContext('2d', { willReadFrequently: true });
        const imgData = ctx.getImageData(0, 0, p.canvas.width, p.canvas.height);
        const options =
          p.mode === 'roi'
            ? {
                formats: ['QRCode'],
                tryHarder: true,
                tryRotate: false,
                tryInvert: Boolean(p.isInverted),
                tryDownscale: false,
                binarizer: 'LocalAverage',
                maxNumberOfSymbols: 1,
                textMode: 'Plain',
              }
            : {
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
        const raw = await this.mainReader(imgData, options);
        batchResults.push({
          tag: p.tag,
          results: raw
            .filter((r) => r && r.isValid && r.text && r.position)
            .map((r) => ({
              rawValue: r.text,
              isInverted: Boolean(r.isInverted),
              cornerPoints: [
                { x: r.position.topLeft.x, y: r.position.topLeft.y },
                { x: r.position.topRight.x, y: r.position.topRight.y },
                { x: r.position.bottomRight.x, y: r.position.bottomRight.y },
                { x: r.position.bottomLeft.x, y: r.position.bottomLeft.y },
              ],
            })),
        });
      }
      return batchResults;
    } finally {
      this.mainBusy = false;
    }
  }

  dispose() {
    this.roiChannel.dispose();
    this.discoveryChannel.dispose();
  }
}
