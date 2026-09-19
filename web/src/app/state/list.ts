import { atom } from 'jotai';

export type ListAction<T> =
  | {
      type: 'PUT';
      item: T | T[];
    }
  | {
      type: 'REPLACE';
      item: T;
      replacement: T;
    }
  | {
      type: 'DELETE';
      item: T | T[];
    }
  | {
      // Move `item` so that it ends up at `index` in the resulting list (i.e.
      // the index it has once it has been taken out and put back). Out-of-range
      // indexes clamp to the ends; an item not in the list is a no-op.
      type: 'MOVE';
      item: T;
      index: number;
    };

export const createListAtom = <T>() => {
  const baseListAtom = atom<T[]>([]);
  return atom<T[], [ListAction<T>], undefined>(
    (get) => get(baseListAtom),
    (get, set, action) => {
      const items = get(baseListAtom);
      if (action.type === 'MOVE') {
        const from = items.indexOf(action.item);
        if (from === -1) return;
        const next = items.filter((_, i) => i !== from);
        const index = Math.max(0, Math.min(next.length, action.index));
        next.splice(index, 0, action.item);
        set(baseListAtom, next);
        return;
      }
      const newItems = Array.isArray(action.item) ? action.item : [action.item];
      if (action.type === 'DELETE') {
        set(
          baseListAtom,
          items.filter((item) => !newItems.includes(item))
        );
        return;
      }
      if (action.type === 'PUT') {
        set(baseListAtom, [...items, ...newItems]);
        return;
      }
      if (action.type === 'REPLACE') {
        set(
          baseListAtom,
          items.map((item) => (item === action.item ? action.replacement : item))
        );
      }
    }
  );
};
export type TListAtom<T> = ReturnType<typeof createListAtom<T>>;
