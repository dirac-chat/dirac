import { WritableAtom, atom } from 'jotai';
import { Path, createPath, parsePath } from 'react-router-dom';
import { toCurrentAppPath } from '../pages/pathCompat';
import {
  atomWithLocalStorage,
  readStored,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

/** The address last open in each list: Home's under `home`, a space's under its ID. */
type NavToActivePath = Map<string, Path>;

type NavToActivePathAction = { type: 'PUT'; navId: string; path: Path };

export type NavToActivePathAtom = WritableAtom<NavToActivePath, [NavToActivePathAction], undefined>;

const storeKey = (userId: string): string => `navToActivePath${userId}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** An address as it was stored, an old one as the app has it now. */
const currentPath = (stored: unknown): Path | undefined => {
  if (!isObject(stored) || typeof stored.pathname !== 'string') return undefined;
  const { pathname, search, hash } = stored;
  const path = createPath({
    pathname,
    search: typeof search === 'string' ? search : '',
    hash: typeof hash === 'string' ? hash : '',
  });
  return { pathname: '/', search: '', hash: '', ...parsePath(toCurrentAppPath(path)) };
};

/**
 * The stored addresses as the lists there are now have them. Direct and Inbox
 * are parts of Home: Direct's stands in where Home has none.
 */
export const currentNavToActivePath = (stored: unknown): NavToActivePath => {
  const paths: NavToActivePath = new Map();
  if (!isObject(stored)) return paths;
  Object.entries(stored).forEach(([navId, value]) => {
    const path = navId === 'direct' || navId === 'inbox' ? undefined : currentPath(value);
    if (path) paths.set(navId, path);
  });
  const fromDirect = currentPath(stored.direct);
  if (fromDirect && !paths.has('home')) paths.set('home', fromDirect);
  return paths;
};

const readPaths = (key: string): NavToActivePath => currentNavToActivePath(readStored(key)?.value);

/** The address of an account that need not be the open one. */
export const readNavToActivePath = (userId: string, navId: string): Path | undefined =>
  readPaths(storeKey(userId)).get(navId);

export const makeNavToActivePathAtom = (userId: string): NavToActivePathAtom => {
  const pathsAtom = atomWithLocalStorage<NavToActivePath>(
    storeKey(userId),
    readPaths,
    (key, paths) => setLocalStorageItem(key, Object.fromEntries(paths))
  );
  return atom<NavToActivePath, [NavToActivePathAction], undefined>(
    (get) => get(pathsAtom),
    (get, set, { navId, path }) => {
      const { pathname, search, hash } = path;
      set(pathsAtom, new Map(get(pathsAtom)).set(navId, { pathname, search, hash }));
    }
  );
};

export const clearNavToActivePathStore = (userId: string): void =>
  localStorage.removeItem(storeKey(userId));
