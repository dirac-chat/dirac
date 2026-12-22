import type { Replica, StreamStore } from '../../backend/replica';
import { sweepPackMedia } from './pack-media-store';
import { PackMediaReads } from './packMediaReads';

const USER_PACK = 'im.ponies.user_emotes';
const ROOM_PACK = 'im.ponies.room_emotes';

// How long the sweep may wait for an idle moment, and how long it waits where
// the browser cannot say when one comes.
const IDLE_TIMEOUT_MS = 5000;
const FALLBACK_DELAY_MS = 2000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Adds every picture a pack's content refers to: its images, their thumbnails, its avatar. */
export const addPackContentMedia = (content: unknown, into: Set<string>): void => {
  if (!isObject(content)) return;
  const { pack, images } = content;
  if (isObject(pack) && typeof pack.avatar_url === 'string') into.add(pack.avatar_url);
  if (!isObject(images)) return;
  Object.values(images).forEach((image) => {
    if (!isObject(image)) return;
    if (typeof image.url === 'string') into.add(image.url);
    const { info } = image;
    if (isObject(info) && typeof info.thumbnail_url === 'string') into.add(info.thumbnail_url);
  });
};

const ready = (store: StreamStore): Promise<void> =>
  new Promise((resolve, reject) => {
    const settled = () => {
      if (store.status === 'ready') resolve();
      else if (store.status === 'ended') reject(store.error);
      else return false;
      return true;
    };
    if (settled()) return;
    const stop = store.subscribe(() => {
      if (settled()) stop();
    });
  });

/** Reads what streams hold once, and lets them close again. */
const readOnce = async <T>(replica: Replica, stores: StreamStore[], read: () => T): Promise<T> => {
  stores.forEach((store) => replica.retain(store));
  try {
    await Promise.all(stores.map(ready));
    return read();
  } finally {
    stores.forEach((store) => replica.release(store));
  }
};

/** The rooms an account is in, as the homeserver lists them. */
const joinedRooms = async (replica: Replica, account: string): Promise<string[]> => {
  const answer = await replica.client.request(
    'raw.request',
    { method: 'GET', path: '/_matrix/client/v3/joined_rooms' },
    account
  );
  const rooms = isObject(answer) ? answer.joined_rooms : undefined;
  if (!Array.isArray(rooms)) throw new Error(`no list of the rooms of ${account}`);
  return rooms.filter((room): room is string => typeof room === 'string');
};

/**
 * The user's own pack as the homeserver has it now: what this device stored
 * may be older than another device's edit. `undefined` when it has none.
 */
const userPackNow = async (replica: Replica, account: string): Promise<unknown> => {
  try {
    return await replica.client.request(
      'raw.request',
      {
        method: 'GET',
        path: `/_matrix/client/v3/user/${encodeURIComponent(account)}/account_data/${USER_PACK}`,
      },
      account
    );
  } catch (error) {
    if ((error as { errcode?: string }).errcode === 'M_NOT_FOUND') return undefined;
    throw error;
  }
};

const accountMedia = async (replica: Replica, account: string): Promise<Set<string>> => {
  const into = new Set<string>();
  addPackContentMedia(await userPackNow(replica, account), into);
  // The homeserver's list, not the room list: that one may not have every
  // room yet, and a room missing from it would count as one without packs.
  const joined = await joinedRooms(replica, account);
  if (joined.length === 0) return into;
  // A few requests for all of them, which fail if any room's packs could
  // not be read.
  const states = await replica.client.request(
    'room.getStates',
    { roomIds: joined, type: ROOM_PACK },
    account
  );
  states.forEach(({ events }) =>
    events.forEach((event) => {
      if (isObject(event)) addPackContentMedia(event.content, into);
    })
  );
  return into;
};

type Summary = { account: string; phase: string };

const readAccounts = (replica: Replica): Promise<readonly Summary[]> => {
  const accounts = replica.store('accounts', {}, undefined, undefined);
  return readOnce(replica, [accounts], () => accounts.all());
};

