import type { MediaClient } from '../../utils/media/mediaClient';
import { downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { getPackMedia } from '../../utils/pack-media-store';
import { inspectPackMedia } from '../../utils/media/inspectPackMedia';
import {
  LOOK_SIDE,
  PictureLook,
  lookDistance,
  lookOf,
  looksAlike,
} from '../../utils/media/pictureLook';
import type { Picture } from '../preferences/packs/draft';

type Media = Pick<MediaClient, 'mxcUrlToHttp'>;

/** So many of the user's own are shown beside it at most. */
const SHOWN = 3;

// What is at an address never changes: each picture is looked at once.
const looks = new Map<string, Promise<PictureLook | undefined>>();

const smallOf = async (media: Media, mxc: string): Promise<Blob> => {
  const kept = await getPackMedia(mxc);
  if (kept) return kept;
  const url = mxcUrlToHttp(media, mxc, true, 96, 96, 'scale');
  if (!url) throw new Error('its address is not one of a homeserver');
  return downloadMedia(url);
};

const lookAt = async (media: Media, mxc: string): Promise<PictureLook | undefined> => {
  const bitmap = await createImageBitmap(await smallOf(media, mxc));
  const scale = LOOK_SIDE / Math.max(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return undefined;
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return lookOf(context.getImageData(0, 0, canvas.width, canvas.height));
};

const lookOfMxc = (media: Media, mxc: string): Promise<PictureLook | undefined> => {
  const known = looks.get(mxc);
  if (known) return known;
  const look = lookAt(media, mxc).catch(() => {
    looks.delete(mxc);
    return undefined;
  });
  looks.set(mxc, look);
  return look;
};

type Original = { bytes: Uint8Array; frames: number };

/** With one frame for a still picture: animations of one set often begin alike. */
const originalOf = async (media: Media, mxc: string): Promise<Original> => {
  const url = mxcUrlToHttp(media, mxc, true);
  if (!url) throw new Error('its address is not one of a homeserver');
  const blob = await downloadMedia(url);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const { animated, frameCount } = inspectPackMedia(bytes, blob.type);
  return { bytes, frames: animated ? frameCount ?? 0 : 1 };
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, at) => byte === b[at]);

/** One of the user's own that looks like it; `same` where the files are one. */
export type Near = { picture: Picture; same: boolean };

/** The user's own pictures that look like this one, the likest first. */
export const nearOwn = async (
  media: Media,
  mxc: string,
  own: Picture[],
  signal: AbortSignal
): Promise<Near[]> => {
  const look = await lookOfMxc(media, mxc);
  if (!look) return [];
  const near: { picture: Picture; distance: number }[] = [];
  for (let at = 0; at < own.length; at += 1) {
    signal.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop
    const other = await lookOfMxc(media, own[at].image.url);
    const distance = other ? lookDistance(look, other) : Infinity;
    if (looksAlike(distance)) near.push({ picture: own[at], distance });
    // One at a time, with room for what the user does meanwhile.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
  }
  if (near.length === 0) return [];
  const original = await originalOf(media, mxc);
  const found = await Promise.all(
    near
      .sort((a, b) => a.distance - b.distance)
      .map(async ({ picture }) => {
        const other = await originalOf(media, picture.image.url).catch(() => undefined);
        if (other?.frames !== original.frames) return [];
        return [{ picture, same: sameBytes(original.bytes, other.bytes) }];
      })
  );
  return found.flat().slice(0, SHOWN);
};
