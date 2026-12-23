/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { AnimatedWebpFrame, animatedWebpCodec } from '../utils/media/codecs/animatedWebpCodec';
import { framesOf } from '../utils/media/codecs/framesOf';
import { WebpPart, joinWebp } from '../utils/media/codecs/joinWebp';
import type { MovingCutAnswer, MovingCutJob, MovingCutTry } from './movingCut.types';

// Cuts a part out of every frame of a moving picture and encodes it as a
// moving WebP. Few frames are in memory at a time, and after each few it says
// how far it is.

/** Frames encoded together. The encoder begins anew about as often by itself. */
const TOGETHER = 8;
/** From this part of the frames on it is clear how large the file will be. */
const ENOUGH = 0.2;

const worker = globalThis as unknown as DedicatedWorkerGlobalScope;
const say = (answer: MovingCutAnswer, move: Transferable[] = []) =>
  worker.postMessage(answer, move);

/** The encoded picture, or undefined once it is clear that it is larger than wished for. */
const encode = async (
  frames: Awaited<ReturnType<typeof framesOf>>,
  { cut, most }: MovingCutJob,
  { width, height, quality }: MovingCutTry,
  mustFit: boolean,
  progress: (part: number) => void
): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('No canvas');
  context.imageSmoothingQuality = 'high';
  const parts: WebpPart[] = [];
  let waiting: AnimatedWebpFrame[] = [];
  let size = 0;
  let done = 0;
  const flush = async (count: number) => {
    const now = waiting.slice(0, count);
    waiting = waiting.slice(count);
    const bytes = await animatedWebpCodec.encodeAnimation(now, width, height, { quality });
    parts.push({ bytes, durations: now.map(({ durationMs }) => durationMs) });
    size += bytes.length;
    done += now.length;
    progress(done / frames.count);
  };
  for await (const { picture, ms } of frames.each()) {
    context.clearRect(0, 0, width, height);
    context.drawImage(picture, cut.left, cut.top, cut.width, cut.height, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    if (!waiting.length) {
      // Each part has to begin with a frame that covers the whole picture:
      // the encoder leaves out edges with nothing in them.
      if (data[3] === 0) data[3] = 1;
      if (data[data.length - 1] === 0) data[data.length - 1] = 1;
    }
    waiting.push({ rgba: new Uint8Array(data.buffer), width, height, durationMs: ms });
    if (waiting.length === TOGETHER) await flush(TOGETHER);
    const known = done / frames.count;
    if (mustFit && known >= ENOUGH && size / known > most) return undefined;
  }
  if (waiting.length) await flush(waiting.length);
  if (mustFit && size > most) return undefined;
  return joinWebp(parts, width, height, frames.loops);
};

worker.onmessage = async ({ data: job }: MessageEvent<MovingCutJob>) => {
  try {
    const frames = await framesOf(new Uint8Array(await job.file.arrayBuffer()));
    for (const [index, one] of job.tries.entries()) {
      const last = index === job.tries.length - 1;
      const bytes = await encode(frames, job, one, !last, (part) =>
        say({ t: 'progress', part, of: index })
      );
      if (bytes) {
        say({ t: 'done', bytes, width: one.width, height: one.height }, [bytes.buffer]);
        frames.close();
        return;
      }
    }
  } catch (error) {
    say({ t: 'failed', reason: error instanceof Error ? error.message : String(error) });
  }
};
