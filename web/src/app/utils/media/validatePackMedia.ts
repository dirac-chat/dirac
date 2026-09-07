const validations = new WeakMap<Blob, Promise<void>>();

export class InvalidPackMediaError extends Error {}

// Byte signatures cannot prove an image is decodable. Share one native decode
// per Blob, then release its temporary image and object URL immediately.
export const validatePackMedia = (blob: Blob): Promise<void> => {
  const cached = validations.get(blob);
  if (cached) return cached;
  const validation = (async () => {
    const image = new Image();
    const url = URL.createObjectURL(blob);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      image.src = url;
      await Promise.race([
        image.decode(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Image decode timed out')), 10_000);
        }),
      ]);
    } catch {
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
