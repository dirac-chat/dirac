import { WritableAtom } from 'jotai';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

const CLOSED_LOBBY_CATEGORY = 'closedLobbyCategories';

type ClosedLobbyCategoriesAction =
  | {
      type: 'PUT';
      categoryId: string;
    }
  | {
      type: 'DELETE';
      categoryId: string;
    };

export type ClosedLobbyCategoriesAtom = WritableAtom<
  Set<string>,
  [ClosedLobbyCategoriesAction],
  undefined
>;

export const makeClosedLobbyCategoriesAtom = (userId: string): ClosedLobbyCategoriesAtom =>
  makeLocalStorageSetAtom<ClosedLobbyCategoriesAction>(
    `${CLOSED_LOBBY_CATEGORY}${userId}`,
    (action) => action.categoryId
  );

export const makeLobbyCategoryId = (...args: string[]): string => args.join('|');
