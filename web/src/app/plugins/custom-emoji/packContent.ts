import { MATRIX_IMAGE_ANIMATED_PROPERTY_NAME } from '../../../types/matrix/common';
import { EmoteRoomsContent, PackImage, PackStateKeyToObject, RoomIdToStateKey } from './types';

// Packs and the favorites come from rooms and account data, where any client
// may have written anything: what is of another kind than expected is left out.

/** `value` if it is an object with named fields, not a list, text or null. */
export const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The field `key` that `object` has itself; names such as `constructor` are plain names here. */
export const ownField = (object: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;

/** Sets the field `key`, also one named `__proto__`. */
export const setOwnField = (object: object, key: string, value: unknown): void => {
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

const INFO_FIELDS: Record<string, 'number' | 'string' | 'boolean' | 'object'> = {
  w: 'number',
  h: 'number',
  size: 'number',
  mimetype: 'string',
  is_animated: 'boolean',
  [MATRIX_IMAGE_ANIMATED_PROPERTY_NAME]: 'boolean',
  thumbnail_url: 'string',
  thumbnail_file: 'object',
  thumbnail_info: 'object',
};

const knownInfo = (value: unknown, thumbnail: boolean): Record<string, unknown> | undefined => {
  const info = objectOf(value);
  if (!info) return undefined;
  const read = { ...info };
  let changed = false;
  Object.entries(INFO_FIELDS).forEach(([field, kind]) => {
    const found = ownField(info, field);
    if (found === undefined) return;
    if (kind === 'object' ? !objectOf(found) : typeof found !== kind) {
      delete read[field];
      changed = true;
    }
  });
  if (thumbnail && read.thumbnail_info !== undefined) {
    const inner = knownInfo(read.thumbnail_info, false);
    if (inner !== read.thumbnail_info) {
      read.thumbnail_info = inner;
      changed = true;
    }
  }
  return changed ? read : info;
};

/**
 * What an image's `info` says about it, without the fields of another kind
 * than expected; fields not known here are kept. The same object when there
 * is nothing to leave out.
 */
export const packImageInfo = (value: unknown): PackImage['info'] =>
  knownInfo(value, true) as PackImage['info'];

/** The favorites: the packs enabled everywhere, by room and state key. */
export const favoriteRooms = (content: EmoteRoomsContent | undefined): RoomIdToStateKey =>
  (objectOf(objectOf(content)?.rooms) ?? {}) as RoomIdToStateKey;

/** The packs of a room among the favorites, by state key. */
export const favoritesOf = (
  content: EmoteRoomsContent | undefined,
  roomId: string
): PackStateKeyToObject =>
  (objectOf(ownField(favoriteRooms(content), roomId)) ?? {}) as PackStateKeyToObject;

/** Whether the pack under `stateKey` in a room is a favorite. */
export const isFavorite = (
  content: EmoteRoomsContent | undefined,
  roomId: string,
  stateKey: string
): boolean => !!ownField(favoritesOf(content, roomId), stateKey);
