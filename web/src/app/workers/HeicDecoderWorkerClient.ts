import { HeicDecodeRequest, HeicDecodeResponse } from './heicDecoder.types';
import { noteWebReloadRequired } from '../state/webUpdate';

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

// Thin wrapper around the HEIC decode worker: one message in, one result out,
// correlated by id. The worker (and its ~1.5 MB wasm) is created lazily on the
// first decode, so a session that never touches a HEIC pays nothing.
export class HeicDecoderWorkerClient {
  private worker?: Worker;

  private pending = new Map<string, Pending>();

  private seq = 0;

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./heicDecoder.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (event: MessageEvent<HeicDecodeResponse>) => {
        const res = event.data;
        const job = this.pending.get(res.id);
        if (!job) return;
        this.pending.delete(res.id);
        if (res.ok) {
          job.resolve({ width: res.width, height: res.height, rgba: new Uint8ClampedArray(res.rgba) });
        } else {
          job.reject(new Error(res.error));
        }
      };
      this.worker.onerror = (event) => {
        // A worker-level failure invalidates every in-flight job.
        noteWebReloadRequired();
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
    this.worker?.terminate();
    this.worker = undefined;
    this.pending.forEach((job) => job.reject(new Error('HEIC decoder terminated')));
    this.pending.clear();
  }
}

let sharedClient: HeicDecoderWorkerClient | undefined;

// A single shared decoder for the whole app (send + receive paths). libheif
// frees each decoded image, so heap use is bounded by the largest single image
// rather than growing per-decode — one persistent worker is fine.
export const getHeicDecoderClient = (): HeicDecoderWorkerClient => {
  if (!sharedClient) sharedClient = new HeicDecoderWorkerClient();
  return sharedClient;
};
