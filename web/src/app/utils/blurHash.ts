import { encode, isBlurhashValid } from 'blurhash';

/**
 * Both sides of what a picture is drawn as to be read. An impression has no
 * shape of its own, and one read of a single row or column has other colors.
 */
const READ_SIDE = 64;

/** The impression of a picture that shows while it loads, if it can be read. */
export const encodeBlurHash = (picture: HTMLImageElement): string | undefined => {
  const canvas = document.createElement('canvas');
  canvas.width = READ_SIDE;
  canvas.height = READ_SIDE;
  const context = canvas.getContext('2d');
  if (!context || !picture.naturalWidth || !picture.naturalHeight) return undefined;
  // Every pixel of a large picture counts, not the few that a quick look takes.
  context.imageSmoothingQuality = 'high';
  try {
    context.drawImage(picture, 0, 0, READ_SIDE, READ_SIDE);
    const { data } = context.getImageData(0, 0, READ_SIDE, READ_SIDE);
    return encode(data, READ_SIDE, READ_SIDE, 4, 4);
  } catch {
    return undefined;
  }
};

/** The blurred impression a message carries, or nothing where it is none. */
export const readableBlurHash = (hash: unknown): string | undefined =>
  // The longest there is has nine by nine parts.
  typeof hash === 'string' && hash.length <= 166 && isBlurhashValid(hash).result ? hash : undefined;
