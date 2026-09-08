// Uploads can be plain Blobs (for example, generated media), which have no name.
export const getFileName = (file: File | Blob, fallback = 'Attachment'): string =>
  'name' in file && typeof file.name === 'string' && file.name.length > 0 ? file.name : fallback;
