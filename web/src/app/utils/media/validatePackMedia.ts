/* eslint-disable max-classes-per-file */
import { loadPictureWithin } from './loadPictureWithin';
import { MediaTooLargeError } from './mediaTooLarge';
import { PACK_MAX_PIXELS } from './packMediaPolicy';
import { asPicture } from './receivedMedia';

const validations = new WeakMap<Blob, Promise<void>>();
const dimensions = new WeakMap<Blob, { width: number; height: number }>();
const invalid = new WeakSet<Blob>();
export const invalidatePackBlob = (blob: Blob) => invalid.add(blob);
export const packBlobDimensions = (blob: Blob) => dimensions.get(blob);

export class InvalidPackMediaError extends Error {}
export class PackMediaTooLargeError extends Error {}
/** The picture was not decoded in time, which says nothing about the file. */
export class PackMediaDecodeTimeoutError extends Error {}

// Byte signatures cannot prove an image is decodable. Share one native decode
// per Blob, then release its temporary image and object URL immediately.
export const validatePackMedia = (blob: Blob): Promise<void> => {
  if (invalid.has(blob)) return Promise.reject(new InvalidPackMediaError('Image failed display'));
  const cached = validations.get(blob);
  if (cached) return cached;
  const validation = (async () => {
    const picture = await asPicture(blob).catch(() => {
      throw new InvalidPackMediaError('Not a picture');
    });
    const image = new Image();
    const url = URL.createObjectURL(picture);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        loadPictureWithin(image, url, PACK_MAX_PIXELS).then(() => image.decode()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new PackMediaDecodeTimeoutError('Image decode timed out')),
            10_000
          );
        }),
      ]);
      dimensions.set(blob, { width: image.naturalWidth, height: image.naturalHeight });
    } catch (error) {
      if (error instanceof PackMediaDecodeTimeoutError) {
        validations.delete(blob);
        throw error;
      }
      if (error instanceof MediaTooLargeError)
        throw new PackMediaTooLargeError('Image has too many pixels');
      throw new InvalidPackMediaError('Image could not be decoded');
    } finally {
      clearTimeout(timer);
      image.removeAttribute('src');
      URL.revokeObjectURL(url);
    }
  })();
  validations.set(blob, validation);
  return validation;
};
