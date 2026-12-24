import { noteWebReloadRequired } from '../../state/webUpdate';
import { MOVING_PIXELS, movesWithinLimits } from '../../utils/media/bannerMedia';
import { BANNER_MAX } from '../../utils/media/avatarSource';
import { PictureStart } from '../../utils/media/movingPicture';
import { BANNER_BYTES } from '../../utils/media/readBanner';
import type { MovingCutAnswer, MovingCutJob, MovingCutTry } from '../../workers/movingCut.types';
import { BANNER_SHAPE, Cut, Rect, Size, isWhole } from './cut';

/** What a moving banner should not be larger than: everyone who looks at it loads it. */
const GOAL = 4 * 1024 * 1024;
/** The widest it is made: it moves on a slow phone too, and is sharp on a card. */
const WIDEST = 900;
/** Each smaller than the one before, for a picture that is too large that way. */
const STEPS = [
  { scale: 1, quality: 75 },
  { scale: 1, quality: 50 },
  { scale: 0.75, quality: 50 },
  { scale: 0.5, quality: 45 },
];

/** Whether the file can go up as it is: nothing is cut off, and it is small enough. */
export const goesAsItIs = (size: Size, cut: Cut, bytes: number, start: PictureStart): boolean =>
  isWhole(cut) &&
  bytes <= GOAL &&
  size.width <= BANNER_MAX &&
  size.height <= BANNER_MAX / BANNER_SHAPE &&
  movesWithinLimits(bytes, start);

/** The ways to encode a cut, never larger than it is, and within what a banner may have. */
export const triesFor = (part: Size, frames: number): MovingCutTry[] => {
  const within = Math.sqrt((MOVING_PIXELS * BANNER_SHAPE) / Math.max(1, frames));
  const widest = Math.min(WIDEST, part.width, within);
  return STEPS.map(({ scale, quality }) => {
    const height = Math.max(1, Math.floor((widest * scale) / BANNER_SHAPE));
    return { width: height * BANNER_SHAPE, height, quality };
  });
};

/**
 * The part of a moving picture that was cut out, still moving. `progress` is
 * told how much of it is done; `signal` ends it at once.
 */
export const cutMoving = (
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
      reject(new Error('Dirac cannot cut this moving picture.'));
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
      if (data.t === 'failed') reject(new Error('Dirac cannot cut this moving picture.'));
      else if (data.bytes.length > BANNER_BYTES) {
        reject(new Error('This moving picture is too long. Choose a shorter one.'));
      } else {
        const name = file.name.replace(/\.[^.]+$/, '');
        resolve(new File([data.bytes], `${name}.webp`, { type: 'image/webp' }));
      }
    };
    const job: MovingCutJob = { file, cut, most: GOAL, tries: triesFor(cut, frames) };
    worker.postMessage(job);
  });
