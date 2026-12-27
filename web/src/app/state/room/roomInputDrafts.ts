import {
  atom,
  createStore,
  getDefaultStore,
  type Atom,
  type Getter,
  type PrimitiveAtom,
  type Setter,
  type SetStateAction,
  type WritableAtom,
} from 'jotai';
import { atomFamily } from 'jotai-family';
import type { Descendant } from 'slate';
import type { EventRelation } from '../../../types/matrix/events';
import { createListAtom, type TListAtom } from '../list';
import { isSignInRetired, onSignInRecovered, onSignInsChanged } from '../signIns';
import { draftKey, draftPlaceOf, signInOfDraft } from './draftKey';
import {
  isStoredElsewhere,
  isUnwritten,
  readStoredDraft,
  removeStoredDraft,
  storedDraftKeys,
  storedElsewhere,
  writeStoredDraft,
  type DraftKind,
} from './draftStorage';
import type { TUploadItem } from './uploadItem';

export { draftKey, signInOfDraft } from './draftKey';
export type * from './uploadItem';

/** The message that is answered. The outbox writes it down as well: its fields keep their names. */
export type IReplyDraft = {
  /** Missing where only the event is known. */
  userId?: string;
  eventId: string;
  body: string;
  formattedBody?: string;
  /** How older versions named the thread. */
  relation?: EventRelation;
  /** The thread the answer goes into. */
  threadRoot?: string;
};

/** An edit that was left open: of a message by its event, or by its transaction while on its way. */
export type IEditDraft = {
  eventId?: string;
  txnId?: string;
  /** The message as it was when the edit began. */
  before: string;
  text: Descendant[];
};

/** A file whose details are still being read: what stands in its place on the board until then. */
export type FileBeingRead = { id: string; file: File; spoiler: boolean };

type Store = ReturnType<typeof createStore>;
type DraftAtom<T> = WritableAtom<T, [SetStateAction<T>], void>;
export type TMsgDraftAtom = DraftAtom<Descendant[]>;

// --- What is written down ---------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Drafts of one kind, each with its place's name. What the device has of one is
 * there the first time it is asked for, and each change is written down. Other
 * pages change them too: `now` says what there is of one at this moment, and
 * `refresh` has the page go by that. `join` puts together what another page
 * wrote and what only this one has.
 */
const storedDrafts = <T>(
  kind: DraftKind,
  empty: T,
  read: (stored: unknown) => T,
  join: (stored: T, held: T) => T
) => {
  const heldBy = new WeakMap<DraftAtom<T>, PrimitiveAtom<T>>();
  const family = atomFamily<string, DraftAtom<T>>((key) => {
    const held = atom<T>(read(readStoredDraft(kind, key)));
    const draft: DraftAtom<T> = atom(
      (get) => get(held),
      (get, set, update) => {
        const given = typeof update === 'function' ? (update as (now: T) => T)(get(held)) : update;
        const next = isSignInRetired(signInOfDraft(key)) ? empty : given;
        set(held, next);
        writeStoredDraft(kind, key, next);
      }
    );
    heldBy.set(draft, held);
    return draft;
  });

  const now = (get: Getter, key: string): T => {
    const held = get(family(key));
    if (isSignInRetired(signInOfDraft(key)) || !isStoredElsewhere(kind, key)) return held;
    const stored = read(storedElsewhere(kind, key));
    return isUnwritten(kind, key) ? join(stored, held) : stored;
  };
  const refresh = (get: Getter, set: Setter, key: string): void => {
    const draft = family(key);
    const held = heldBy.get(draft);
    if (!held || !isStoredElsewhere(kind, key)) return;
    const current = now(get, key);
    readStoredDraft(kind, key);
    if (isUnwritten(kind, key)) set(draft, current);
    else set(held, current);
  };
  return { family, now, refresh };
};

const NO_WORDS: Descendant[] = [];
const NO_EDITS: IEditDraft[] = [];

const readWords = (stored: unknown): Descendant[] =>
  Array.isArray(stored) && stored.every(isRecord) ? (stored as Descendant[]) : NO_WORDS;
const wordDrafts = storedDrafts<Descendant[]>('text', NO_WORDS, readWords, (stored, held) => [
  ...stored,
  ...held,
]);
/** The words that wait in a place, while its message box is not there to hold them. */
export const roomIdToMsgDraftAtomFamily = wordDrafts.family;

const replyDrafts = storedDrafts<IReplyDraft | undefined>(
  'reply',
  undefined,
  (stored) =>
    isRecord(stored) && typeof stored.eventId === 'string' && typeof stored.body === 'string'
      ? (stored as IReplyDraft)
      : undefined,
  (stored, held) => held ?? stored
);
export const roomIdToReplyDraftAtomFamily = replyDrafts.family;

const editDrafts = storedDrafts<IEditDraft[]>(
  'edit',
  NO_EDITS,
  (stored) =>
    Array.isArray(stored)
      ? stored.filter((one) => isRecord(one) && Array.isArray(one.text))
      : NO_EDITS,
  (stored, held) => [
    ...stored.filter(
      (one) => !held.some(({ eventId, txnId }) => eventId === one.eventId && txnId === one.txnId)
    ),
    ...held,
  ]
);
/** The edits left open in a place, the last one at the end. */
export const roomIdToEditDraftsAtomFamily = editDrafts.family;

