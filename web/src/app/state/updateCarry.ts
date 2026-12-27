/**
 * What an update's reload takes along. The open room, thread and search are
 * in the address and come back with it. What is only in memory is written
 * down right before the reload and put back after it: the text in the
 * composers, the messages they answer and a message being edited (in the
 * tab's session storage, before the app mounts), and where the room was
 * scrolled to (when its timeline comes back), and files attached to a
 * message not yet sent (in IndexedDB, as session storage takes no files; of
 * one shared to the app only which copy it is). A restart of the app takes
 * the same along.
 * Messages already sent are the send queue's: it keeps them across a reload
 * itself, and the reload waits until it has.
 */
import { getDefaultStore } from 'jotai';
import { invoke } from '@tauri-apps/api/core';
import type { Descendant } from 'slate';
import {
  roomIdToEditDraftsAtomFamily,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  signInOfDraft,
  type IEditDraft,
  type IReplyDraft,
} from './room/roomInputDrafts';
import { isHostFile, type HostFile } from '../../backend/hostFile';
import { sharedCopyFile, type SharedCopy } from '../utils/shareTarget';
import { anyFilesBeingRead, readingFiles } from '../utils/filesBeingRead';
import { anySendsInHand, noSendsInAnyTab } from '../utils/updateHold';
import { callEmbedAtom } from './callEmbed';
import { signInEndedOnDevice } from './signIns';
import { mobileNavOpenAtom } from './mobileNav';

const CARRY_KEY = 'dirac.updateCarry';
const FILES_DB = 'dirac-update-carry';
const FILES_STORE = 'files';
/**
 * A carry older than this belongs to some other load, not the one just
 * started: that may come after several others that failed, and their pauses
 * (`index.html`).
 */
const CARRY_LIFETIME_MS = 5 * 60_000;
/** For how long after it is put back a carry says where a view was. */
const VIEWS_LIFETIME_MS = 60_000;
/** After this long waiting for messages being sent, the tile says what it waits for. */
const SENDS_NOTICE_MS = 1_000;

/** A message being edited, with the draft key of its view. */
export type CarriedEdit = { key: string; edit: IEditDraft };
/** The message at the top of a room's timeline scrolled away from the newest, and how far down it was. */
export type CarriedPosition = {
  account: string;
  roomId: string;
  eventId: string;
  top: number;
  /** How far down in it its words began, below its sender's name or not. Older carries do not say. */
  words?: number;
};
/** Part of what a mounted view adds to the carry. */
export type CarryPart =
  | { draft: { key: string; text: Descendant[] } }
  | { edit: CarriedEdit }
  | { position: CarriedPosition };

export type Carry = {
  at: number;
  drafts: { key: string; text: Descendant[]; reply?: IReplyDraft }[];
  edits?: CarriedEdit[];
  positions?: CarriedPosition[];
  /** Where in IndexedDB the files of this carry went: its time, and a tab's own part. */
  files?: string;
  /** Whose they are and their names, known before the storage answers. Older carries do not say. */
  filesOf?: { key: string; name: string }[];
  /** Whether a phone showed its list over the open room. */
  navOpen?: boolean;
};

/** Views on screen, whose state is in their components rather than in an atom. */
type TakeParts = () => CarryPart | (CarryPart | undefined)[] | undefined;
const liveParts = new Set<TakeParts>();
export const onUpdateReload = (take: TakeParts): (() => void) => {
  liveParts.add(take);
  return () => {
    liveParts.delete(take);
  };
};

type Store = ReturnType<typeof getDefaultStore>;

