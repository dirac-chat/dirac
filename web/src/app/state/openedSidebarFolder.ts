import { WritableAtom } from 'jotai';
import { getLocalStorageItem, setLocalStorageItem } from './utils/atomWithLocalStorage';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

type OpenedSidebarFolderAction = { type: 'PUT' | 'DELETE'; id: string };

export type OpenedSidebarFolderAtom = WritableAtom<
  Set<string>,
  [OpenedSidebarFolderAction],
  undefined
>;

const keyOf = (account: string): string => `openedSidebarFolder${account}`;

/** The folders of the rail the account has open on this device, by ID. */
export const makeOpenedSidebarFolderAtom = (account: string): OpenedSidebarFolderAtom =>
  makeLocalStorageSetAtom<OpenedSidebarFolderAction>(keyOf(account), ({ id }) => id);

/** The same, for an account that is not the open one. */
export const readOpenedSidebarFolders = (account: string): Set<string> =>
  new Set(getLocalStorageItem<string[]>(keyOf(account), []));

export const writeOpenedSidebarFolders = (
  account: string,
  folderIds: ReadonlySet<string>
): void => {
  setLocalStorageItem(keyOf(account), [...folderIds]);
};
