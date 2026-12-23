import { MediaTooLargeError } from './mediaTooLarge';

/**
 * Loads the picture at `url` into `image` as far as its size is known, which
 * takes no memory for its pixels, and rejects with {@link MediaTooLargeError}
 * when it has more than `maxPixels`. This comes before anything that decodes it.
 */
export const loadPictureWithin = (
  image: HTMLImageElement,
  url: string,
  maxPixels: number
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const settle = (error?: Error) => {
      image.onload = null;
      image.onerror = null;
      if (error) reject(error);
      else resolve();
    };
    image.onload = () =>
      settle(
        image.naturalWidth * image.naturalHeight > maxPixels ? new MediaTooLargeError() : undefined
      );
    image.onerror = () => settle(new Error('Image could not be loaded'));
    image.src = url;
  });