/** The words that wait in a place at this moment, whichever page left them there. */
export const waitingWords = ({ get }: Pick<Store, 'get'>, key: string): Descendant[] =>
  wordDrafts.now(get, key);

/** Has the page go by what the device has of a place's words, before it adds to them. */
export const refreshWordsAtom = atom(null, (get, set, key: string): void =>
  wordDrafts.refresh(get, set, key)
);
/** The same for all that waits in a place, as it is opened. */
export const refreshDraftsAtom = atom(null, (get, set, key: string): void => {
  wordDrafts.refresh(get, set, key);
  replyDrafts.refresh(get, set, key);
  editDrafts.refresh(get, set, key);
});

/** What another page put away in a place while this one has it open. */
const wordsFromElsewhere = (key: string): Descendant[] => readWords(storedElsewhere('text', key));

/**
 * Writes the words of an open message box down, which keeps them itself. What
 * another page put there stays: the box adds its own as it leaves the place.
 */
export const keepLiveMsgDraft = (key: string, text: Descendant[]): void => {
  if (wordsFromElsewhere(key).length === 0) writeStoredDraft('text', key, text);
};
/** Writes them down as the page ends: with that, as this may be the last of the box. */
export const keepLastMsgDraft = (key: string, text: Descendant[]): void =>
  writeStoredDraft('text', key, [...wordsFromElsewhere(key), ...text]);
/** What became of them, if the page comes back after all; undefined if they were not written. */
export const lastMsgDraft = (key: string): Descendant[] | undefined =>
  isUnwritten('text', key) ? undefined : readWords(readStoredDraft('text', key));

/** Writes the edits of a place down, of which one is open. */
export const keepLiveEditDrafts = (key: string, edits: IEditDraft[]): void =>
  writeStoredDraft('edit', key, edits);

// --- What is only in memory -------------------------------------------------------

/** The files on a place's board, in the order in which they go out. */
export const roomIdToUploadItemsAtomFamily = atomFamily<string, TListAtom<TUploadItem>>(() =>
  createListAtom<TUploadItem>()
);

/** Files given to a place that has yet to take them in: shared, or given while it was opening. */
export const roomIdToHandedFilesAtomFamily = atomFamily<string, DraftAtom<File[]>>((key) => {
  const held = atom<File[]>([]);
  return atom(
    (get) => get(held),
    (get, set, update) => {
      const files = typeof update === 'function' ? update(get(held)) : update;
      set(held, isSignInRetired(signInOfDraft(key)) ? [] : files);
    }
  );
});

export const filesBeingReadAtomFamily = atomFamily<string, PrimitiveAtom<FileBeingRead[]>>(() =>
  atom<FileBeingRead[]>([])
);

/** Whether the message box that shows a place holds words or an edit itself. */
export const boxInUseAtomFamily = atomFamily<string, PrimitiveAtom<boolean>>(() => atom(false));

type FileFamily = {
  (key: string): Atom<readonly unknown[]>;
  getParams: () => Iterable<string>;
  remove: (key: string) => void;
};
const fileFamilies: FileFamily[] = [
  roomIdToUploadItemsAtomFamily,
  roomIdToHandedFilesAtomFamily,
  filesBeingReadAtomFamily,
];

/** Whether files wait anywhere that would be lost with the page. */
export const anyFilesWaiting = (store: Pick<Store, 'get'>): boolean =>
  fileFamilies.some((family) =>
    Array.from(family.getParams()).some((key) => store.get(family(key)).length > 0)
  );

/** Whether a place has words or files that were not sent. */
const holdsWordsOrFiles = (get: Getter, key: string): boolean =>
  get(boxInUseAtomFamily(key)) ||
  wordDrafts.now(get, key).length > 0 ||
  fileFamilies.some((family) => get(family(key)).length > 0);

export const draftHoldsSomething = (get: Getter, key: string): boolean =>
  holdsWordsOrFiles(get, key) || replyDrafts.now(get, key) !== undefined;

/** Puts words back where they were written, but never over other words or files. */
export const restoreDraftWordsAtom = atom(
  null,
  (get, set, key: string, text: Descendant[]): boolean => {
    if (isSignInRetired(signInOfDraft(key)) || holdsWordsOrFiles(get, key)) return false;
    set(roomIdToMsgDraftAtomFamily(key), text);
    return true;
  }
);

/** Puts a message back where it was written, if there is nothing else. */
export const restoreRoomInputDraftAtom = atom(
  null,
  (
    get,
    set,
    key: string,
    text: Descendant[],
    reply?: IReplyDraft,
    files?: TUploadItem[]
  ): boolean => {
    if (isSignInRetired(signInOfDraft(key)) || draftHoldsSomething(get, key)) return false;
    set(roomIdToMsgDraftAtomFamily(key), text);
    set(roomIdToReplyDraftAtomFamily(key), reply);
    if (files?.length) set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: files });
    return true;
  }
);