const signature = (summaries: readonly Summary[]): string =>
  JSON.stringify(
    summaries.map(({ account, phase }) => [account, phase]).sort((a, b) => (a[0] < b[0] ? -1 : 1))
  );

/**
 * Every picture a pack of any account on this device refers to: the user's
 * own pack and the packs of every joined room, whichever room or account the
 * board is open in, since the store of pack pictures is shared by them all.
 * Throws when an account's packs cannot all be read, or the accounts changed
 * meanwhile, so that nothing is swept on a partial picture. An account is
 * asked only where `reads` does not have it yet.
 */
export const referencedPackMedia = async (
  replica: Replica,
  reads = new PackMediaReads()
): Promise<Set<string>> => {
  const referenced = new Set<string>();
  // The accounts scanned are the ones compared afterwards.
  const summaries = await readAccounts(replica);
  const before = signature(summaries);
  const waiting = summaries.find(({ phase }) => phase !== 'ready');
  if (waiting) throw new Error(`the account ${waiting.account} is not ready`);
  const add = (media: Iterable<string>) => [...media].forEach((url) => referenced.add(url));
  let failure: unknown;
  await summaries.reduce(async (previous, { account }) => {
    await previous;
    const known = reads.of(account);
    if (known) {
      add(known);
      return;
    }
    if (!reads.mayAsk(account)) {
      failure ??= new Error(`the packs of ${account} could not be read a while ago`);
      return;
    }
    try {
      const media = await accountMedia(replica, account);
      reads.read(account, media);
      add(media);
    } catch (error) {
      reads.failed(account);
      failure = error;
    }
  }, Promise.resolve());
  if (failure) throw failure;
  if (signature(await readAccounts(replica)) !== before) {
    throw new Error('the accounts changed meanwhile');
  }
  return referenced;
};

// How long after a sweep the next one runs. A sweep asks the homeserver for the
// packs of every room of every account, and a picture nothing refers to stays
// for a week anyway: sweeping more often would find little.
const SWEEP_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const SWEPT_KEY = 'dirac.packMediaSweptAt';
let running = false;
const packMediaReads = new PackMediaReads(() => localStorage);

/** What was read for a sweep goes with the pictures of a removed account. */
export const forgetPackMediaReads = (): void => packMediaReads.clear();

// For this session, where nothing can be stored.
let sweptAt: number | undefined;

const lastSwept = (): number | undefined => {
  try {
    const stored = localStorage.getItem(SWEPT_KEY);
    return stored === null ? sweptAt : Number(stored);
  } catch {
    return sweptAt;
  }
};

const noteSwept = (): void => {
  packMediaReads.clear();
  sweptAt = Date.now();
  try {
    localStorage.setItem(SWEPT_KEY, String(sweptAt));
  } catch {
    /* This session remembers it. */
  }
};

const due = (): boolean => {
  const since = Date.now() - (lastSwept() ?? NaN);
  // Not a time to come either: it is from a clock that was wrong.
  return !(since >= 0 && since < SWEEP_EVERY_MS);
};

/**
 * Clears pictures of packs no account refers to any more from the store, in
 * an idle moment, at most once a week on this device. It does not depend on
 * what scheduled it: a board closed at once, as when an emoji is picked
 * quickly, still has it run. Should it fail, the next call goes on with it:
 * what was read of the other accounts is not asked for again, and what failed
 * only after a while.
 * Pictures shown in the last week stay, whatever refers to them: a draft, a
 * message not sent yet, a pack being edited.
 */
export const schedulePackMediaSweep = (replica: Replica): void => {
  if (running || !due()) return;
  running = true;
  const run = () => {
    referencedPackMedia(replica, packMediaReads)
      .then((referenced) => sweepPackMedia(referenced))
      .then(noteSwept)
      .catch((error) => {
        console.warn('[pack-media-sweep] Skipped:', error);
      })
      .finally(() => {
        running = false;
      });
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
  } else {
    setTimeout(run, FALLBACK_DELAY_MS);
  }
};
