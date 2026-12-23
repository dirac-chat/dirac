import { encode, isBlurhashValid } from 'blurhash';

/**
 * The hash says four colors in each direction and nothing of the shape, so a
 * small square drawing gives the same one as a large, for a fraction of the
 * work, which grows with every pixel.
 */
const SIDE = 64;

export const encodeBlurHash = (img: HTMLImageElement): string | undefined => {
  if (img.width === 0 || img.height === 0) return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = SIDE;
  canvas.height = SIDE;
  const context = canvas.getContext('2d');

  if (!context) return undefined;
  context.imageSmoothingQuality = 'high';
  context.drawImage(img, 0, 0, SIDE, SIDE);
  return encode(context.getImageData(0, 0, SIDE, SIDE).data, SIDE, SIDE, 4, 4);
};

export const validBlurHash = (hash?: string): string | undefined => {
  if (typeof hash === 'string') {
    const validity = isBlurhashValid(hash);

    return validity.result ? hash : undefined;
  }

  return undefined;
};
