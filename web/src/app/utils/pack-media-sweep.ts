import type { Replica, StreamStore } from '../../backend/replica';
import { sweepPackMedia } from './pack-media-store';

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

const addAccountMedia = async (replica: Replica, account: string, into: Set<string>) => {
  const userPack = replica.store('accountData', { type: USER_PACK }, account);
  const rooms = replica.store('rooms', {}, account);
  const session = replica.store('session', {}, account);
  const joined = await readOnce(replica, [userPack, rooms, session], () => {
    // Rooms not listed yet would count as rooms without packs.
    if (session.get()?.roomListLoaded !== true) {
      throw new Error(`the rooms of ${account} are not all listed yet`);
    }
    addPackContentMedia(userPack.get(), into);
    return rooms
      .all()
      .filter((room) => room.membership === 'joined')
      .map((room) => room.roomId);
  });
  // One room at a time: the sweep waits for an idle moment and is in no
  // hurry, and the homeserver is asked for each room's packs.
  await joined.reduce(async (previous, roomId) => {
    await previous;
    const events = await replica.client.request(
      'room.getState',
      { roomId, type: ROOM_PACK, complete: true },
      account
    );
    events.forEach((event) => {
      if (isObject(event)) addPackContentMedia(event.content, into);
    });
  }, Promise.resolve());
};

/**
 * Every picture a pack of any account on this device refers to: the user's
 * own pack and the packs of every joined room, whichever room or account the
 * board is open in, since the store of pack pictures is shared by them all.
 * Throws when an account's packs cannot all be read, so that nothing is
 * swept on a partial picture.
 */
export const referencedPackMedia = async (replica: Replica): Promise<Set<string>> => {
  const referenced = new Set<string>();
  const accounts = replica.store('accounts', {}, undefined);
  const summaries = await readOnce(replica, [accounts], () => accounts.all());
  await summaries.reduce(async (previous, summary) => {
    await previous;
    if (summary.phase !== 'ready') throw new Error(`the account ${summary.account} is not ready`);
    await addAccountMedia(replica, summary.account, referenced);
  }, Promise.resolve());
  return referenced;
};

let scheduled = false;

/**
 * Clears pictures of packs no account refers to any more from the store, in
 * an idle moment, once a session. It does not depend on what scheduled it:
 * a board closed at once, as when an emoji is picked quickly, still has it
 * run. Should it fail, the next call schedules it again.
 */
export const schedulePackMediaSweep = (replica: Replica): void => {
  if (scheduled) return;
  scheduled = true;
  const run = () => {
    referencedPackMedia(replica)
      .then((referenced) => sweepPackMedia(referenced))
      .catch((error) => {
        scheduled = false;
        console.warn('[pack-media-sweep] Skipped:', error);
      });
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
  } else {
    setTimeout(run, FALLBACK_DELAY_MS);
  }
};
