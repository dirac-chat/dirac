import { StateEvent } from '../../../types/matrix/room';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { isPackDeleted, packContentEqual } from '../../utils/media/mergePackChanges';
import type { PackAddress } from './PackAddress';
import type { EmoteRoomsContent, PackContent } from './types';

/**
 * What managing packs asks of the account: reading the homeserver's current
 * copy of a pack before changing it, and writing the change.
 */
export type PackClient = {
  getSafeUserId(): string;
  /** The content of a state event as the homeserver has it now. */
  getStateEvent(roomId: string, type: string, stateKey: string): Promise<PackContent>;
  sendStateEvent(roomId: string, type: string, content: object, stateKey: string): Promise<unknown>;
  setAccountData(type: string, content: object): Promise<unknown>;
  http: {
    /** A request to the client-server API; `path` starts below `/_matrix/client/v3`. */
    authedRequest<T>(method: string, path: string): Promise<T>;
  };
};

export class PackChangedError extends Error {
  constructor() {
    super(
      'This pack changed since you selected it. Cancel and reopen or reselect it to review the latest contents.'
    );
  }
}

const assertReviewed = (reviewed: PackContent, current: PackContent) => {
  if (!packContentEqual(reviewed, current)) throw new PackChangedError();
};

// getAccountDataFromServer uses the sync cache after initial sync, so explicitly
// read the server before destructive operations and account-data merges.
export async function readCurrentAccountData<T>(
  mx: Pick<PackClient, 'http' | 'getSafeUserId'>,
  eventType: AccountDataEvent
): Promise<T | undefined> {
  const path = `/user/${encodeURIComponent(mx.getSafeUserId())}/account_data/${encodeURIComponent(
    eventType
  )}`;
  try {
    return await mx.http.authedRequest<T>('GET', path);
  } catch (error) {
    if ((error as { errcode?: string }).errcode === 'M_NOT_FOUND') return undefined;
    throw error;
  }
}

export async function deleteRoomPack(
  mx: Pick<PackClient, 'getStateEvent' | 'sendStateEvent'>,
  address: PackAddress,
  reviewed: PackContent,
  canEdit: () => boolean
): Promise<void> {
  const checkPermission = () => {
    if (!canEdit()) throw new Error('You no longer have permission to delete this pack.');
  };
  checkPermission();
  let current: PackContent;
  try {
    current = await mx.getStateEvent(address.roomId, StateEvent.PoniesRoomEmotes, address.stateKey);
  } catch (error) {
    if ((error as { errcode?: string }).errcode === 'M_NOT_FOUND') return;
    throw error;
  }
  if (isPackDeleted(current)) return;
  assertReviewed(reviewed, current);
  checkPermission();
  await mx.sendStateEvent(address.roomId, StateEvent.PoniesRoomEmotes, {}, address.stateKey);
}

export async function resetPersonalPack(
  mx: Pick<PackClient, 'http' | 'getSafeUserId' | 'setAccountData'>,
  reviewed: PackContent
): Promise<void> {
  const current =
    (await readCurrentAccountData<PackContent>(mx, AccountDataEvent.PoniesUserEmotes)) ?? {};
  if (isPackDeleted(current)) return;
  assertReviewed(reviewed, current);
  await mx.setAccountData(AccountDataEvent.PoniesUserEmotes, {});
}

// Merge only the user's selection changes into the latest account data.
export async function updateFavoritePacks(
  mx: Pick<PackClient, 'http' | 'getSafeUserId' | 'setAccountData'>,
  added: PackAddress[],
  removed: PackAddress[]
): Promise<void> {
  const current = await readCurrentAccountData<EmoteRoomsContent>(
    mx,
    AccountDataEvent.PoniesEmoteRooms
  );
  const content = structuredClone((current ?? {}) as EmoteRoomsContent);
  const rooms = content.rooms ?? {};
  added.forEach(({ roomId, stateKey }) => {
    const keys = { ...rooms[roomId], [stateKey]: {} };
    Object.defineProperty(rooms, roomId, {
      value: keys,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  });
  removed.forEach(({ roomId, stateKey }) => {
    if (Object.prototype.hasOwnProperty.call(rooms, roomId)) delete rooms[roomId][stateKey];
  });
  await mx.setAccountData(AccountDataEvent.PoniesEmoteRooms, { ...content, rooms });
}
