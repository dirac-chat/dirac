import { useEffect, useState } from 'react';
import { inspectAnimatedImageFile } from './animatedImage';

/** The first frame of a picture, within `size` pixels each way, as a picture of its own. */
export const firstFrame = async (blob: Blob, size: number): Promise<Blob> => {
  const image = new Image();
  const url = URL.createObjectURL(blob);
  const canvas = document.createElement('canvas');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        image.src = url;
        await image.decode();
        const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Poster canvas unavailable');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (value) => (value ? resolve(value) : reject(new Error('Poster unavailable'))),
            'image/png'
          );
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Poster preparation timed out')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
};

/** As large as a picture in a message gets on a dense screen. */
const STILL_EDGE = 1024;

/** What each picture stands still as: itself, where it does not move. */
const stills = new WeakMap<Blob, Blob>();
const making = new WeakMap<Blob, Promise<Blob>>();

const stillOf = (blob: Blob): Promise<Blob> => {
  const under = making.get(blob);
  if (under) return under;
  const made = inspectAnimatedImageFile(blob)
    .then(({ animated }) => (animated ? firstFrame(blob, STILL_EDGE) : blob))
    // One whose frame cannot be drawn shows as it is.
    .catch(() => blob)
    .then((still) => {
      stills.set(blob, still);
      return still;
    });
  making.set(blob, made);
  return made;
};

/**
 * `blob` without its motion while `wanted`, nothing until that is drawn, and
 * `blob` itself otherwise.
 */
export const useStillPicture = (blob: Blob | undefined, wanted: boolean): Blob | undefined => {
  const [, setMade] = useState<Blob>();
  const still = blob && wanted && blob.type !== 'image/jpeg' ? stills.get(blob) : blob;
  const missing = still ? undefined : blob;
  useEffect(() => {
    if (!missing) return undefined;
    let live = true;
    stillOf(missing).then((made) => {
      if (live) setMade(made);
    });
    return () => {
      live = false;
    };
  }, [missing]);
  return still;
};
