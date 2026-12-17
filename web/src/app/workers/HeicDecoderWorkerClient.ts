import { HeicDecodeRequest, HeicDecodeResponse } from './heicDecoder.types';
import { noteWebReloadRequired } from '../state/webUpdate';

export const HEIC_WORKER_IDLE_MS = 30_000;

export type DecodedHeic = {
  width: number;
  height: number;
  // ArrayBuffer-backed (not SharedArrayBuffer) so it satisfies the ImageData ctor.
  rgba: Uint8ClampedArray<ArrayBuffer>;
};

type Pending = {
  resolve: (value: DecodedHeic) => void;
  reject: (reason: Error) => void;
};

export type HeicDecoderWorkerClientOptions = {
  idleTimeoutMs?: number;
  createWorker?: () => Worker;
};

// Thin wrapper around the HEIC decode worker: one message in, one result out,
// correlated by id. The worker (and its ~1.5 MB wasm) is created lazily on the
// first decode and terminated after an idle period so Emscripten's unshrinkable
// WASM linear memory is reclaimed by the OS.
export class HeicDecoderWorkerClient {
  private worker?: Worker;

  private pending = new Map<string, Pending>();

  private seq = 0;

  private idleTimer?: ReturnType<typeof setTimeout>;

  private readonly idleTimeoutMs: number;

  private readonly workerFactory: () => Worker;

  constructor(options: HeicDecoderWorkerClientOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? HEIC_WORKER_IDLE_MS;
    this.workerFactory =
      options.createWorker ??
      (() =>
        new Worker(new URL('./heicDecoder.worker.ts', import.meta.url), {
          type: 'module',
        }));
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleTermination(): void {
    this.clearIdleTimer();
    if (!this.worker || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size === 0 && this.worker) {
        this.worker.terminate();
        this.worker = undefined;
      }
    }, this.idleTimeoutMs);
  }

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = this.workerFactory();
      this.worker.onmessage = (event: MessageEvent<HeicDecodeResponse>) => {
        const res = event.data;
        const job = this.pending.get(res.id);
        if (!job) return;
        this.pending.delete(res.id);
        if (res.ok) {
          job.resolve({
            width: res.width,
            height: res.height,
            rgba: new Uint8ClampedArray(res.rgba),
          });
        } else {
          job.reject(new Error(res.error));
        }
        if (this.pending.size === 0) this.scheduleIdleTermination();
      };
      this.worker.onerror = (event) => {
        // A worker-level failure invalidates every in-flight job.
        noteWebReloadRequired();
        this.clearIdleTimer();
        const reason = new Error(event.message || 'HEIC decode worker crashed');
        this.pending.forEach((job) => job.reject(reason));
        this.pending.clear();
        this.worker?.terminate();
        this.worker = undefined;
      };
    }
    return this.worker;
  }

  /** `maxSize` shrinks the picture in the worker to fit that square. */
  async decode(bytes: ArrayBuffer, maxSize?: number): Promise<DecodedHeic> {
    this.clearIdleTimer();
    const worker = this.getWorker();
    this.seq += 1;
    const id = `heic-${this.seq}`;
    return new Promise<DecodedHeic>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const request: HeicDecodeRequest = { id, bytes, maxSize };
      // Transfer the input bytes into the worker to avoid a copy.
      worker.postMessage(request, [bytes]);
    });
  }

  terminate(): void {
    this.clearIdleTimer();
    this.worker?.terminate();
    this.worker = undefined;
    this.pending.forEach((job) => job.reject(new Error('HEIC decoder terminated')));
    this.pending.clear();
  }
}

let sharedClient: HeicDecoderWorkerClient | undefined;

// A single shared decoder for the whole app (send + receive paths), spun up on
// demand and torn down after sitting idle so WASM memory returns to the OS.
export const getHeicDecoderClient = (): HeicDecoderWorkerClient => {
  if (!sharedClient) sharedClient = new HeicDecoderWorkerClient();
  return sharedClient;
};
