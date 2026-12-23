import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

const KEY = 'settingsDifferTold';

/**
 * Whether the user was told that this device's settings are not those of
 * their others: it is said once, and in the settings until they choose.
 */
export const settingsDifferToldAtom = atomWithLocalStorage<boolean>(
  KEY,
  (key) => getLocalStorageItem<boolean>(key, false) === true,
  (key, told) => setLocalStorageItem(key, told)
);