/** Every draft with text or a reply, the composers' live text first, as a composer that unmounts parks it. */
export function collectCarry(store: Store, now = Date.now()): Carry {
  const drafts = new Map<string, Carry['drafts'][number]>();
  const edits: CarriedEdit[] = [];
  const positions: CarriedPosition[] = [];
  const entry = (key: string) => {
    let found = drafts.get(key);
    if (!found) {
      found = { key, text: [] };
      drafts.set(key, found);
    }
    return found;
  };
  liveParts.forEach((take) => {
    let parts: ReturnType<TakeParts>;
    try {
      parts = take();
    } catch {
      return;
    }
    (Array.isArray(parts) ? parts : [parts]).forEach((part) => {
      if (!part) return;
      if ('draft' in part) {
        if (part.draft.text.length) entry(part.draft.key).text.push(...part.draft.text);
      } else if ('edit' in part) edits.push(part.edit);
      else positions.push(part.position);
    });
  });
  Array.from(roomIdToMsgDraftAtomFamily.getParams()).forEach((key) => {
    const text = store.get(roomIdToMsgDraftAtomFamily(key));
    if (text.length) entry(key).text.push(...text);
  });
  Array.from(roomIdToReplyDraftAtomFamily.getParams()).forEach((key) => {
    const reply = store.get(roomIdToReplyDraftAtomFamily(key));
    if (reply) entry(key).reply = reply;
  });
  return {
    at: now,
    drafts: Array.from(drafts.values()),
    edits,
    positions,
    navOpen: store.get(mobileNavOpenAtom) || undefined,
  };
}

let carriedPositions: CarriedPosition[] = [];
let restoredAt = 0;
let carriedNavOpen = false;
const fresh = () => Date.now() - restoredAt < VIEWS_LIFETIME_MS;

/** Puts a carry's drafts and edits back, for views that mount after it, and keeps its positions for theirs. */
export function restoreCarry(store: Store, carry: Carry, now = Date.now()): number {
  if (!carry || !Array.isArray(carry.drafts) || !(now - carry.at < CARRY_LIFETIME_MS)) return 0;
  let restored = 0;
  carry.drafts.forEach(({ key, text, reply }) => {
    if (typeof key !== 'string') return;
    if (Array.isArray(text) && text.length) {
      store.set(roomIdToMsgDraftAtomFamily(key), text);
      restored += 1;
    }
    if (reply && typeof reply.eventId === 'string') {
      store.set(roomIdToReplyDraftAtomFamily(key), reply);
    }
  });
  restoredAt = now;
  (Array.isArray(carry.edits) ? carry.edits : []).forEach(({ key, edit }) => {
    if (typeof key !== 'string' || !Array.isArray(edit?.text)) return;
    // The page may have written it down as well when it went.
    store.set(roomIdToEditDraftsAtomFamily(key), (kept) => [
      ...kept.filter(({ eventId, txnId }) => eventId !== edit.eventId || txnId !== edit.txnId),
      edit,
    ]);
  });
  carriedPositions = Array.isArray(carry.positions) ? carry.positions : [];
  carriedNavOpen = carry.navOpen === true;
  return restored;
}

/** Whether a phone's list was open over the room before the reload, once. */
export function takeCarriedNavOpen(): boolean {
  const open = carriedNavOpen && fresh();
  carriedNavOpen = false;
  return open;
}

/** The message a room's timeline was scrolled to before the reload, if any. */
export const carriedPositionIn = (account: string, roomId: string): string | undefined =>
  fresh()
    ? carriedPositions.find(
        (position) => position.account === account && position.roomId === roomId
      )?.eventId
    : undefined;

/** How far from the top that message was, once, for the timeline that places it. */
export function takeCarriedPosition(
  account: string,
  roomId: string,
  eventId: string
): CarriedPosition | undefined {
  const index = carriedPositions.findIndex(
    (position) =>
      position.account === account && position.roomId === roomId && position.eventId === eventId
  );
  if (index < 0) return undefined;
  const [position] = carriedPositions.splice(index, 1);
  return fresh() && typeof position.top === 'number' ? position : undefined;
}

/**
 * `handed`: given to a draft whose composer had not taken it in yet (a share).
 * `lost`: it did not come back whole, and only its name is right.
 */
type CarriedFile = {
  key: string;
  file: File;
  spoiler: boolean;
  handed?: boolean;
  lost?: boolean;
};
/** What tells a whole file from an empty, a cut or another one, without reading all of it. */
type Proof = { size: number; sum: number };
/** As stored: of a file whose bytes the app has, its copy's ID and what the page knows of it. */
type StoredFile = Omit<CarriedFile, 'file'> & {
  file?: File;
  /** An older version gave none. */
  proof?: Proof;
  shared?: SharedCopy;
};

