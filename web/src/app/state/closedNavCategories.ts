import { WritableAtom } from 'jotai';
import { getLocalStorageItem, setLocalStorageItem } from './utils/atomWithLocalStorage';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

const CLOSED_NAV_CATEGORY = 'closedNavCategories';

// Direct Messages became part of Home, and its Pinned, Muted and Threads
// sections became Home's. (Its chats are Home's People, which keeps Direct's
// own id.) A merged section starts closed only where both lists had it
// closed: a choice made for one list must not hide the other's rooms.
const MERGED_INTO_HOME: Record<string, string> = {
  'direct|pinned': 'home|pinned',
  'direct|muted': 'home|muted',
  'direct|threads': 'home|threads',
};

/** Marks a stored list as written since the merge: read as it is. */
const MERGED_MARK = 'closedNavCategoriesMerged';

/** The sections closed before the merge, as the merged Home has them. */
const mergedIntoHome = (stored: string[]): Set<string> => {
  const before = new Set(stored);
  const closed = new Set(stored.filter((id) => !(id in MERGED_INTO_HOME)));
  Object.entries(MERGED_INTO_HOME).forEach(([direct, home]) => {
    if (before.has(direct) && before.has(home)) closed.add(home);
    else closed.delete(home);
  });
  return closed;
};

type ClosedNavCategoriesAction =
  | {
      type: 'PUT';
      categoryId: string;
    }
  | {
      type: 'DELETE';
      categoryId: string;
    };

export type ClosedNavCategoriesAtom = WritableAtom<
  Set<string>,
  [ClosedNavCategoriesAction],
  undefined
>;

export const makeClosedNavCategoriesAtom = (userId: string): ClosedNavCategoriesAtom => {
  const markKey = `${MERGED_MARK}${userId}`;

  return makeLocalStorageSetAtom<ClosedNavCategoriesAction>(
    `${CLOSED_NAV_CATEGORY}${userId}`,
    (action) => action.categoryId,
    {
      getItem: (key) => {
        // Nothing to take over, so nothing to write: a cleared storage stays empty.
        if (localStorage.getItem(key) === null) return new Set();
        const arrayValue = getLocalStorageItem<string[]>(key, []);
        if (getLocalStorageItem<boolean>(markKey, false)) return new Set(arrayValue);
        // Written before the merge: taken over once, and kept as it is now.
        const closed = mergedIntoHome(arrayValue);
        setLocalStorageItem(key, Array.from(closed));
        setLocalStorageItem(markKey, true);
        return closed;
      },
      setItem: (key, value) => {
        setLocalStorageItem(key, Array.from(value));
        setLocalStorageItem(markKey, true);
      },
    }
  );
};

export const makeNavCategoryId = (...args: string[]): string => args.join('|');
