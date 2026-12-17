import { WritableAtom } from 'jotai';
import { getLocalStorageItem, setLocalStorageItem } from './utils/atomWithLocalStorage';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

const OPENED_SIDEBAR_FOLDER = 'openedSidebarFolder';

type OpenedSidebarFolderAction =
  | {
      type: 'PUT';
      id: string;
    }
  | {
      type: 'DELETE';
      id: string;
    };

export type OpenedSidebarFolderAtom = WritableAtom<
  Set<string>,
  [OpenedSidebarFolderAction],
  undefined
>;

export const makeOpenedSidebarFolderAtom = (userId: string): OpenedSidebarFolderAtom =>
  makeLocalStorageSetAtom<OpenedSidebarFolderAction>(
    `${OPENED_SIDEBAR_FOLDER}${userId}`,
    (action) => action.id
  );

/** The folders an account has open on the rail, as its own client stored them. */
export const readOpenedSidebarFolders = (userId: string): Set<string> =>
  new Set(getLocalStorageItem<string[]>(`${OPENED_SIDEBAR_FOLDER}${userId}`, []));

/** Stores the open folders of an account that is not the open one. */
export const writeOpenedSidebarFolders = (userId: string, opened: ReadonlySet<string>): void => {
  setLocalStorageItem(`${OPENED_SIDEBAR_FOLDER}${userId}`, Array.from(opened));
};
