import { isHostFile } from '../../../backend/hostFile';
import { amendShared, type Change } from '../../../backend/sharedCopy';
import { isHeicBytes } from './codecs/heicCodec';
import { sniffImageFormat } from './compression/classifyImage';
import { filmsInPicture, stripGeoMetadataBytes } from './compression/stripMetadata';
import { filmFormat, placeInFilm } from './filmPlace';

const PICTURES = new Set(['jpeg', 'png', 'gif', 'webp', 'heic', 'avif', 'tiff']);

const ZEROS = new Uint8Array(256 * 1024);

const zeros = (length: number): Blob[] => {
  const all = new Blob([ZEROS]);
  const parts = Array<Blob>(Math.floor(length / all.size)).fill(all);
  return [...parts, all.slice(0, length % all.size)];
};

/** The file with the changes, of which nothing else is read. */
const changed = (file: File, changes: Change[]): File => {
  const parts: BlobPart[] = [];
  let at = 0;
  changes.forEach(({ start, length, bytes }) => {
    // Two may name the same bytes: a damaged index can.
    const skipped = Math.max(at - start, 0);
    if (skipped >= length) return;
    parts.push(file.slice(at, start + skipped));
    if (bytes) parts.push(bytes.slice(skipped) as Uint8Array<ArrayBuffer>);
    else parts.push(...zeros(length - skipped));
    at = start + length;
  });
  return new File([...parts, file.slice(at)], file.name, {
    type: file.type,
    lastModified: file.lastModified,
  });
};

const filmWithoutPlace = async (file: File, format: 'mp4' | 'matroska'): Promise<File> => {
  const changes = await placeInFilm(file, format);
  if (!changes.length) return file;
  if (!isHostFile(file)) return changed(file, changes);
  // The copy of a shared film is the app's own, and too large for the page.
  await amendShared(file, changes);
  return file;
};

const pictureWithoutPlace = async (file: File, format: string): Promise<File> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const stripped = stripGeoMetadataBytes(bytes, format);
  let result = file;
  if (stripped) {
    result = new File([stripped as Uint8Array<ArrayBuffer>], file.name, {
      type: file.type,
      lastModified: file.lastModified,
    });
  }
  // In the formats that hold films nothing has moved.
  const films = await Promise.all(
    filmsInPicture(bytes, format).map(async ({ start, end }) =>
      (
        await placeInFilm(new Blob([bytes.subarray(start, end)]), 'mp4')
      ).map((change) => ({ ...change, start: change.start + start }))
    )
  );
  const changes = films.flat();
  if (!changes.length) return result;
  const held = stripped ? result : new File([bytes], file.name, { type: file.type });
  return changed(held, changes);
};

/**
 * The file without the place a picture or a film in it says it was taken, or
 * the file itself when it says none. Everything that uploads a file somebody
 * picked passes it through here first. Pictures and films are known by their
 * first bytes, never by the name or the type they came with; of a film only its
 * index is read, of any other file only those first bytes.
 */
export const withoutPlace = async (file: File): Promise<File> => {
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const picture = isHeicBytes(head) ? 'heic' : sniffImageFormat(head);
  if (PICTURES.has(picture)) return pictureWithoutPlace(file, picture);
  const film = filmFormat(head);
  return film ? filmWithoutPlace(file, film) : file;
};
