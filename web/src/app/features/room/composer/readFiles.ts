import { atom, type PrimitiveAtom, type createStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import {
  filesBeingReadAtomFamily,
  roomIdToUploadItemsAtomFamily,
  signInOfDraft,
  type FileBeingRead,
  type TUploadItem,
} from '../../../state/room/roomInputDrafts';
import { isSignInRetired } from '../../../state/signIns';
import { getFileName } from '../../../utils/fileName';
import { readingFiles } from '../../../utils/filesBeingRead';

type Store = ReturnType<typeof createStore>;

/** What `useImageCompression` makes of files: nothing for one that cannot be read. */
export type BuildItems = (files: File[]) => Promise<(TUploadItem | undefined)[]>;

export type GivenFile = { file: File; spoiler?: boolean };

/**
 * A message that was sent while its files were still being read. It goes once
 * all of them are on the board.
 */
export type WaitingSend = {
  /** The words it was sent with. */
  words: string;
  /** Whether any file came to the board since. */
  gotFile: boolean;
};
/** It belongs to the place: who leaves and comes back in time finds it waiting still. */
export const waitingSendAtomFamily = atomFamily<string, PrimitiveAtom<WaitingSend | undefined>>(
  () => atom<WaitingSend | undefined>(undefined)
);

/** Puts read files on the board in one go with taking them off the list of those being read. */
const putOnBoardAtom = atom(
  null,
  (get, set, key: string, given: FileBeingRead[], items: TUploadItem[]) => {
    const reading = filesBeingReadAtomFamily(key);
    set(
      reading,
      get(reading).filter((one) => !given.includes(one))
    );
    if (items.length === 0) return;
    set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: items });
    const waiting = waitingSendAtomFamily(key);
    set(waiting, (now) => now && { ...now, gotFile: true });
  }
);

/**
 * Takes files that are still being read off a place. A message that waits for
 * them does not go by itself any more: it is another one now.
 */
export const dropBeingReadAtom = atom(null, (get, set, key: string, ids: string[]) => {
  const reading = filesBeingReadAtomFamily(key);
  const rest = get(reading).filter(({ id }) => !ids.includes(id));
  if (rest.length === get(reading).length) return;
  set(reading, rest);
  set(waitingSendAtomFamily(key), undefined);
});

/** Resolves once a file is no longer waited for. */
const takenOff = (store: Store, key: string, one: FileBeingRead): Promise<undefined> =>
  new Promise((resolve) => {
    const reading = filesBeingReadAtomFamily(key);
    let stop: (() => void) | undefined;
    const look = () => {
      if (store.get(reading).includes(one)) return;
      stop?.();
      resolve(undefined);
    };
    stop = store.sub(reading, look);
    look();
  });

/**
 * Reads files for a place and puts them on its board together, in their order,
 * wherever the person is by then. Answers the names of those that could not be
 * read. A file that is taken off meanwhile holds up no other one.
 */
export const readFilesFor = async (
  store: Store,
  key: string,
  files: GivenFile[],
  buildItems: BuildItems
): Promise<string[]> => {
  if (files.length === 0 || isSignInRetired(signInOfDraft(key))) return [];
  const given = files.map(
    ({ file, spoiler = false }): FileBeingRead => ({
      id: crypto.randomUUID(),
      file,
      spoiler,
    })
  );
  const reading = filesBeingReadAtomFamily(key);
  store.set(reading, (now) => [...now, ...given]);

  // One that is taken off is not being read any more, for a restart either.
  const built = await readingFiles(
    Promise.all(
      given.map((one) =>
        Promise.race([
          buildItems([one.file]).then(
            ([item]) => item,
            () => undefined
          ),
          takenOff(store, key, one),
        ])
      )
    )
  );

  const wanted = store.get(reading);
  const items: TUploadItem[] = [];
  const unread: string[] = [];
  given.forEach((one, index) => {
    if (!wanted.includes(one)) return;
    const item = built[index];
    // The card on the board stays the one that stood there while it was read.
    if (item) items.push({ ...item, id: one.id, metadata: { markedAsSpoiler: one.spoiler } });
    else unread.push(getFileName(one.file));
  });
  store.set(putOnBoardAtom, key, given, items);
  return unread;
};
