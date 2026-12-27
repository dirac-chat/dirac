import { atom, createStore, getDefaultStore, Getter, PrimitiveAtom } from 'jotai';
import { atomWithStorage, createJSONStorage } from 'jotai/utils';
import { atomFamily } from 'jotai-family';
import { Descendant } from 'slate';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { EventRelation, Mentions } from '../../../types/matrix/events';
import { createUploadAtomFamily, UploadStatus } from '../upload';
import { TUploadContent } from '../../utils/matrix';
import { createListAtom } from '../list';
import { onSignInRecovered, onSignInsChanged, signInEndedOnDevice } from '../signIns';
import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../../utils/media/animatedThumbnailTypes';
import {
  CompressionAction,
  CompressionCategory,
  ImageClassification,
  TransparentMode,
} from '../../utils/media/compression/types';

export type TUploadMetadata = {
  markedAsSpoiler: boolean;
};

export type TUploadCompressionStatus = 'pending' | 'compressing' | 'ready' | 'failed';

// Per-image compression state for flagged uploads (Ask/Auto zones). Skip-zone
// and non-image uploads carry no `compression` field and use the fast path.
export type TUploadCompression = {
  classification: ImageClassification;
  category: CompressionCategory;
  zone: 'ask' | 'auto';
  status: TUploadCompressionStatus;
  // While held, the upload card must not auto-start the upload (awaiting the
  // trial result and/or the user's decision).
  held: boolean;
  // Which variant is currently staged as `item.file`.
  variant: 'original' | 'compressed';
  // Unencrypted source blobs for each variant (the original is geo-stripped).
  originalBlob: File;
  compressedBlob?: File;
  originalSize: number;
  compressedSize?: number;
  action?: CompressionAction;
  // Whether the trial result cleared the gain-gate (compressed variant worth it).
  gainOk?: boolean;
  // The compressed variant is available to toggle to/from until the message is
  // posted (per-image Undo).
  undoable: boolean;
  failedReason?: string;
  // Transparent-only: which shrink lever produced `compressedBlob` (dialog
  // opt-ins beyond the default downscale-to-PNG).
  transparentMode?: TransparentMode;
};

// The composer text that travels with an attachment. When set, this becomes the
// media event's `body`/`formatted_body` caption (MSC2530), and any reply/mention
// metadata for the message rides on the same event — so "a message with an image
// attached" is a single event, not a separate text + image pair. Bound to an item
// (not a transient ref) so it survives upload retries and stays with its file.
export type TUploadCaption = {
  body: string;
  formattedBody?: string;
  mentions?: Mentions;
};

export type TUploadItem = {
  id: string;
  file: TUploadContent;
  originalFile: TUploadContent;
  metadata: TUploadMetadata;
  encInfo: EncryptedAttachmentInfo | undefined;
  animatedImage?: AnimatedImageInspection;
  animatedThumbnail: AnimatedThumbnailPrepResult;
  compression?: TUploadCompression;
  caption?: TUploadCaption;
};

export type TUploadListAtom = ReturnType<typeof createListAtom<TUploadItem>>;

const accountDraftPrefix = (account: string): string => `${JSON.stringify(account)} `;

/**
 * What the drafts below are kept by: a room's main timeline, or one thread
 * of it, of one account and one sign-in of it. Each has a draft of its own
 * (text, the message it answers, staged files), so what was written for one
 * is never sent to another when the user moves between them, and what a
 * sign-in wrote is never offered to another, of the same user or not. The
 * account comes first, so that all of an account's drafts can be found
 * (`clearRoomInputDrafts`).
 */
export const draftKey = (
  account: string,
  roomId: string,
  threadRootId?: string,
  signIn?: string
): string =>
  `${accountDraftPrefix(account)}${JSON.stringify([roomId, threadRootId ?? null, signIn ?? null])}`;

/** The sign-in a draft key names (`draftKey`), if any. */
export const signInOfDraft = (key: string): string | undefined => {
  try {
    const parts: unknown = JSON.parse(key.slice(key.indexOf(' [') + 1));
    return Array.isArray(parts) && typeof parts[2] === 'string' ? parts[2] : undefined;
  } catch {
    return undefined;
  }
};

