import { asPicture } from './receivedMedia';

// The upload classifier only reads dimensions for formats it can optimize.
// Other browser-supported formats (e.g. BMP/AVIF) still need to display.
// Read native dimensions before requesting a decode, with a bounded timeout.
export const withNativeAvatar = async <T>(
  blob: Blob,
  maxPixels: number,
  withImage: (image: HTMLImageElement) => Promise<T>
): Promise<T> => {
  const picture = await asPicture(blob);
  const image = new Image();
  image.decoding = 'async';
  const url = URL.createObjectURL(picture);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error('Avatar could not be loaded'));
          image.src = url;
        });
        const pixels = image.naturalWidth * image.naturalHeight;
        if (!pixels || pixels > maxPixels) throw new Error('Avatar exceeds safe decoding limits');
        await image.decode();
        return withImage(image);
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Avatar decode timed out')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
};

// Unknown animation metadata must not make reduced-motion previews animate.
// A small native raster preview is also bounded regardless of the source format.
export const rasterAvatarPreview = (blob: Blob, size: number) =>
  withNativeAvatar(blob, 4_000_000, async (image) => {
    const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Avatar canvas unavailable');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('Avatar preview unavailable'))),
          'image/png'
        );
      });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  });