/** How many bytes at the start, in the middle and at the end of a file its sum is made of. */
const SUMMED_BYTES = 64 * 1024;
const proofOf = async (file: File): Promise<Proof> => {
  const { size } = file;
  const places = [0, Math.floor(size / 2), Math.max(0, size - SUMMED_BYTES)];
  const parts = await Promise.all(
    places.map((at) => file.slice(at, at + SUMMED_BYTES).arrayBuffer())
  );
  const sum = parts.reduce(
    (before, part) =>
      new Uint8Array(part).reduce((so, byte) => (so * 31 + byte) % 4_294_967_291, before),
    1
  );
  return { size, sum };
};

const toStore = async ({ file, ...rest }: CarriedFile): Promise<StoredFile> => {
  if (!isHostFile(file)) return { ...rest, file, proof: await proofOf(file) };
  if (!file.whole) throw new Error('a part of a shared file is not kept');
  const { share, name, type, size } = file;
  return { ...rest, shared: { id: share, name, type, size } };
};

/** How many bytes of a file are copied at a time. */
const COPIED_BYTES = 8 * 1024 * 1024;
/**
 * A stored file that outlives its place in the storage. As it is read it can be
 * no more than the way to that place: once it is deleted there, WebKit has the
 * file empty and Firefox cannot always read it. Its bytes are copied before.
 */
const takenOut = async (file: File): Promise<File> => {
  const parts: Blob[] = [];
  for (let at = 0; at < file.size; at += COPIED_BYTES) {
    // eslint-disable-next-line no-await-in-loop
    parts.push(new Blob([await file.slice(at, at + COPIED_BYTES).arrayBuffer()]));
  }
  return new File(parts, file.name, { type: file.type, lastModified: file.lastModified });
};
/** How long a reload waits for a storage or a file that does not answer. */
const FILES_ANSWER_MS = 5_000;
/** How long a start waits for it, busy as it is: what is not there then is lost. */
const FILES_BACK_MS = 15_000;
const inTime = <T>(answer: Promise<T>, within = FILES_ANSWER_MS): Promise<T> => {
  let limit: ReturnType<typeof setTimeout>;
  return Promise.race([
    answer,
    new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(new Error('no answer')), within);
    }),
  ]).finally(() => clearTimeout(limit));
};

/** Whether the app still has a shared file to its end. If it does not answer, sending will tell. */
const hasCopy = async ({ url, size }: HostFile): Promise<boolean> => {
  if (size === 0) return true;
  try {
    const { status } = await inTime(fetch(url, { headers: { Range: `bytes=${size - 1}-` } }));
    return status !== 404 && status !== 416;
  } catch {
    return true;
  }
};
const fromStore = async ({
  shared,
  file: stored,
  proof,
  ...rest
}: StoredFile): Promise<CarriedFile | undefined> => {
  const lost = (name: string) => ({ ...rest, file: new File([], name), lost: true });
  if (shared) {
    const file = sharedCopyFile(shared);
    return file && ((await hasCopy(file)) ? { ...rest, file } : lost(shared.name));
  }
  if (!stored) return undefined;
  try {
    const file = await takenOut(stored);
    const now = await proofOf(file);
    if (!proof || (now.size === proof.size && now.sum === proof.sum)) return { ...rest, file };
  } catch {
    // It cannot be read.
  }
  return lost(stored.name);
};

