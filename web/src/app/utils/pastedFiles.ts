import { appCommand } from '../host/ways';
import { readInTurn } from './readInTurn';

/**
 * What was pasted: files, the names of what cannot be attached at all, and
 * those of the files past what one paste may bring.
 */
export type Pasted = { files: File[]; refused: string[]; overLimit: string[] };

/** One pasted file as the app tells of it (`src-tauri/src/pasted_files.rs`). */
type PastedFile = { id: number; name: string; type: string; size: number; modified?: number };

const readFile = async ({ id, name, type, size, modified }: PastedFile): Promise<File> => {
  const parts: Blob[] = [];
  let read = 0;
  while (read < size) {
    // eslint-disable-next-line no-await-in-loop
    const part = new Blob([await appCommand<ArrayBuffer>('pasted_part', { id, start: read })]);
    if (part.size === 0) throw new Error('the pasted file became shorter');
    parts.push(part);
    read += part.size;
  }
  return new File(parts, name, { type, lastModified: modified });
};

/**
 * What the user just pasted, from the app, where the paste event does not
 * carry it (`pastedFilesFrom`). The app answers only right after a paste, and
 * once.
 */
export const readPastedFiles = async (): Promise<Pasted> => {
  const { files, refused, overLimit } = await appCommand<
    Omit<Pasted, 'files'> & { files: PastedFile[] }
  >('pasted_files');
  const unread = [...refused];
  const read = await readInTurn(files, readFile, ({ name }, error) => {
    // eslint-disable-next-line no-console
    console.warn('[paste] could not read a pasted file', error);
    unread.push(name);
  });
  return { files: read, refused: unread, overLimit };
};

/** What is said of files past what one paste may bring (`LARGEST` in the app). */
export const pasteLimitNotice = (names: string[]): string => {
  const quoted = names.map((name) => `“${name}”`);
  const last = quoted.pop();
  const listed =
    quoted.length === 0 ? last : `${quoted.join(', ')}${quoted.length > 1 ? ',' : ''} and ${last}`;
  return `You can paste up to 512 MB at once. Use Attach for the skipped ${
    names.length === 1 ? 'file' : 'files'
  } ${listed}.`;
};
