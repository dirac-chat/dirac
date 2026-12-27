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
import { filesComeBack } from '../../../state/updateCarry';
import { getFileName } from '../../../utils/fileName';
import { readingFiles } from '../../../utils/filesBeingRead';

type Store = ReturnType<typeof createStore>;

/** What `useImageCompression` makes of files: nothing for one that cannot be read. */
export type BuildItems = (files: File[]) => Promise<(TUploadItem | undefined)[]>;

export type GivenFile = { file: File; spoiler?: boolean };

/** One that comes back after a reload. Of a `lost` one only the name is right. */
export type ReturningFile = GivenFile & { lost?: boolean };

/**
 * For how many answers a place waits that bring its files of before a reload.
 * They count as files being read, but are not known before they come.
 */
export const filesComingBackAtomFamily = atomFamily<string, PrimitiveAtom<number>>(() => atom(0));

/** Whether files are still on their way to the board of a place. */
export const awaitsFiles = (store: Pick<Store, 'get'>, key: string): boolean =>
  store.get(filesBeingReadAtomFamily(key)).length > 0 ||
  store.get(filesComingBackAtomFamily(key)) > 0;

/** The same also for a place that was not opened since the reload its files come back after. */
export const filesOnTheWay = (store: Pick<Store, 'get'>, key: string): boolean =>
  awaitsFiles(store, key) || filesComeBack(key);

/**
 * A message that was sent while its files were still being read. It goes once
 * all of them are on the board.
 */
export type WaitingSend = {
  /** The words it was sent with. */
  words: string;
  /** Whether any file came to the board since. Without one its words do not go. */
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
    if (items.length > 0) set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: items });
    set(
      waitingSendAtomFamily(key),
      (now) => now && { ...now, gotFile: now.gotFile || items.length > 0 }
    );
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

/**
 * Takes in the files a place had before a reload, once they are there, and has
 * messages wait for them if some are to come. Answers the names of those that
 * did not come back whole or could not be read.
 */
export const readReturningFiles = async (
  store: Store,
  key: string,
  returning: Promise<ReturningFile[]>,
  someCome: boolean,
  buildItems: BuildItems,
  onGiven: () => void
): Promise<string[]> => {
  const awaited = someCome ? 1 : 0;
  const coming = filesComingBackAtomFamily(key);
  store.set(coming, (now) => now + awaited);
  let reading: Promise<string[]> = Promise.resolve([]);
  let lost: ReturningFile[] = [];
  try {
    const files = await returning;
    lost = files.filter((one) => one.lost);
    const whole = files.filter((one) => !one.lost);
    // Without one of its files it is not the message that was sent.
    if (lost.length > 0) store.set(waitingSendAtomFamily(key), undefined);
    if (whole.length > 0) {
      onGiven();
      reading = readFilesFor(store, key, whole, buildItems);
    }
  } finally {
    // Not before the others count as being read: a message may wait for them.
    store.set(coming, (now) => now - awaited);
  }
  return [...lost.map(({ file }) => file.name), ...(await reading)];
};
