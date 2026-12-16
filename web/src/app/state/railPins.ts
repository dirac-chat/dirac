import { getLocalStorageItem, setLocalStorageItem } from './utils/atomWithLocalStorage';

/**
 * The spaces an account keeps on the rail while its group is collapsed, on
 * this device only, beside the collapsed groups themselves. Kept by space ID:
 * one left or taken off the rail simply shows nowhere, and one whose account
 * has not listed its spaces yet stays pinned.
 */
export const RAIL_PINS_PREFIX = 'railPinnedSpaces';

const keyOf = (account: string) => `${RAIL_PINS_PREFIX}${account}`;

export const readRailPins = (account: string): Set<string> => {
  const stored = getLocalStorageItem<unknown>(keyOf(account), []);
  return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : []);
};

export const writeRailPins = (account: string, pins: ReadonlySet<string>): void => {
  setLocalStorageItem(keyOf(account), Array.from(pins));
};