export const roomIdToUploadItemsAtomFamily = atomFamily<string, TUploadListAtom>(createListAtom);

/**
 * Files handed to a draft from outside its composer (a share), waiting for
 * the composer to take them in as if they were picked there: a HEIC becomes
 * a JPEG, a picture loses its location, a large one may be compressed.
 */
export const roomIdToHandedFilesAtomFamily = atomFamily<string, PrimitiveAtom<File[]>>(() =>
  atom<File[]>([])
);

/** Whether files wait in any draft to be sent. Unlike its words they are only in memory. */
export const anyFilesWaiting = (store: ReturnType<typeof createStore>): boolean =>
  Array.from(roomIdToUploadItemsAtomFamily.getParams()).some(
    (key) => store.get(roomIdToUploadItemsAtomFamily(key)).length > 0
  ) ||
  Array.from(roomIdToHandedFilesAtomFamily.getParams()).some(
    (key) => store.get(roomIdToHandedFilesAtomFamily(key)).length > 0
  );

export const roomUploadAtomFamily = createUploadAtomFamily();

export type RoomIdToMsgAction =
  | {
      type: 'PUT';
      roomId: string;
      msg: Descendant[];
    }
  | {
      type: 'DELETE';
      roomId: string;
    };

const textDraftPrefix = 'dirac.draft.text:';
const replyDraftPrefix = 'dirac.draft.reply:';
const editDraftPrefix = 'dirac.draft.edit:';
const draftPrefixes = [textDraftPrefix, replyDraftPrefix, editDraftPrefix];

const draftStorage = <T>(key: string) =>
  createJSONStorage<T>(() => {
    try {
      const storage = window.localStorage;
      return {
        getItem: (name) => storage.getItem(name),
        setItem: (name, value: string | undefined) => {
          if (signInEndedOnDevice(signInOfDraft(key))) return;
          // Nothing waits any more: a room once written in leaves nothing behind.
          if (value === undefined || value === '[]') storage.removeItem(name);
          else storage.setItem(name, value);
        },
        removeItem: (name) => storage.removeItem(name),
      };
    } catch {
      return {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      };
    }
  });

const createMsgDraftAtom = (key: string) =>
  atomWithStorage<Descendant[]>(`${textDraftPrefix}${key}`, [], draftStorage<Descendant[]>(key), {
    getOnInit: true,
  });
export type TMsgDraftAtom = ReturnType<typeof createMsgDraftAtom>;
export const roomIdToMsgDraftAtomFamily = atomFamily<string, TMsgDraftAtom>(createMsgDraftAtom);

/**
 * Writes down what a composer on screen holds for the draft `key`, for a
 * process that ends without the composer putting it away. Only a start reads
 * it: the atom stays the empty hand-off it is while the composer is there.
 */
export const keepLiveMsgDraft = (key: string, text: Descendant[]): void => {
  const storage = draftStorage<Descendant[]>(key);
  if (text.length === 0) storage.removeItem(`${textDraftPrefix}${key}`);
  else storage.setItem(`${textDraftPrefix}${key}`, text);
};

export type IReplyDraft = {
  /** Older outbox records can supply the target before its sender is loaded. */
  userId?: string;
  eventId: string;
  body: string;
  formattedBody?: string | undefined;
  relation?: EventRelation | undefined;
  /**
   * The reply's destination, including when it was picked in the room's
   * main timeline. The draft itself stays with its composer view.
   */
  threadRoot?: string | undefined;
};
const createReplyDraftAtom = (key: string) =>
  atomWithStorage<IReplyDraft | undefined>(
    `${replyDraftPrefix}${key}`,
    undefined,
    draftStorage<IReplyDraft | undefined>(key),
    {
      getOnInit: true,
    }
  );
export type TReplyDraftAtom = ReturnType<typeof createReplyDraftAtom>;
export const roomIdToReplyDraftAtomFamily = atomFamily<string, TReplyDraftAtom>(
  createReplyDraftAtom
);