const openFiles = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(FILES_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(FILES_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const filesTransaction = async <T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  open = openFiles
): Promise<T> => {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      // A write is on the disk before the app may end.
      const transaction = db.transaction(FILES_STORE, mode, { durability: 'strict' });
      const request = run(transaction.objectStore(FILES_STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
};

/** Files attached to messages not yet sent, or waiting for their composer, by draft. */
function collectFiles(store: Store): CarriedFile[] {
  const files: CarriedFile[] = [];
  Array.from(roomIdToUploadItemsAtomFamily.getParams()).forEach((key) => {
    store.get(roomIdToUploadItemsAtomFamily(key)).forEach((item) => {
      const file = item.originalFile ?? item.file;
      if (file instanceof File) files.push({ key, file, spoiler: item.metadata.markedAsSpoiler });
    });
  });
  Array.from(roomIdToHandedFilesAtomFamily.getParams()).forEach((key) => {
    store.get(roomIdToHandedFilesAtomFamily(key)).forEach((file) => {
      files.push({ key, file, spoiler: false, handed: true });
    });
  });
  return files;
}

/** Nothing is kept of a sign-in that ended. */
const notEnded = ({ key }: Pick<CarriedFile, 'key'>) => !signInEndedOnDevice(signInOfDraft(key));

let carriedFiles: Promise<CarriedFile[]> = Promise.resolve([]);
/** The drafts they are for, until their composers have them. */
const carriedFor = new Set<string>();

/**
 * Whether files attached to this draft before the reload are still to come to
 * its composer (`takeCarriedFiles`): until then they count as files it reads.
 */
export const filesComeBack = (key: string): boolean => carriedFor.has(key);

/**
 * The files attached to a draft before the reload, once, for its composer to
 * attach again; left for the next composer of the draft if this one is gone.
 * Those `lost` are not to be attached, only named. It answers once all are
 * copied out of the storage.
 */
export async function takeCarriedFiles(
  key: string,
  gone: () => boolean
): Promise<Pick<CarriedFile, 'file' | 'spoiler' | 'lost'>[]> {
  const all = await carriedFiles;
  const mine = all.filter((file) => file.key === key);
  if (gone()) return [];
  carriedFor.delete(key);
  if (!mine.length) return [];
  carriedFiles = Promise.resolve(all.filter((file) => file.key !== key));
  return mine.map(({ file, spoiler, lost }) => ({ file, spoiler, lost }));
}

/**
 * Files parked by a reload that never read them back (its tab was closed
 * meanwhile) are not kept: every start drops those older than a carry
 * lives. Other tabs reloading at the same moment keep theirs.
 */
const dropStaleFiles = async () => {
  const known = await indexedDB.databases?.();
  if (!known?.some((database) => database.name === FILES_DB)) return;
  await filesTransaction('readwrite', (store) => {
    const request = store.getAllKeys();
    request.onsuccess = () => {
      request.result.forEach((key) => {
        if (!(Date.now() - parseInt(String(key), 10) < CARRY_LIFETIME_MS)) store.delete(key);
      });
    };
    return request;
  });
};

/** Files that waited for their composer wait for it again. What is left was attached. */
const giveHandedBack = (store: Store, files: CarriedFile[]): CarriedFile[] => {
  const waits = ({ handed, lost }: CarriedFile) => handed && !lost;
  files.filter(waits).forEach(({ key, file }) => {
    store.set(roomIdToHandedFilesAtomFamily(key), (before) => [...before, file]);
  });
  return files.filter((file) => !waits(file));
};

const dropFiles = (key: string) => {
  filesTransaction('readwrite', (store) => store.delete(key)).catch(() => undefined);
};

/** Takes what the page before stored under `key` out of the storage: the files `of` these drafts. */
const readFiles = async (key: string, of: Carry['filesOf'] = []): Promise<CarriedFile[]> => {
  let kept: CarriedFile[] = [];
  try {
    const stored = await inTime(
      filesTransaction<StoredFile[] | undefined>('readonly', (store) => store.get(key)),
      FILES_BACK_MS
    );
    if (!Array.isArray(stored)) throw new Error('they are gone');
    // eslint-disable-next-line no-restricted-syntax
    for (const each of stored) {
      // One after the other: they can be large.
      // eslint-disable-next-line no-await-in-loop
      const file = notEnded(each) ? await fromStore(each) : undefined;
      if (file) kept.push(file);
    }
  } catch {
    kept = of.map((each) => ({
      key: each.key,
      file: new File([], each.name),
      spoiler: false,
      lost: true,
    }));
  }
  // Read or not, they do not stay behind. Not before: see `takenOut`.
  dropFiles(key);
  return giveHandedBack(getDefaultStore(), kept.filter(notEnded));
};

/** Called once before the app mounts. */
export function restoreCarriedOver() {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(CARRY_KEY);
    window.sessionStorage.removeItem(CARRY_KEY);
  } catch {
    raw = null;
  }
  let carry: Carry | undefined;
  try {
    carry = raw ? JSON.parse(raw) : undefined;
    if (carry) restoreCarry(getDefaultStore(), carry);
  } catch {
    // A carry that cannot be read is dropped, as a reload without one is.
    carry = undefined;
  }
  const filesKey = carry?.files;
  if (typeof filesKey === 'string' && fresh()) {
    const of = Array.isArray(carry?.filesOf) ? carry.filesOf : [];
    of.forEach(({ key }) => carriedFor.add(key));
    carriedFiles = readingFiles(readFiles(filesKey, of));
  }
  if (typeof indexedDB !== 'undefined') {
    // Once those of this page are copied: they can be older than their carry.
    carriedFiles.then(dropStaleFiles).catch(() => undefined);
    // Later also those no start came for: until then another tab may.
    window.setTimeout(() => dropStaleFiles().catch(() => undefined), CARRY_LIFETIME_MS + 1_000);
  }
}

// The indicator shows the reload under way, from the click until the page
// goes, and says so when it waits for messages being sent.
export type ReloadStage = false | 'reloading' | 'waiting';
const reloadingListeners = new Set<() => void>();
let reloading: ReloadStage = false;
const setStage = (stage: ReloadStage) => {
  reloading = stage;
  reloadingListeners.forEach((listener) => listener());
};
export const reloadStage = () => reloading;
export const subscribeReloading = (listener: () => void) => {
  reloadingListeners.add(listener);
  return () => {
    reloadingListeners.delete(listener);
  };
};

/**
 * Messages being sent go first, in every tab: the first tab on the new
 * version takes over the backend the others share. Most are in the send
 * queue's own storage in a moment and are sent after the reload; a file too
 * large for it uploads straight away, and the reload waits for it to finish,
 * however long.
 */
const waitForSends = async () => {
  const notice = setTimeout(() => {
    if (reloading === 'reloading') setStage('waiting');
  }, SENDS_NOTICE_MS);
  try {
    while (anySendsInHand()) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }
    await noSendsInAnyTab();
  } finally {
    clearTimeout(notice);
  }
};

/** How long the reload after a restart of the desktop app waits for messages it broke off. */
const BROKEN_SENDS_MS = 1_500;
/** How long a restart waits for what is under way: the way to the backend may be dead. */
const RESTART_WAIT_MS = 5_000;

/** Files a message box still reads are on its board after this, where they are kept. */
const waitForReads = async () => {
  while (anyFilesBeingRead()) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
};

/** Waits for what is under way, but not for what nothing brings to an end any more. */
const atMost = (limit: number, work: Promise<unknown>): Promise<unknown> =>
  Promise.race([
    work.catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, limit);
    }),
  ]);

