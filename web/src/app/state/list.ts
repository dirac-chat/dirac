import { atom } from 'jotai';

export type ListAction<T> =
  | { type: 'PUT'; item: T | T[] }
  | { type: 'REPLACE'; item: T; replacement: T }
  | { type: 'DELETE'; item: T | T[] }
  // `index` is the place in the finished list. The item is found by a function,
  // as it may have been replaced since the move began.
  | { type: 'MOVE'; match: (item: T) => boolean; index: number };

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
      const { item: replaced, replacement } = action;
      if (!items.includes(replaced)) return items;
      return items.map((item) => (item === replaced ? replacement : item));
    }
    case 'MOVE': {
      const from = items.findIndex(action.match);
      if (from === -1) return items;
      const moved = [...items];
      const [item] = moved.splice(from, 1);
      // Below zero is the start: `splice` would count from the end.
      moved.splice(Math.max(action.index, 0), 0, item);
      return moved;
    }
    default:
      return items;
  }
};

/** A list of its own that starts empty; its items are told apart by identity. */
export const createListAtom = <T>() => {
  const itemsAtom = atom<T[]>([]);
  return atom<T[], [ListAction<T>], undefined>(
    (get) => get(itemsAtom),
    (get, set, action) => {
      set(itemsAtom, changed(get(itemsAtom), action));
    }
  );
};

export type TListAtom<T> = ReturnType<typeof createListAtom<T>>;
