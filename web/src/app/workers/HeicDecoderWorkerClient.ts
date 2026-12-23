import { HeicDecodeRequest, HeicDecodeResponse } from './heicDecoder.types';
import { noteWebReloadRequired } from '../state/webUpdate';
import { MediaTooLargeError } from '../utils/media/mediaTooLarge';

export const HEIC_WORKER_IDLE_MS = 30_000;

export type DecodedHeic = {
  width: number;
  height: number;
  // ArrayBuffer-backed (not SharedArrayBuffer) so it satisfies the ImageData ctor.
  rgba: Uint8ClampedArray<ArrayBuffer>;
};

export type HeicDecodeOptions = {
  /** The most pixels the picture may have; one with more is refused undecoded. */
  maxPixels: number;
  /** How long the decoding of this file may take, once it has started. */
  timeLimitMs: number;
  /** Shrinks the picture in the worker to fit that square. */
  maxSize?: number;
};

type Job = HeicDecodeOptions & {
  id: string;
  bytes: ArrayBuffer;
  resolve: (value: DecodedHeic) => void;
  reject: (reason: Error) => void;
};

export type HeicDecoderWorkerClientOptions = {
  idleTimeoutMs?: number;
  createWorker?: () => Worker;
};

// Thin wrapper around the HEIC decode worker: one file at a time, in the order
// asked for, so that the pixels of one picture only are held there. The worker
// (and its ~1.5 MB wasm) is created lazily on the first decode and terminated
// after an idle period so Emscripten's unshrinkable WASM linear memory is
// reclaimed by the OS. A file that takes longer than its time limit is given
// up by ending the worker; the next one gets a new worker.
export class HeicDecoderWorkerClient {
  private worker?: Worker;

  private readonly queue: Job[] = [];

  /** The file the worker has. */
  private current?: Job;

  private seq = 0;

  private idleTimer?: ReturnType<typeof setTimeout>;

  private limitTimer?: ReturnType<typeof setTimeout>;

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

  private stopWorker(): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.limitTimer);
    this.worker?.terminate();
    this.worker = undefined;
  }

  /** Takes the worker's file off it, to be answered. */
  private finish(): Job | undefined {
    clearTimeout(this.limitTimer);
    const job = this.current;
    this.current = undefined;
    return job;
  }

  private next(): void {
    if (this.current) return;
    clearTimeout(this.idleTimer);
    const job = this.queue.shift();
    if (!job) {
      this.idleTimer = setTimeout(() => this.stopWorker(), this.idleTimeoutMs);
      return;
    }
    this.current = job;
    const request: HeicDecodeRequest = {
      id: job.id,
      bytes: job.bytes,
      maxPixels: job.maxPixels,
      maxSize: job.maxSize,
    };
    // Transfer the input bytes into the worker to avoid a copy.
    this.getWorker().postMessage(request, [job.bytes]);
  }

  private onAnswer(res: HeicDecodeResponse): void {
    if (this.current?.id !== res.id) return;
    if ('started' in res) {
      // Counted from here: until then the decoder itself was being loaded.
      clearTimeout(this.limitTimer);
      this.limitTimer = setTimeout(() => {
        this.stopWorker();
        this.finish()?.reject(new MediaTooLargeError());
        this.next();
      }, this.current.timeLimitMs);
      return;
    }
    const job = this.finish();
    if (res.ok) {
      job?.resolve({
        width: res.width,
        height: res.height,
        rgba: new Uint8ClampedArray(res.rgba),
      });
    } else {
      job?.reject(res.tooLarge ? new MediaTooLargeError() : new Error(res.error));
    }
    this.next();
  }

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = this.workerFactory();
      this.worker.onmessage = (event: MessageEvent<HeicDecodeResponse>) =>
        this.onAnswer(event.data);
      this.worker.onerror = (event) => {
        noteWebReloadRequired();
        this.stopWorker();
        this.finish()?.reject(new Error(event.message || 'HEIC decode worker crashed'));
        this.next();
      };
    }
    return this.worker;
  }

  async decode(bytes: ArrayBuffer, options: HeicDecodeOptions): Promise<DecodedHeic> {
    this.seq += 1;
    const id = `heic-${this.seq}`;
    return new Promise<DecodedHeic>((resolve, reject) => {
      this.queue.push({ ...options, id, bytes, resolve, reject });
      this.next();
    });
  }

  terminate(): void {
    this.stopWorker();
    const current = this.finish();
    const jobs = [...(current ? [current] : []), ...this.queue.splice(0)];
    jobs.forEach((job) => job.reject(new Error('HEIC decoder terminated')));
  }
}

let sharedClient: HeicDecoderWorkerClient | undefined;

// A single shared decoder for the whole app (send + receive paths), spun up on
// demand and torn down after sitting idle so WASM memory returns to the OS.
export const getHeicDecoderClient = (): HeicDecoderWorkerClient => {
  if (!sharedClient) sharedClient = new HeicDecoderWorkerClient();
  return sharedClient;
};