/**
 * Writes the files not yet sent where the next page finds them, and answers
 * under which key, and which of them are copies the app has. Fails if they
 * cannot be kept.
 */
const keepFiles = async (
  store: Store
): Promise<{ key?: string; of?: Carry['filesOf']; shares: string[] }> => {
  // Of the update before, those whose room was not opened since. They may
  // still be on their way back.
  const left = await inTime(carriedFiles);
  const all = [...left, ...collectFiles(store)].filter(notEnded);
  const files = await inTime(Promise.all(all.map(toStore)));
  if (!files.length) return { shares: [] };
  const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await filesTransaction(
    'readwrite',
    (db) => db.put(files, key),
    () => inTime(openFiles())
  );
  const of = all.map(({ key: draft, file }) => ({ key: draft, name: file.name }));
  return { key, of, shares: files.flatMap(({ shared }) => (shared ? [shared.id] : [])) };
};

/**
 * Reloads this tab into the deployed build, keeping what the user had open,
 * typed and attached. After a `restart` of the desktop app, which its user
 * agreed to, a file it broke off is not waited for.
 */
export async function carryOverAndReload(restart = false) {
  if (reloading) return;
  setStage('reloading');
  await (restart ? atMost(BROKEN_SENDS_MS, waitForSends()) : waitForSends());
  const store = getDefaultStore();
  let files: Awaited<ReturnType<typeof keepFiles>> = { shares: [] };
  try {
    files = await keepFiles(store);
  } catch {
    // Without IndexedDB the files cannot be kept; the composer says so
    // nowhere after a reload, so the user is asked first.
    // eslint-disable-next-line no-alert
    if (!window.confirm('The attached files cannot be kept across the update. Reload anyway?')) {
      setStage(false);
      return;
    }
  }
  // Last, with what was written during the waits.
  const carry: Carry = { ...collectCarry(store), files: files.key, filesOf: files.of };
  try {
    window.sessionStorage.setItem(CARRY_KEY, JSON.stringify(carry));
  } catch {
    // Without session storage the reload still happens; the drafts stay behind.
  }
  window.location.reload();
}

