import { noteWebReloadRequired } from '../../state/webUpdate';
import { MOVING_PIXELS, movesWithinLimits } from '../../utils/media/bannerMedia';
import { PictureStart } from '../../utils/media/movingPicture';
import { BANNER_BYTES } from '../../utils/media/readBanner';
import type { MovingCutAnswer, MovingCutJob, MovingCutTry } from '../../workers/movingCut.types';
import { BANNER, Cut, Frame, Rect, Size, isWhole } from './cut';

/** What a moving picture should not be larger than: everyone who looks at it loads it. */
const GOAL = 4 * 1024 * 1024;
export const CANNOT_CUT = 'Dirac can’t crop this animation.';
/** Each smaller than the one before, for a picture that is too large that way. */
const STEPS = [
  { scale: 1, quality: 75 },
  { scale: 1, quality: 50 },
  { scale: 0.75, quality: 50 },
  { scale: 0.5, quality: 45 },
];

/** Whether a banner's file can go up as it is: nothing is cut off, and it is small enough. */
export const goesAsItIs = (size: Size, cut: Cut, bytes: number, start: PictureStart): boolean =>
  isWhole(cut) &&
  bytes <= GOAL &&
  size.width <= BANNER.widest &&
  size.height <= BANNER.widest / BANNER.shape &&
  movesWithinLimits(bytes, start);

/** The ways to encode a cut, never larger than it is, and within what may move. */
export const triesFor = (
  { shape, widestMoving }: Frame,
  part: Size,
  frames: number
): MovingCutTry[] => {
  const within = Math.sqrt((MOVING_PIXELS * shape) / Math.max(1, frames));
  const widest = Math.min(widestMoving, part.width, within);
  return STEPS.map(({ scale, quality }) => {
    const height = Math.max(1, Math.floor((widest * scale) / shape));
    return { width: height * shape, height, quality };
  });
};

/**
 * The part of a moving picture that was cut out, still moving. `progress` is
 * told how much of it is done; `signal` ends it at once.
 */
export const cutMoving = (
  frame: Frame,
  file: File,
  cut: Rect,
  frames: number,
  signal: AbortSignal,
  progress: (part: number) => void
): Promise<File> =>
  new Promise<File>((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/movingCut.worker.ts', import.meta.url), {
      type: 'module',
    });
    const abort = () => {
      worker.terminate();
      reject(signal.reason);
    };
    const end = () => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    let before = 0;
    let done = 0;
    let trying = 0;
    worker.onerror = () => {
      noteWebReloadRequired();
      end();
      reject(new Error(CANNOT_CUT));
    };
    worker.onmessage = ({ data }: MessageEvent<MovingCutAnswer>) => {
      if (data.t === 'progress') {
        // Another try has the way that is left to go.
        if (data.of !== trying) before = done;
        trying = data.of;
        done = before + (1 - before) * data.part;
        progress(done);
        return;
      }
      end();
      if (data.t === 'failed') reject(new Error(CANNOT_CUT));
      else if (data.bytes.length > BANNER_BYTES) {
        reject(new Error('This animation is too long. Choose a shorter one.'));
      } else {
        const name = file.name.replace(/\.[^.]+$/, '');
        resolve(new File([data.bytes], `${name}.webp`, { type: 'image/webp' }));
      }
    };
    const job: MovingCutJob = { file, cut, most: GOAL, tries: triesFor(frame, cut, frames) };
    worker.postMessage(job);
  });
