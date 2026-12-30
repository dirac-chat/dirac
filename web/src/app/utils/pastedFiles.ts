import { appCommand } from '../host/ways';
import { readInTurn } from './readInTurn';

/** What was pasted: files, and the names of what cannot be attached. */
export type Pasted = { files: File[]; refused: string[] };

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
  const { files, refused } = await appCommand<{ files: PastedFile[]; refused: string[] }>(
    'pasted_files'
  );
  const unread = [...refused];
  const read = await readInTurn(files, readFile, ({ name }, error) => {
    // eslint-disable-next-line no-console
    console.warn('[paste] could not read a pasted file', error);
    unread.push(name);
  });
  return { files: read, refused: unread };
};
