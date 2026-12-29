import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useSignIn } from '../../backend/hooks';
import { picturesHeldNow, usePicturesHeld } from '../state/hooks/picturesHeld';
import { settings, useSetting } from '../state/preferences';
import { useMediaClient } from './useMediaClient';
import { useTheme } from './useTheme';
import type { MediaClient } from '../utils/media/mediaClient';
import { findAvatarImage } from '../utils/media/avatarImages';
import { loadAvatarMedia } from '../utils/media/loadAvatarMedia';
import { extractVividHue, NAME_HUE_SAMPLE_SIZE, nameColor } from '../utils/nameHue';
import {
  NameHue,
  getNameHue,
  setNameHue,
  subscribeNameHue,
  touchNameHue,
} from '../utils/nameHueStore';
import { createHueQueue } from '../utils/pictureHueQueue';
import { onSignInsChanged } from '../state/signIns';

/** The smallest thumbnail the homeserver is asked for (see `avatarSize`). */
const THUMBNAIL_SIZE = 64;
/** Pictures read in one idle slice. */
const BATCH = 6;

type Job = {
  key: string;
  signIn: string;
  mxc: string;
  mx: MediaClient;
  /** Asked for by a place that was opened for its pictures. */
  asked: boolean;
};

const jobKey = (signIn: string, mxc: string) => `${signIn}\n${mxc}`;

/** Pictures marked as used this session (once is enough for the order). */
const touched = new Set<string>();

const decodeSmall = async (source: ImageBitmapSource): Promise<ImageData | undefined> => {
  const size = NAME_HUE_SAMPLE_SIZE;
  const bitmap = await createImageBitmap(source, {
    resizeWidth: size,
    resizeHeight: size,
    resizeQuality: 'medium',
  });
  try {
    const canvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(size, size)
        : Object.assign(document.createElement('canvas'), { width: size, height: size });
    const context = canvas.getContext('2d', { willReadFrequently: true }) as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!context) return undefined;
    context.drawImage(bitmap, 0, 0, size, size);
    return context.getImageData(0, 0, size, size);
  } finally {
    bitmap.close();
  }
};

/**
 * The picture's smallest thumbnail: one the page holds for the job's own
 * sign-in, or one loaded for it.
 */
const smallestPicture = async (job: Job): Promise<ImageBitmapSource> => {
  let found = findAvatarImage(job.mxc, job.mx);
  if (found && 'loading' in found) {
    await found.loading.catch(() => undefined);
    found = findAvatarImage(job.mxc, job.mx);
  }
  if (found && 'image' in found) return found.image;
  return loadAvatarMedia(job.mx, job.mxc, {
    size: THUMBNAIL_SIZE,
    animated: true,
    authentication: true,
  });
};

/** Reads the hue of the job's picture; whether that worked. */
const readHue = async (job: Job): Promise<boolean> => {
  // Turned off since it was asked for.
  if (picturesHeldNow() && !job.asked) return false;
  try {
    const pixels = await decodeSmall(await smallestPicture(job));
    if (!pixels) return false;
    setNameHue(
      job.signIn,
      job.mxc,
      extractVividHue(pixels.data, pixels.width, pixels.height) ?? null
    );
    return true;
  } catch {
    // Not loadable now: the name keeps its color until a retry reads it.
    return false;
  }
};

const idle = (run: () => void) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 });
  else setTimeout(run, 50);
};

const queue = createHueQueue<Job>(readHue, idle, BATCH);

// Nothing more is read for a sign-in that ended.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ signIn }) => {
    if (signIn === undefined) return;
    const prefix = jobKey(signIn, '');
    queue.drop((key) => key.startsWith(prefix));
    [...touched].filter((key) => key.startsWith(prefix)).forEach((key) => touched.delete(key));
  })
);

// What waits is asked for anew by who shows it when the user changes what loads.
let follows = false;
const followSetting = () => {
  if (follows) return;
  follows = true;
  settings.subscribe('mediaAutoLoad', () => queue.drop(() => true));
};

const NO_SUBSCRIPTION = () => () => undefined;

/**
 * The hue of the profile picture `mxc`: `null` for one without a usable
 * color, `undefined` until it is known. A picture not read yet is read after
 * paint, and its hue remembered for the sign-in; where pictures wait for a
 * press, none is loaded for its hue.
 */
export const usePictureHue = (mxc: string | undefined, enabled = true): NameHue | undefined => {
  // Hues are kept per sign-in: none is read or shown before it is known.
  const signIn = useSignIn();
  const mx = useMediaClient();
  const active = enabled && signIn !== undefined && !!mxc?.startsWith('mxc://');
  const subscribe = useCallback(
    (listener: () => void) => subscribeNameHue(signIn as string, mxc as string, listener),
    [signIn, mxc]
  );
  const hue = useSyncExternalStore(active ? subscribe : NO_SUBSCRIPTION, () =>
    active ? getNameHue(signIn as string, mxc as string) : undefined
  );
  const held = usePicturesHeld();
  const known = hue !== undefined;
  useEffect(() => {
    if (!active) return;
    const key = jobKey(signIn as string, mxc as string);
    if (known) {
      if (!touched.has(key)) {
        touched.add(key);
        touchNameHue(signIn as string, mxc as string);
      }
    } else if (!held) {
      followSetting();
      queue.request({
        key,
        signIn: signIn as string,
        mxc: mxc as string,
        mx,
        asked: picturesHeldNow(),
      });
    }
  }, [active, known, held, signIn, mxc, mx]);
  return hue;
};

/**
 * The color of a name drawn from the profile picture `mxc`, when the
 * setting is on and the picture has a usable hue; `undefined` otherwise,
 * for the name to keep the color it has. A name is colored through
 * `useNameColor`, never with this alone.
 */
export const usePictureNameColor = (
  mxc: string | undefined,
  enabled = true
): string | undefined => {
  const [on] = useSetting('pictureNameColors');
  const { kind } = useTheme();
  const hue = usePictureHue(mxc, on && enabled);
  return typeof hue === 'number' ? nameColor(hue, kind) : undefined;
};