/**
 * Resolves once this tab is in no call. One that is tried again or reconnected is the same
 * call: its new frame takes the place of the old one at once.
 */
export const callOver = (store: Store = getDefaultStore()): Promise<void> =>
  new Promise((resolve) => {
    let stop: (() => void) | undefined;
    const look = () => {
      if (store.get(callEmbedAtom)) return;
      queueMicrotask(() => {
        if (store.get(callEmbedAtom)) return;
        stop?.();
        resolve();
      });
    };
    stop = store.sub(callEmbedAtom, look);
    look();
  });

/**
 * Takes the update another tab asked for. The user did not ask here: a call this tab is in
 * goes on, and the tab reloads when it is over, as the backend waits for it too.
 */
export async function followUpdate() {
  await callOver();
  await carryOverAndReload();
}

/** A page that is still here so long after it was to go stays: nothing started it again. */
const STILL_HERE_MS = 15_000;

let agreedToLose = false;
/** Whether the user was asked and lets the page go with what it still has in hand. */
export const goesAsAgreed = () => agreedToLose;

/** What a restart may lose: files not yet sent, messages on their way to the backend, or both. */
export type RestartLoses = 'files' | 'messages' | 'both';

/**
 * Starts the window again when its way to the backend stopped answering
 * (`bridgeHealth`), keeping what the user had open, typed and attached as an
 * update's reload does: the whole app (`wholeApp`; the app keeps the carry
 * for its next start, and the copies of the files shared to it), or only the
 * page. Messages being sent and files being read get some seconds, not an
 * answer the dead way may never bring; nothing is sent again. `goOn` asks
 * whether to restart all the same when something may be lost.
 */
export async function carryOverAndRestart(
  wholeApp: boolean,
  goOn: (loses: RestartLoses) => Promise<boolean>
) {
  if (reloading) return;
  let files: Awaited<ReturnType<typeof keepFiles>> = { shares: [] };
  /** The page goes on as it was, and can be started again another time. */
  const stay = () => {
    if (files.key) dropFiles(files.key);
    try {
      window.sessionStorage.removeItem(CARRY_KEY);
    } catch {
      // Nothing was written there either.
    }
    agreedToLose = false;
    setStage(false);
  };
  setStage('reloading');
  try {
    await atMost(RESTART_WAIT_MS, Promise.all([waitForSends(), waitForReads()]));
    const store = getDefaultStore();
    const messages = anySendsInHand();
    let losesFiles = anyFilesBeingRead();
    try {
      files = await keepFiles(store);
    } catch {
      losesFiles = true;
    }
    const loses =
      losesFiles && messages ? 'both' : (losesFiles && 'files') || (messages && 'messages');
    if (loses && !(await goOn(loses))) {
      stay();
      return;
    }
    agreedToLose = !!loses;
    const carry = JSON.stringify({
      ...collectCarry(store),
      files: files.key,
      filesOf: files.of,
    });
    try {
      window.sessionStorage.setItem(CARRY_KEY, carry);
    } catch {
      // The app's own copy below still keeps it.
    }
    window.setTimeout(stay, STILL_HERE_MS);
    if (wholeApp) {
      invoke('plugin:dirac-host-tauri|restart', { carry, shares: files.shares }).catch(() =>
        window.location.reload()
      );
    } else window.location.reload();
  } catch {
    stay();
  }
}