// --- When a sign-in ends or is recovered --------------------------------------------

const DRAFT_KINDS: DraftKind[] = ['text', 'reply', 'edit'];

/** Every place of which the page or the device has something. */
const knownKeys = (): Set<string> =>
  new Set([
    ...roomIdToMsgDraftAtomFamily.getParams(),
    ...roomIdToReplyDraftAtomFamily.getParams(),
    ...roomIdToEditDraftsAtomFamily.getParams(),
    ...fileFamilies.flatMap((family) => Array.from(family.getParams())),
    ...DRAFT_KINDS.flatMap(storedDraftKeys),
  ]);

const emptyPlace = (store: Pick<Store, 'get' | 'set'>, key: string): void => {
  store.set(roomIdToMsgDraftAtomFamily(key), NO_WORDS);
  store.set(roomIdToReplyDraftAtomFamily(key), undefined);
  store.set(roomIdToEditDraftsAtomFamily(key), NO_EDITS);
  const items = roomIdToUploadItemsAtomFamily(key);
  store.set(items, { type: 'DELETE', item: store.get(items) });
  store.set(roomIdToHandedFilesAtomFamily(key), []);
  store.set(filesBeingReadAtomFamily(key), []);
};

/** Drops all that an account has waiting, as it is removed from the device. */
export const clearRoomInputDrafts = (store: Store, account: string): void => {
  knownKeys().forEach((key) => {
    if (draftPlaceOf(key)?.account === account) emptyPlace(store, key);
  });
};

/** Drops the drafts of a sign-in that ended, and those that say of none whose they are. */
export const forgetDrafts = (signIn: string | undefined): void => {
  const store = getDefaultStore();
  knownKeys().forEach((key) => {
    const of = signInOfDraft(key);
    if (of !== undefined && of !== signIn) return;
    emptyPlace(store, key);
    DRAFT_KINDS.forEach((kind) => removeStoredDraft(kind, key));
    // Whoever still holds one of these has the last of it: the next is a new one.
    roomIdToMsgDraftAtomFamily.remove(key);
    roomIdToReplyDraftAtomFamily.remove(key);
    roomIdToEditDraftsAtomFamily.remove(key);
    fileFamilies.forEach((family) => family.remove(key));
  });
};

/** Gives the drafts of one sign-in to another of the same account, which keeps what it has. */
const moveDrafts = (from: string, to: string): void => {
  const store = getDefaultStore();
  store.set(refreshDraftsAtom, from);
  store.set(refreshDraftsAtom, to);
  const [words, newWords] = [roomIdToMsgDraftAtomFamily(from), roomIdToMsgDraftAtomFamily(to)];
  if (store.get(newWords).length === 0) store.set(newWords, store.get(words));
  const [reply, newReply] = [roomIdToReplyDraftAtomFamily(from), roomIdToReplyDraftAtomFamily(to)];
  if (store.get(newReply) === undefined) store.set(newReply, store.get(reply));
  const [edits, newEdits] = [roomIdToEditDraftsAtomFamily(from), roomIdToEditDraftsAtomFamily(to)];
  if (store.get(newEdits).length === 0) store.set(newEdits, store.get(edits));

  const [items, newItems] = [
    roomIdToUploadItemsAtomFamily(from),
    roomIdToUploadItemsAtomFamily(to),
  ];
  if (store.get(newItems).length === 0) {
    store.set(newItems, { type: 'PUT', item: store.get(items) });
  }
  // Files still being read are read anew for the place they now wait in.
  const waiting = [
    ...store.get(filesBeingReadAtomFamily(from)).map(({ file }) => file),
    ...store.get(roomIdToHandedFilesAtomFamily(from)),
  ];
  const handed = roomIdToHandedFilesAtomFamily(to);
  if (waiting.length > 0) store.set(handed, [...store.get(handed), ...waiting]);
  emptyPlace(store, from);
};

/** The sign-in that has what the one before it had, by the ID of that. */
const recoveredAs = new Map<string, string>();

/** The name a place has now: its sign-in may have been recovered since `key` was made. */
export const draftKeyNow = (key: string): string => {
  const place = draftPlaceOf(key);
  let signIn = place?.signIn;
  if (!place || signIn === undefined || !recoveredAs.has(signIn)) return key;
  while (recoveredAs.has(signIn)) signIn = recoveredAs.get(signIn) as string;
  return draftKey(place.account, place.roomId, place.threadRootId, signIn);
};

onSignInRecovered(({ account, signIn, previous }) => {
  previous.forEach((before) => {
    if (before !== signIn) recoveredAs.set(before, signIn);
  });
  const places = Array.from(knownKeys(), (key) => ({ key, place: draftPlaceOf(key) }));
  // The last of the sign-ins before it comes first, and so has its drafts taken.
  previous.forEach((before) => {
    places.forEach(({ key, place }) => {
      if (place?.account !== account || place.signIn !== before) return;
      moveDrafts(key, draftKey(account, place.roomId, place.threadRootId, signIn));
    });
  });
});

onSignInsChanged(({ ended }) => ended.forEach(({ signIn }) => forgetDrafts(signIn)));
