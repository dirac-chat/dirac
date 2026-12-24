import { objectOf, ownField, setOwnField } from '../../plugins/custom-emoji/packContent';
import { PackContent } from '../../plugins/custom-emoji/types';

const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).every((key) => equal(ownField(left, key), ownField(right, key)));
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
      'This pack was deleted elsewhere while you were changing it. Discard your changes.'
    );
  }
  const merge = (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    latest: Record<string, unknown>
  ) => {
    const result = { ...latest };
    new Set([...Object.keys(before), ...Object.keys(after)]).forEach((key) => {
      const [was, wanted, is] = [before, after, latest].map((content) => ownField(content, key));
      if (equal(was, wanted)) return;
      if (!equal(was, is) && !equal(wanted, is)) {
        throw new Error(
          `“${key}” was changed elsewhere while you were changing it. Discard your changes to see it as it is now.`
        );
      }
      if (wanted === undefined) delete result[key];
      else setOwnField(result, key, wanted);
    });
    return result;
  };
  return {
    ...current,
    images: merge(
      objectOf(base.images) ?? {},
      objectOf(draft.images) ?? {},
      objectOf(current.images) ?? {}
    ) as PackContent['images'],
    pack: merge(
      objectOf(base.pack) ?? {},
      objectOf(draft.pack) ?? {},
      objectOf(current.pack) ?? {}
    ) as PackContent['pack'],
  };
};

// Reserve room for the state-event envelope, IDs, signatures and hashes.
export const packFits = (content: PackContent): boolean =>
  new TextEncoder().encode(JSON.stringify(content)).byteLength <= 60 * 1024;

export const assertPackEventSize = (content: PackContent) => {
  if (!packFits(content)) {
    throw new Error(
      'This pack is too large to save. Remove some images and put them in a separate pack.'
    );
  }
};
