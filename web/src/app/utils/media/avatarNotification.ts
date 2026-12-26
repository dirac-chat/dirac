import { color } from 'folds';
import { cssColorMXID } from '../../../util/colorMXID';
import { nameInitials } from '../common';
import { picturesHeldNow } from '../../state/hooks/picturesHeld';
import type { MediaClient } from './mediaClient';
import { avatarMxc } from './avatarSource';
import { loadAvatarMedia } from './loadAvatarMedia';
import { withNativeAvatar } from './nativeAvatar';

/** The side of a notification's picture, in pixels. */
const SIZE = 128;
/** How long a notification waits for a picture this device does not hold. */
const PATIENCE = 1_000;

const tile = (draw: (context: CanvasRenderingContext2D) => void): HTMLCanvasElement => {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no canvas for a notification picture');
  draw(context);
  return canvas;
};

/** The picture whole, its middle where it is not square. */
const pictureTile = (blob: Blob): Promise<HTMLCanvasElement> =>
  withNativeAvatar(blob, 4_000_000, async (image) =>
    tile((context) => {
      const { naturalWidth: width, naturalHeight: height } = image;
      const side = Math.min(width, height);
      context.drawImage(
        image,
        (width - side) / 2,
        (height - side) / 2,
        side,
        side,
        0,
        0,
        SIZE,
        SIZE
      );
    })
  );

/** What Dirac shows for `id` without a picture: the initial on its color. */
const initialTile = (id: string, name: string): HTMLCanvasElement => {
  const style = getComputedStyle(document.body);
  const value = (variable: string) =>
    style.getPropertyValue(variable.replace(/^var\((.*)\)$/, '$1')).trim();
  return tile((context) => {
    context.fillStyle = value(cssColorMXID(id)) || '#2C6196';
    context.fillRect(0, 0, SIZE, SIZE);
    context.fillStyle = value(color.Surface.Container) || '#FFFFFF';
    context.font = `600 ${SIZE / 2}px ${style.fontFamily || 'sans-serif'}`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(nameInitials(name), SIZE / 2, SIZE / 2 + SIZE / 32);
  });
};

export type NotificationPicture = {
  /** What the notification shows now. */
  picture: HTMLCanvasElement;
  /** The picture to show in its place once it is here, if it comes at all. */
  later?: Promise<HTMLCanvasElement | undefined>;
};

/**
 * The picture a notification about `id`, called `name`, shows: its avatar
 * `source`, fetched when this device does not hold it. A notification does
 * not wait long for that: it shows the initial until the picture is here,
 * and where there is none, or pictures wait for a press.
 */
export const notificationPicture = async (
  mx: MediaClient | undefined,
  source: string | undefined,
  { id, name }: { id: string; name: string }
): Promise<NotificationPicture> => {
  const mxc = mx && !picturesHeldNow() ? avatarMxc(mx, source) : undefined;
  if (!mx || !mxc) return { picture: initialTile(id, name) };
  const picture = loadAvatarMedia(mx, mxc, { size: SIZE, animated: false, authentication: true })
    .then(pictureTile)
    .catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), PATIENCE);
  });
  const first = await Promise.race([picture, late]);
  clearTimeout(timer);
  if (first === 'late') return { picture: initialTile(id, name), later: picture };
  return { picture: first ?? initialTile(id, name) };
};
