import { PackContent } from '../../plugins/custom-emoji/types';

const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).every((key) => equal(left[key], right[key]));
};

export const packContentEqual = equal;

export const isPackDeleted = (content: PackContent): boolean =>
  content.pack === undefined && content.images === undefined;

// Three-way merge: unrelated changes made since editing began survive.
export const mergePackChanges = (
  base: PackContent,
  draft: PackContent,
  current: PackContent
): PackContent => {
  if (!isPackDeleted(base) && isPackDeleted(current)) {
    throw new Error(
      'This pack changed while you were editing: it was deleted or reset. Reopen it before making changes.'
    );
  }
  const merge = (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    latest: Record<string, unknown>
  ) => {
    const result = { ...latest };
    new Set([...Object.keys(before), ...Object.keys(after)]).forEach((key) => {
      if (equal(before[key], after[key])) return;
      if (!equal(before[key], latest[key]) && !equal(after[key], latest[key])) {
        throw new Error(
          `“${key}” changed while you were editing. Reopen the pack to review the latest version before applying.`
        );
      }
      if (after[key] === undefined) delete result[key];
      else result[key] = after[key];
    });
    return result;
  };
  return {
    ...current,
    images: merge(
      base.images ?? {},
      draft.images ?? {},
      current.images ?? {}
    ) as PackContent['images'],
    pack: merge(base.pack ?? {}, draft.pack ?? {}, current.pack ?? {}) as PackContent['pack'],
  };
};

export const assertPackEventSize = (content: PackContent) => {
  // Reserve room for the state-event envelope, IDs, signatures and hashes.
  if (new TextEncoder().encode(JSON.stringify(content)).byteLength > 60 * 1024) {
    throw new Error(
      'This pack is too large to save. Remove some images and put them in a separate pack.'
    );
  }
};
