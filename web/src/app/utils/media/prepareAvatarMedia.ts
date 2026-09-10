import { preparePackMedia } from './preparePackMedia';

// Share the bounded encoder/queue and preservation checks, but no pack upload,
// registry, metadata serialization, or unused thumbnail upload.
export const prepareAvatarMedia = (
  file: File,
  options: { optimize: boolean; signal: AbortSignal }
) =>
  preparePackMedia(file, {
    ...options,
    targets: { original: 512, preview: 512 },
    generatePreview: false,
  });
