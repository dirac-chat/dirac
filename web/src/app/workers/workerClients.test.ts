import test from 'node:test';
import assert from 'node:assert/strict';
import { HeicDecoderWorkerClient } from './HeicDecoderWorkerClient';
import { AnimatedThumbnailWorkerClient } from './AnimatedThumbnailWorkerClient';
import { MediaTooLargeError } from '../utils/media/mediaTooLarge';
import type { HeicDecodeRequest, HeicDecodeResponse } from './heicDecoder.types';
import type {
  AnimatedThumbnailWorkerRequest,
  AnimatedThumbnailWorkerResponse,
} from './animatedThumbnail.types';

class FakeWorker<Req, Res> {
  onmessage: ((event: MessageEvent<Res>) => void) | null = null;

  onerror: ((event: ErrorEvent) => void) | null = null;

  posted: Req[] = [];

  terminated = false;

  postMessage(message: Req): void {
    this.posted.push(message);
  }

  emit(data: Res): void {
    this.onmessage?.({ data } as MessageEvent<Res>);
  }

  terminate(): void {
    this.terminated = true;
  }
}

const LIMITS = { maxPixels: 100, timeLimitMs: 1000 };

test('HeicDecoderWorkerClient spawns lazily, terminates when idle, and respawns on next decode', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created: FakeWorker<HeicDecodeRequest, HeicDecodeResponse>[] = [];
  const client = new HeicDecoderWorkerClient({
    idleTimeoutMs: 30_000,
    createWorker: () => {
      const worker = new FakeWorker<HeicDecodeRequest, HeicDecodeResponse>();
      created.push(worker);
      return worker as unknown as Worker;
    },
  });

  // No worker created on construction.
  assert.equal(created.length, 0);

  const firstDecode = client.decode(new ArrayBuffer(8), LIMITS);
  assert.equal(created.length, 1);
  assert.equal(created[0].terminated, false);
  const firstReq = created[0].posted[0];
  created[0].emit({
    id: firstReq.id,
    ok: true,
    width: 1,
    height: 1,
    rgba: new Uint8ClampedArray([1, 2, 3, 4]).buffer,
  });
  const firstResult = await firstDecode;
  assert.equal(firstResult.width, 1);

  // Still alive before idle timeout.
  t.mock.timers.tick(29_999);
  assert.equal(created[0].terminated, false);

  // Terminated once idle timeout elapses.
  t.mock.timers.tick(1);
  assert.equal(created[0].terminated, true);

  // Next decode lazily spawns a new worker.
  const secondDecode = client.decode(new ArrayBuffer(8), LIMITS);
  assert.equal(created.length, 2);
  assert.equal(created[1].terminated, false);
  const secondReq = created[1].posted[0];
  created[1].emit({
    id: secondReq.id,
    ok: true,
    width: 2,
    height: 2,
    rgba: new Uint8ClampedArray(16).buffer,
  });
  const secondResult = await secondDecode;
  assert.equal(secondResult.width, 2);

  client.terminate();
  assert.equal(created[1].terminated, true);
});

/** A client whose workers are fakes, and the workers it made. */
const heicClient = () => {
  const created: FakeWorker<HeicDecodeRequest, HeicDecodeResponse>[] = [];
  const client = new HeicDecoderWorkerClient({
    createWorker: () => {
      const worker = new FakeWorker<HeicDecodeRequest, HeicDecodeResponse>();
      created.push(worker);
      return worker as unknown as Worker;
    },
  });
  return { client, created };
};
const pixels = (id: string): HeicDecodeResponse => ({
  id,
  ok: true,
  width: 1,
  height: 1,
  rgba: new ArrayBuffer(4),
});

test('HeicDecoderWorkerClient gives its worker one file at a time, with its limits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, created } = heicClient();
  const first = client.decode(new ArrayBuffer(8), { ...LIMITS, maxSize: 64 });
  const second = client.decode(new ArrayBuffer(9), LIMITS);
  const [worker] = created;
  assert.equal(worker.posted.length, 1);
  assert.equal(worker.posted[0].maxPixels, 100);
  assert.equal(worker.posted[0].maxSize, 64);

  // Refused by its size: the next file goes to the same worker.
  worker.emit({ id: worker.posted[0].id, ok: false, error: 'too large', tooLarge: true });
  await assert.rejects(first, MediaTooLargeError);
  assert.equal(worker.posted.length, 2);
  worker.emit(pixels(worker.posted[1].id));
  assert.equal((await second).width, 1);
  assert.equal(created.length, 1);
  client.terminate();
});

test('HeicDecoderWorkerClient gives up a file that takes too long and goes on with the next', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, created } = heicClient();
  const slow = client.decode(new ArrayBuffer(8), LIMITS);
  const next = client.decode(new ArrayBuffer(8), LIMITS);

  // Loading the decoder itself does not count.
  t.mock.timers.tick(60_000);
  assert.equal(created[0].terminated, false);
  created[0].emit({ id: created[0].posted[0].id, started: true });
  t.mock.timers.tick(999);
  assert.equal(created[0].terminated, false);
  t.mock.timers.tick(1);
  await assert.rejects(slow, MediaTooLargeError);
  assert.equal(created[0].terminated, true);

  assert.equal(created.length, 2);
  const { id } = created[1].posted[0];
  created[1].emit({ id, started: true });
  t.mock.timers.tick(500);
  created[1].emit(pixels(id));
  assert.equal((await next).width, 1);
  t.mock.timers.tick(5000);
  assert.equal(created[1].terminated, false, 'the limit ends with its file');
  client.terminate();
});

test('AnimatedThumbnailWorkerClient spawns lazily and terminates on idle while keeping completed results', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created: FakeWorker<AnimatedThumbnailWorkerRequest, AnimatedThumbnailWorkerResponse>[] = [];
  const updates: string[] = [];
  const client = new AnimatedThumbnailWorkerClient(
    ({ jobId }) => {
      updates.push(jobId);
    },
    {
      idleTimeoutMs: 30_000,
      createWorker: () => {
        const worker = new FakeWorker<
          AnimatedThumbnailWorkerRequest,
          AnimatedThumbnailWorkerResponse
        >();
        created.push(worker);
        return worker as unknown as Worker;
      },
    }
  );

  // Constructor must not eagerly spawn a worker.
  assert.equal(created.length, 0);

  const jobPromise = client.start('job-1', new Blob(['gif']));
  assert.equal(created.length, 1);
  assert.equal(client.has('job-1'), true);

  created[0].emit({
    type: 'complete',
    jobId: 'job-1',
    result: { status: 'success', attempted: true, progress: 1 },
  });
  const result = await jobPromise;
  assert.equal(result.status, 'success');
  assert.deepEqual(updates, ['job-1']);

  // Idle termination kills the worker but preserves cached completed results.
  t.mock.timers.tick(30_000);
  assert.equal(created[0].terminated, true);
  assert.equal(client.getLatest('job-1')?.status, 'success');
  assert.equal((await client.waitForResult('job-1', 100))?.status, 'success');

  // Next job spawns a fresh worker.
  const nextJob = client.start('job-2', new Blob(['webp']));
  assert.equal(created.length, 2);
  created[1].emit({
    type: 'complete',
    jobId: 'job-2',
    result: { status: 'success', attempted: true, progress: 1 },
  });
  assert.equal((await nextJob).status, 'success');

  client.terminate();
  assert.equal(created[1].terminated, true);
});