/** A message being edited when its view was left, with the words written so far. */
export type IEditDraft = {
  eventId?: string;
  /** Names a message that was still on its way. */
  txnId?: string;
  /** What the message said when the edit began (`editedTextOf`). */
  before: string;
  text: Descendant[];
};
const createEditDraftsAtom = (key: string) =>
  atomWithStorage<IEditDraft[]>(`${editDraftPrefix}${key}`, [], draftStorage<IEditDraft[]>(key), {
    getOnInit: true,
  });
/** The edits left open in the view of the draft key, the last one left at the end. */
export const roomIdToEditDraftsAtomFamily = atomFamily<
  string,
  ReturnType<typeof createEditDraftsAtom>
>(createEditDraftsAtom);

/** Writes down an edit on screen, as `keepLiveMsgDraft` does the words of a composer. */
export const keepLiveEditDrafts = (key: string, edits: IEditDraft[]): void => {
  const storage = draftStorage<IEditDraft[]>(key);
  if (edits.length === 0) storage.removeItem(`${editDraftPrefix}${key}`);
  else storage.setItem(`${editDraftPrefix}${key}`, edits);
};

/**
 * Whether anything waits in the draft `key`: words, a reply, or files. The
 * words of the composer on screen are in its editor, and not here.
 */
export const draftHoldsSomething = (get: Getter, key: string): boolean =>
  get(roomIdToMsgDraftAtomFamily(key)).length > 0 ||
  !!get(roomIdToReplyDraftAtomFamily(key)) ||
  get(roomIdToUploadItemsAtomFamily(key)).length > 0 ||
  get(roomIdToHandedFilesAtomFamily(key)).length > 0;

/**
 * Puts the words of a command that failed back into a parked draft without
 * words or files. A reply there stays: the command had not taken it.
 */
export const restoreDraftWordsAtom = atom(
  null,
  (get, set, key: string, text: Descendant[]): boolean => {
    if (
      get(roomIdToMsgDraftAtomFamily(key)).length > 0 ||
      get(roomIdToUploadItemsAtomFamily(key)).length > 0 ||
      get(roomIdToHandedFilesAtomFamily(key)).length > 0
    ) {
      return false;
    }
    set(roomIdToMsgDraftAtomFamily(key), text);
    return true;
  }
);

/** Restore a canceled submission only to a completely empty parked draft. */
export const restoreRoomInputDraftAtom = atom(
  null,
  (
    get,
    set,
    key: string,
    text: Descendant[],
    reply?: IReplyDraft,
    files: TUploadItem[] = []
  ): boolean => {
    if (draftHoldsSomething(get, key)) return false;
    set(roomIdToReplyDraftAtomFamily(key), reply);
    set(roomIdToMsgDraftAtomFamily(key), text);
    if (files.length > 0) set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: files });
    return true;
  }
);

/** Discard an account's drafts when its session is removed. */
export const clearRoomInputDrafts = (store: ReturnType<typeof createStore>, account: string) => {
  const prefix = accountDraftPrefix(account);
  const owned = (keys: Iterable<string>) =>
    Array.from(keys).filter((key) => key.startsWith(prefix));
  owned(roomIdToUploadItemsAtomFamily.getParams()).forEach((key) => {
    const itemsAtom = roomIdToUploadItemsAtomFamily(key);
    const items = store.get(itemsAtom);
    items.forEach(({ file }) => {
      const upload = store.get(roomUploadAtomFamily(file));
      if (upload.status === UploadStatus.Loading) upload.task.cancel();
      roomUploadAtomFamily.remove(file);
    });
    store.set(itemsAtom, { type: 'DELETE', item: items });
    roomIdToUploadItemsAtomFamily.remove(key);
  });
  owned(roomIdToHandedFilesAtomFamily.getParams()).forEach((key) => {
    store.set(roomIdToHandedFilesAtomFamily(key), []);
    roomIdToHandedFilesAtomFamily.remove(key);
  });
  owned(roomIdToMsgDraftAtomFamily.getParams()).forEach((key) => {
    store.set(roomIdToMsgDraftAtomFamily(key), []);
    roomIdToMsgDraftAtomFamily.remove(key);
  });
  owned(roomIdToReplyDraftAtomFamily.getParams()).forEach((key) => {
    store.set(roomIdToReplyDraftAtomFamily(key), undefined);
    roomIdToReplyDraftAtomFamily.remove(key);
  });
  owned(roomIdToEditDraftsAtomFamily.getParams()).forEach((key) => {
    store.set(roomIdToEditDraftsAtomFamily(key), []);
    roomIdToEditDraftsAtomFamily.remove(key);
  });
};

