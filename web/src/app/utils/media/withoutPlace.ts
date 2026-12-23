import { isHeicBytes } from './codecs/heicCodec';
import { sniffImageFormat } from './compression/classifyImage';
import { stripGeoMetadataBytes } from './compression/stripMetadata';

/**
 * The file without the place a picture in it says it was taken, or the file
 * itself when it says none. Everything that uploads a file somebody picked
 * passes it through here first. A picture is known by its first bytes, never by
 * the name or the type it came with; of any other file only those are read.
 */
export const withoutPlace = async (file: File): Promise<File> => {
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const format = isHeicBytes(head) ? 'heic' : sniffImageFormat(head);
  if (!['jpeg', 'png', 'webp', 'heic', 'avif', 'tiff'].includes(format)) return file;
  const stripped = stripGeoMetadataBytes(new Uint8Array(await file.arrayBuffer()), format);
  if (!stripped) return file;
  return new File([stripped as Uint8Array<ArrayBuffer>], file.name, {
    type: file.type,
    lastModified: file.lastModified,
  });
};
