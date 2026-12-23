import { MediaTooLargeError } from '../mediaTooLarge';

// libheif-js ships no usable types for its high-level HeifDecoder API (the
// bundled .d.ts only covers the low-level embind module), so type the slice we
// use by hand.
type HeifImage = {
  get_width(): number;
  get_height(): number;
  display(
    imageData: { data: Uint8ClampedArray; width: number; height: number },
    cb: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void
  ): void;
  free?(): void;
};
type HeifDecoder = { decode(data: Uint8Array): HeifImage[] };
export type LibheifModule = { HeifDecoder: new () => HeifDecoder };

export type HeifPixels = {
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
};

/**
 * The pixels of the main picture of a HEIC/HEIF file. Its size is known
 * before anything of it is decoded: one of more than `maxPixels` is refused
 * with {@link MediaTooLargeError} then, before it takes any memory.
 */
export const decodeHeif = async (
  libheif: LibheifModule,
  bytes: Uint8Array,
  maxPixels: number
): Promise<HeifPixels> => {
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(bytes);
  if (!images || images.length === 0) {
    throw new Error('No image found in HEIC container');
  }
  // images[0] is the primary/main image of the container.
  const [image] = images;
  try {
    const width = image.get_width();
    const height = image.get_height();
    if (!width || !height) throw new Error('HEIC image has zero dimensions');
    if (width * height > maxPixels) throw new MediaTooLargeError();
    const rgba = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => {
      image.display({ data: rgba, width, height }, (result) => {
        if (!result) reject(new Error('HEIC decode failed'));
        else resolve();
      });
    });
    return { width, height, rgba };
  } finally {
    images.forEach((img) => img.free?.());
  }
};
