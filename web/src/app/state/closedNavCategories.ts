import { WritableAtom } from 'jotai';
import { readStored, setLocalStorageItem } from './utils/atomWithLocalStorage';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

type ClosedNavCategoriesAction = { type: 'PUT' | 'DELETE'; categoryId: string };

export type ClosedNavCategoriesAtom = WritableAtom<
  Set<string>,
  [ClosedNavCategoriesAction],
  undefined
>;

/** A section of a list: of Home, of Direct (its People) or of a space, by its ID. */
export const navCategoryId = (list: string, section: string): string => `${list}|${section}`;

/** The sections both Home and Direct had, before Direct became a part of Home. */
const SHARED_SECTIONS = ['pinned', 'muted', 'threads'];

/** Such a section starts closed only if it was closed in both lists: nothing goes out of sight. */
const mergeDirect = (closed: Set<string>): Set<string> => {
  const merged = new Set(closed);
  SHARED_SECTIONS.forEach((section) => {
    const [home, direct] = [navCategoryId('home', section), navCategoryId('direct', section)];
    if (!closed.has(direct)) merged.delete(home);
    merged.delete(direct);
  });
  return merged;
};

/** The sections closed in the lists of the account, kept on this device. */
export const makeClosedNavCategoriesAtom = (userId: string): ClosedNavCategoriesAtom => {
  const mergedKey = `closedNavCategoriesMerged${userId}`;
  const write = (key: string, closed: Set<string>) => {
    setLocalStorageItem(key, [...closed]);
    localStorage.setItem(mergedKey, 'true');
  };

  return makeLocalStorageSetAtom<ClosedNavCategoriesAction>(
    `closedNavCategories${userId}`,
    ({ categoryId }) => categoryId,
    {
      getItem: (key) => {
        const stored = readStored(key)?.value;
        const closed = new Set<string>(Array.isArray(stored) ? stored : []);
        if (closed.size === 0 || localStorage.getItem(mergedKey) === 'true') return closed;
        const merged = mergeDirect(closed);
        try {
          write(key, merged);
        } catch {
          // A full storage: merged again the next time.
        }
        return merged;
      },
      setItem: write,
    }
  );
};
