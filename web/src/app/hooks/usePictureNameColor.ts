import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAccount } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { useMediaClient } from './useMediaClient';
import { useTheme } from './useTheme';
import type { MediaClient } from '../utils/media/mediaClient';
import { findAvatarImage } from '../utils/media/avatarImages';
import { loadAvatarMedia } from '../utils/media/loadAvatarMedia';
import { extractVividHue, NAME_HUE_SAMPLE_SIZE, nameColor } from '../utils/nameHue';
import { getNameHue, setNameHue, subscribeNameHue, touchNameHue } from '../utils/nameHueStore';

/**
 * Whether members whose role sets them apart (moderators, admins, creators:
 * anyone above the room's default level) take their picture's color too.
 * `true`: the picture's color for everyone. `false`: those members keep
 * their role's color, and only the others take their picture's.
 */
export const PICTURE_COLOR_OVERRIDES_ROLE_COLOR = true;

/** The smallest thumbnail the homeserver is asked for (see `avatarSize`). */
const THUMBNAIL_SIZE = 64;
/** Pictures read in one idle slice. */
const BATCH = 6;

type Job = { account: string; mxc: string; mx: MediaClient };

const queue = new Map<string, Job>();
/** Pictures read, or being read, this session: each is tried once. */
const tried = new Set<string>();
/** Pictures marked as used this session (once is enough for the order). */
const touched = new Set<string>();
let scheduled = false;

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

const readHue = async (job: Job) => {
  try {
    const pixels = await decodeSmall(await smallestPicture(job));
    if (!pixels) return;
    setNameHue(
      job.account,
      job.mxc,
      extractVividHue(pixels.data, pixels.width, pixels.height) ?? null
    );
  } catch {
    // Not loadable now: the name keeps its color; tried again next session.
  }
};

const idle = (run: () => void) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 });
  else setTimeout(run, 50);
};

const drain = () => {
  scheduled = false;
  const batch = [...queue.values()].slice(0, BATCH);
  batch.forEach((job) => queue.delete(`${job.account}\n${job.mxc}`));
  Promise.all(batch.map(readHue)).finally(() => {
    if (queue.size && !scheduled) {
      scheduled = true;
      idle(drain);
    }
  });
};

const request = (job: Job) => {
  const key = `${job.account}\n${job.mxc}`;
  if (tried.has(key)) return;
  tried.add(key);
  queue.set(key, job);
  if (!scheduled) {
    scheduled = true;
    idle(drain);
  }
};

const NO_SUBSCRIPTION = () => () => undefined;

/**
 * The color of a name drawn from the profile picture `mxc`, when the
 * setting is on and the picture has a usable hue; `undefined` otherwise,
 * for the name to keep the color it has. A picture not read yet is read
 * after paint, and its hue remembered for the account.
 */
export const usePictureNameColor = (
  mxc: string | undefined,
  enabled = true
): string | undefined => {
  const [on] = useSetting(settingsAtom, 'pictureNameColors');
  const account = useAccount();
  const mx = useMediaClient();
  const { kind } = useTheme();
  const active = on && enabled && !!mxc?.startsWith('mxc://');
  const subscribe = useCallback(
    (listener: () => void) => subscribeNameHue(account, mxc as string, listener),
    [account, mxc]
  );
  const hue = useSyncExternalStore(active ? subscribe : NO_SUBSCRIPTION, () =>
    active ? getNameHue(account, mxc as string) : undefined
  );
  const known = hue !== undefined;
  useEffect(() => {
    if (!active) return;
    const key = `${account}\n${mxc}`;
    if (known) {
      if (!touched.has(key)) {
        touched.add(key);
        touchNameHue(account, mxc as string);
      }
    } else request({ account, mxc: mxc as string, mx });
  }, [active, known, account, mxc, mx]);
  return typeof hue === 'number' ? nameColor(hue, kind) : undefined;
};
