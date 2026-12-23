import { WritableAtom } from 'jotai';
import { atomWithReducer } from 'jotai/utils';

export type ListAction<T> =
  | { type: 'PUT'; item: T | T[] }
  | { type: 'REPLACE'; item: T; replacement: T }
  | { type: 'DELETE'; item: T | T[] }
  // `index` is the place in the finished list. The item is found by a function,
  // as it may have been replaced since the move began.
  | { type: 'MOVE'; match: (item: T) => boolean; index: number };

/** A copy of `items` with `added` in the place of the `count` items from `at` on. */
const spliced = <T>(items: T[], at: number, count: number, ...added: T[]): T[] => [
  ...items.slice(0, at),
  ...added,
  ...items.slice(at + count),
];

/** `items` after `action`: a new list, or the same one when nothing changes. */
const changed = <T>(items: T[], action: ListAction<T>): T[] => {
  switch (action.type) {
    case 'PUT': {
      const added = items.concat(action.item);
      return added.length === items.length ? items : added;
    }
    case 'DELETE': {
      const gone = new Set(Array.isArray(action.item) ? action.item : [action.item]);
      const rest = items.filter((item) => !gone.has(item));
      return rest.length === items.length ? items : rest;
    }
    case 'REPLACE': {
      const at = items.indexOf(action.item);
      return at < 0 ? items : spliced(items, at, 1, action.replacement);
    }
    case 'MOVE': {
      const at = items.findIndex((item) => action.match(item));
      return at < 0
        ? items
        : spliced(spliced(items, at, 1), Math.max(0, action.index), 0, items[at]);
    }
    default:
      return items;
  }
};

/** A list of its own that starts empty; its items are told apart by identity. */
export const createListAtom = <T>() =>
  atomWithReducer<T[], ListAction<T>>([], changed) as WritableAtom<T[], [ListAction<T>], undefined>;

export type TListAtom<T> = ReturnType<typeof createListAtom<T>>;