/**
 * Forgets the drafts, replies and picked files of the sign-in `signIn`, which
 * ended, and those no sign-in owns. A view still showing them is mounted
 * afresh for the next sign-in, which reads its own.
 */
export const forgetDrafts = (signIn: string | undefined): void => {
  const families = [
    roomIdToMsgDraftAtomFamily,
    roomIdToReplyDraftAtomFamily,
    roomIdToEditDraftsAtomFamily,
    roomIdToUploadItemsAtomFamily,
    roomIdToHandedFilesAtomFamily,
  ] as const;
  families.forEach((family) => {
    Array.from(family.getParams())
      .filter((key) => {
        const owner = signInOfDraft(key);
        return owner === undefined || owner === signIn;
      })
      .forEach((key) => family.remove(key));
  });
};

const prefixOf = (storageKey: string): string | undefined =>
  draftPrefixes.find((prefix) => storageKey.startsWith(prefix));

const storedDrafts = (): string[] => {
  try {
    return Object.keys(window.localStorage).filter((key) => prefixOf(key) !== undefined);
  } catch {
    return [];
  }
};

onSignInRecovered(({ account, signIn, previous }) => {
  const accountPrefix = accountDraftPrefix(account);
  const targetKey = (old: string): string | undefined => {
    if (!old.startsWith(accountPrefix)) return undefined;
    const owner = signInOfDraft(old);
    if (!owner || !previous.includes(owner)) return undefined;
    const [room, thread] = JSON.parse(old.slice(accountPrefix.length)) as [string, string | null];
    return draftKey(account, room, thread ?? undefined, signIn);
  };
  storedDrafts().forEach((storageKey) => {
    const prefix = prefixOf(storageKey) ?? '';
    const next = targetKey(storageKey.slice(prefix.length));
    if (!next) return;
    try {
      const value = window.localStorage.getItem(storageKey);
      if (value !== null && window.localStorage.getItem(prefix + next) === null) {
        window.localStorage.setItem(prefix + next, value);
      }
      if (value !== null) window.localStorage.removeItem(storageKey);
    } catch {
      // The in-memory upload draft can still be transferred.
    }
  });
  const store = getDefaultStore();
  Array.from(roomIdToUploadItemsAtomFamily.getParams()).forEach((key) => {
    const next = targetKey(key);
    if (!next) return;
    const items = store.get(roomIdToUploadItemsAtomFamily(key));
    const target = roomIdToUploadItemsAtomFamily(next);
    if (items.length && !store.get(target).length) store.set(target, { type: 'PUT', item: items });
  });
  Array.from(roomIdToHandedFilesAtomFamily.getParams()).forEach((key) => {
    const next = targetKey(key);
    if (!next) return;
    const files = store.get(roomIdToHandedFilesAtomFamily(key));
    if (!files.length) return;
    const target = roomIdToHandedFilesAtomFamily(next);
    store.set(target, [...store.get(target), ...files]);
    store.set(roomIdToHandedFilesAtomFamily(key), []);
  });
});

// In every view: a sign-in that ended takes what it was writing along.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ signIn }) => {
    forgetDrafts(signIn);
    storedDrafts().forEach((key) => {
      const prefix = prefixOf(key) ?? '';
      if (signInOfDraft(key.slice(prefix.length)) !== signIn) return;
      try {
        window.localStorage.removeItem(key);
      } catch {
        // An unavailable storage area cannot be cleared here.
      }
    });
  })
);
