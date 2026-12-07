/**
 * Hybrid QR detector engine supporting single & batched ROI decoding:
 * 1. Native window.BarcodeDetector when 'qr_code' is supported (Android Chrome)
 * 2. Self-hosted ZXing WASM inside a Module Web Worker (iOS Safari & Desktop)
 * 3. Main-thread ZXing WASM fallback if Module Worker fails
 */

export class QrDetectorEngine {
  constructor() {
    this.mode = 'initializing';
    this.nativeDetector = null;
    this.worker = null;
    this.mainReader = null;
    this.pendingId = 0;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.busy = false;
  }

  async init() {
    // 1. Prefer native BarcodeDetector when available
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

    // 2. Module Web Worker with self-hosted ZXing WASM
    try {
      await this._initWorker();
      this.mode = 'wasm-worker';
      return this.mode;
    } catch {
      this._terminateWorker();
    }

    // 3. Main-thread ZXing WASM fallback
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

  _initWorker() {
    return new Promise((resolve, reject) => {
      const workerUrl = new URL('./detector-worker.js', import.meta.url);
      const worker = new Worker(workerUrl, { type: 'module' });
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error('Worker init timeout'));
      }, 8000);

      worker.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'ready') {
          clearTimeout(timeout);
          this.worker = worker;
          worker.onmessage = (e) => this._handleWorkerMessage(e);
          worker.onerror = (err) => this._handleWorkerError(err);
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

  _handleWorkerMessage(event) {
    const msg = event.data;
    if (!msg || !this.pendingResolve) return;
    if (msg.id !== this.pendingId) return;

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

  _handleWorkerError(err) {
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingResolve = null;
      this.pendingReject = null;
      reject(err);
    }
  }

  _terminateWorker() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  /**
   * Detect QR codes across a batch of canvas patches.
   * Each patch: { canvas: HTMLCanvasElement, tag: string, mode: 'full' | 'roi', isInverted?: boolean }
   * Returns Array<{ tag: string, results: Array<{ rawValue, isInverted, cornerPoints }> }>
   *
   * @param {Array<{ canvas: HTMLCanvasElement, tag: string, mode: 'full' | 'roi', isInverted?: boolean }>} patches
   */
  async detectBatch(patches) {
    if (this.busy || !patches.length) return null;
    this.busy = true;
    try {
      if (this.mode === 'native' && this.nativeDetector) {
        const batchResults = [];
        for (const p of patches) {
          const detected = await this.nativeDetector.detect(p.canvas);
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

      if (this.mode === 'wasm-worker' && this.worker) {
        const jobs = [];
        const transferables = [];

        for (const p of patches) {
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

        const id = ++this.pendingId;
        return await new Promise((resolve, reject) => {
          this.pendingResolve = resolve;
          this.pendingReject = reject;
          this.worker.postMessage({ type: 'detectBatch', id, jobs }, transferables);
        });
      }

      if (this.mode === 'wasm-main' && this.mainReader) {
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
                  maxNumberOfSymbols: 2,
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
      }

      return [];
    } finally {
      this.busy = false;
    }
  }

  dispose() {
    this._terminateWorker();
  }
}
