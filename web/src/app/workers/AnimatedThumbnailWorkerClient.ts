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

type WorkerUpdateHandler = (payload: {
  jobId: string;
  result: AnimatedThumbnailPrepResult;
  inspection?: AnimatedImageInspection;
}) => void;

type JobEntry = {
  latest?: AnimatedThumbnailPrepResult;
  promise: Promise<AnimatedThumbnailPrepResult>;
  resolve: (result: AnimatedThumbnailPrepResult) => void;
};

export class AnimatedThumbnailWorkerClient {
  private worker: Worker;

  private jobs = new Map<string, JobEntry>();

  private completed = new Map<string, AnimatedThumbnailPrepResult>();

  private onUpdate: WorkerUpdateHandler;

  constructor(onUpdate: WorkerUpdateHandler) {
    this.onUpdate = onUpdate;
    this.worker = this.createWorker();
  }

  private createWorker(): Worker {
    const worker = new Worker(new URL('./animatedThumbnail.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onerror = noteWebReloadRequired;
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
      }
    };
    return worker;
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

    let resolve!: (result: AnimatedThumbnailPrepResult) => void;
    const promise = new Promise<AnimatedThumbnailPrepResult>((res) => {
      resolve = res;
    });
    this.jobs.set(jobId, { promise, resolve });

    if (message.type === 'start' && isHostFile(message.file)) {
      // A worker gets a clone of the file, which holds the bytes of a file
      // the app's host keeps only once they are read into the page.
      const { worker } = this;
      inPage(message.file).then(
        (file) => worker.postMessage({ ...message, file }),
        () => worker.postMessage({ ...message, file: new Blob([], { type: message.file.type }) })
      );
      return promise;
    }
    this.worker.postMessage(message);
    return promise;
  }

  cancel(jobId: string): void {
    if (!this.jobs.has(jobId)) return;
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
        window.setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  }

  terminate(): void {
    this.worker.terminate();
    this.jobs.clear();
    this.completed.clear();
  }
}
