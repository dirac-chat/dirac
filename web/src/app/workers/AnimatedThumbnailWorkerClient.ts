import { inPage, isHostFile } from '../../backend/hostFile';
import { noteWebReloadRequired } from '../state/webUpdate';
import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../utils/media/animatedThumbnailTypes';
import {
  AnimatedThumbnailWorkerRequest,
  AnimatedThumbnailWorkerResponse,
} from './animatedThumbnail.types';

export const ANIMATED_THUMBNAIL_WORKER_IDLE_MS = 30_000;

type WorkerUpdateHandler = (payload: {
  jobId: string;
  result: AnimatedThumbnailPrepResult;
  inspection?: AnimatedImageInspection;
}) => void;

export type AnimatedThumbnailWorkerClientOptions = {
  idleTimeoutMs?: number;
  createWorker?: () => Worker;
};

type JobEntry = {
  latest?: AnimatedThumbnailPrepResult;
  promise: Promise<AnimatedThumbnailPrepResult>;
  resolve: (result: AnimatedThumbnailPrepResult) => void;
};

export class AnimatedThumbnailWorkerClient {
  private worker?: Worker;

  private jobs = new Map<string, JobEntry>();

  private completed = new Map<string, AnimatedThumbnailPrepResult>();

  private onUpdate: WorkerUpdateHandler;

  private idleTimer?: ReturnType<typeof setTimeout>;

  private readonly idleTimeoutMs: number;

  private readonly workerFactory: () => Worker;

  constructor(onUpdate: WorkerUpdateHandler, options: AnimatedThumbnailWorkerClientOptions = {}) {
    this.onUpdate = onUpdate;
    this.idleTimeoutMs = options.idleTimeoutMs ?? ANIMATED_THUMBNAIL_WORKER_IDLE_MS;
    this.workerFactory =
      options.createWorker ??
      (() =>
        new Worker(new URL('./animatedThumbnail.worker.ts', import.meta.url), {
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
    if (!this.worker || this.jobs.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.jobs.size === 0 && this.worker) {
        this.worker.terminate();
        this.worker = undefined;
      }
    }, this.idleTimeoutMs);
  }

  private getWorker(): Worker {
    if (!this.worker) {
      const worker = this.workerFactory();
      worker.onerror = () => {
        noteWebReloadRequired();
        this.clearIdleTimer();
      };
      worker.onmessage = (event: MessageEvent<AnimatedThumbnailWorkerResponse>): void => {
        const payload = event.data;
        const job = this.jobs.get(payload.jobId);
        if (job) {
          job.latest = payload.result;
        }
        this.onUpdate({
          jobId: payload.jobId,
          result: payload.result,
          inspection: payload.inspection,
        });
        if (payload.type === 'complete' && job) {
          this.completed.set(payload.jobId, payload.result);
          job.resolve(payload.result);
          this.jobs.delete(payload.jobId);
          if (this.jobs.size === 0) this.scheduleIdleTermination();
        }
      };
      this.worker = worker;
    }
    return this.worker;
  }

  has(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  start(jobId: string, file: Blob): Promise<AnimatedThumbnailPrepResult> {
    return this.enqueue(jobId, { type: 'start', jobId, file });
  }

  compress(
    jobId: string,
    file: Blob,
    options: { maxLongEdge: number; quality: number; preserveAnimation?: boolean }
  ): Promise<AnimatedThumbnailPrepResult> {
    return this.enqueue(jobId, { type: 'start', jobId, file, mode: 'compress', compress: options });
  }

  private enqueue(
    jobId: string,
    message: AnimatedThumbnailWorkerRequest
  ): Promise<AnimatedThumbnailPrepResult> {
    const existingJob = this.jobs.get(jobId);
    if (existingJob) {
      return existingJob.promise;
    }

    this.clearIdleTimer();
    const worker = this.getWorker();

    let resolve!: (result: AnimatedThumbnailPrepResult) => void;
    const promise = new Promise<AnimatedThumbnailPrepResult>((res) => {
      resolve = res;
    });
    this.jobs.set(jobId, { promise, resolve });

    if (message.type === 'start' && isHostFile(message.file)) {
      // A worker gets a clone of the file, which holds the bytes of a file
      // the app's host keeps only once they are read into the page.
      inPage(message.file).then(
        (file) => {
          if (this.worker === worker && this.jobs.has(jobId)) {
            worker.postMessage({ ...message, file });
          }
        },
        () => {
          if (this.worker === worker && this.jobs.has(jobId)) {
            worker.postMessage({ ...message, file: new Blob([], { type: message.file.type }) });
          }
        }
      );
      return promise;
    }
    worker.postMessage(message);
    return promise;
  }

  cancel(jobId: string): void {
    if (!this.jobs.has(jobId)) return;
    if (!this.worker) return;
    const message: AnimatedThumbnailWorkerRequest = {
      type: 'cancel',
      jobId,
    };
    this.worker.postMessage(message);
  }

  forget(jobId: string): void {
    this.completed.delete(jobId);
  }

  getLatest(jobId: string): AnimatedThumbnailPrepResult | undefined {
    return this.jobs.get(jobId)?.latest ?? this.completed.get(jobId);
  }

  async waitForResult(
    jobId: string,
    timeoutMs: number
  ): Promise<AnimatedThumbnailPrepResult | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return this.completed.get(jobId);

    return Promise.race([
      job.promise,
      new Promise<undefined>((resolve) => {
        setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  }

  terminate(): void {
    this.clearIdleTimer();
    this.worker?.terminate();
    this.worker = undefined;
    this.jobs.clear();
    this.completed.clear();
  }
}
