/**
 * Hybrid QR detector:
 * 1. Native window.BarcodeDetector when 'qr_code' is supported (ultra-fast on Android Chrome)
 * 2. Self-hosted ZXing WASM inside a Module Web Worker (smooth 60fps on iOS Safari & Desktop)
 * 3. Main-thread ZXing WASM fallback if Module Worker fails
 */

export class QrDetectorEngine {
  constructor() {
    this.mode = 'initializing';
    this.nativeDetector = null;
    this.worker = null;
    this.mainThreadDetector = null;
    this.pendingId = 0;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.busy = false;
  }

  async init() {
    // 1. Try native BarcodeDetector first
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

    // 2. Try Module Web Worker with self-hosted ZXing WASM
    try {
      await this._initWorker();
      this.mode = 'wasm-worker';
      return this.mode;
    } catch {
      this._terminateWorker();
    }

    // 3. Main-thread ZXing WASM fallback
    const pony = await import('../vendor/ponyfill.js');
    const wasmUrl = new URL('../vendor/zxing_reader.wasm', import.meta.url).href;
    pony.setZXingModuleOverrides({
      locateFile(path, prefix) {
        return path.endsWith('.wasm') ? wasmUrl : prefix + path;
      },
    });
    await pony.prepareZXingModule();
    this.mainThreadDetector = new pony.BarcodeDetector({ formats: ['qr_code'] });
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

    if (msg.type === 'result') {
      resolve(msg.results || []);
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
   * Detect QR codes from a Canvas element.
   * Returns Array<{ rawValue: string, cornerPoints: Array<{x: number, y: number}> }>
   * @param {HTMLCanvasElement} canvas
   */
  async detectFromCanvas(canvas) {
    if (this.busy) return null;
    this.busy = true;
    try {
      if (this.mode === 'native' && this.nativeDetector) {
        const detected = await this.nativeDetector.detect(canvas);
        return detected
          .filter((r) => r && r.rawValue && Array.isArray(r.cornerPoints) && r.cornerPoints.length === 4)
          .map((r) => ({
            rawValue: r.rawValue,
            cornerPoints: r.cornerPoints.map((p) => ({ x: p.x, y: p.y })),
          }));
      }

      if (this.mode === 'wasm-worker' && this.worker) {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const buffer = imgData.data.buffer;
        const id = ++this.pendingId;

        return await new Promise((resolve, reject) => {
          this.pendingResolve = resolve;
          this.pendingReject = reject;
          this.worker.postMessage(
            { type: 'detect', id, width: canvas.width, height: canvas.height, buffer },
            [buffer],
          );
        });
      }

      if (this.mode === 'wasm-main' && this.mainThreadDetector) {
        const detected = await this.mainThreadDetector.detect(canvas);
        return detected
          .filter((r) => r && r.rawValue && Array.isArray(r.cornerPoints) && r.cornerPoints.length === 4)
          .map((r) => ({
            rawValue: r.rawValue,
            cornerPoints: r.cornerPoints.map((p) => ({ x: p.x, y: p.y })),
          }));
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
