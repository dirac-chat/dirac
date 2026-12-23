import type { JsonValue } from '../../../../backend/protocol.gen';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import { isPackDeleted } from '../../../utils/media/mergePackChanges';
import { compareNames } from '../../../utils/unicode';

export type RoomPack = { stateKey: string; name: string; content: PackContent };

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The packs among a room's events; one that is deleted or of another shape is none. */
export const packsOf = (events: readonly { stateKey: string; content: JsonValue }[]): RoomPack[] =>
  events
    .flatMap(({ stateKey, content }) => {
      if (!isObject(content) || isPackDeleted(content)) return [];
      const named = isObject(content.pack) ? content.pack.display_name : undefined;
      const name = typeof named === 'string' ? named.trim() : '';
      return [{ stateKey, name, content: content as PackContent }];
    })
    .sort((a, b) => compareNames(a.name, b.name) || compareNames(a.stateKey, b.stateKey));

/**
 * Where a new pack is kept: by its name, numbered where that was used once,
 * by a deleted pack too, so that nobody gets this one for that.
 */
export const newPackKey = (name: string, used: readonly string[]): string => {
  const key = name.trim().replace(/\s/g, '-');
  if (!used.includes(key)) return key;
  let number = 1;
  while (used.includes(`${key}${number}`)) number += 1;
  return `${key}${number}`;
};
