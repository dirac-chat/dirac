import { WritableAtom, atom } from 'jotai';
import { produce } from 'immer';
import { Path, parsePath } from 'react-router-dom';
import { toCurrentAppPath } from '../pages/pathCompat';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

const NAV_TO_ACTIVE_PATH = 'navToActivePath';

const getStoreKey = (userId: string): string => `${NAV_TO_ACTIVE_PATH}${userId}`;

type NavToActivePath = Map<string, Path>;

const isPath = (path: unknown): path is Path =>
  !!path && typeof (path as Path).pathname === 'string';

const currentPath = (path: Path): Path => {
  const written = `${path.pathname}${path.search ?? ''}${path.hash ?? ''}`;
  const current = toCurrentAppPath(written);
  if (current === written) return path;
  const { pathname = '/', search = '', hash = '' } = parsePath(current);
  return { pathname, search, hash };
};

/**
 * The saved addresses as the app uses them now. Direct Messages and the Inbox
 * are part of Home: their entries lead to Home's places, a Direct entry
 * stands in for Home's when Home has none, and neither is kept apart, so the
 * old Direct tile opens Home as it is now.
 */
export const currentNavToActivePath = (saved: Record<string, unknown>): NavToActivePath => {
  const entries = new Map<string, Path>();
  Object.entries(saved).forEach(([navId, path]) => {
    if (isPath(path)) entries.set(navId, currentPath(path));
  });
  const direct = entries.get('direct');
  if (direct && !entries.has('home')) entries.set('home', direct);
  entries.delete('direct');
  entries.delete('inbox');
  return entries;
};

type NavToActivePathAction =
  | {
      type: 'PUT';
      navId: string;
      path: Path;
    }
  | {
      type: 'DELETE';
      navId: string;
    };

export type NavToActivePathAtom = WritableAtom<NavToActivePath, [NavToActivePathAction], undefined>;

export const makeNavToActivePathAtom = (userId: string): NavToActivePathAtom => {
  const storeKey = getStoreKey(userId);

  const baseNavToActivePathAtom = atomWithLocalStorage<NavToActivePath>(
    storeKey,
    (key) => {
      const obj: Record<string, unknown> = getLocalStorageItem(key, {});
      return currentNavToActivePath(obj ?? {});
    },
    (key, value) => {
      const obj: Record<string, Path> = Object.fromEntries(value);
      setLocalStorageItem(key, obj);
    }
  );

  const navToActivePathAtom = atom<NavToActivePath, [NavToActivePathAction], undefined>(
    (get) => get(baseNavToActivePathAtom),
    (get, set, action) => {
      if (action.type === 'DELETE') {
        set(
          baseNavToActivePathAtom,
          produce(get(baseNavToActivePathAtom), (draft) => {
            draft.delete(action.navId);
          })
        );
        return;
      }
      if (action.type === 'PUT') {
        set(
          baseNavToActivePathAtom,
          produce(get(baseNavToActivePathAtom), (draft) => {
            draft.set(action.navId, action.path);
          })
        );
      }
    }
  );

  return navToActivePathAtom;
};

export const clearNavToActivePathStore = (userId: string) => {
  localStorage.removeItem(getStoreKey(userId));
};

/**
 * The address an account last had open under a space or nav section, read
 * from what its own client stored: for an account that is not the open one.
 */
export const readNavToActivePath = (userId: string, navId: string): Path | undefined => {
  const obj: Record<string, unknown> = getLocalStorageItem(getStoreKey(userId), {});
  return currentNavToActivePath(obj ?? {}).get(navId);
};
