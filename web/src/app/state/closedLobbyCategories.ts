import { createContext, useContext } from 'react';
import { makeLocalStorageSetAtom } from './utils/localStorageSetAtom';

type FoldAction = { type: 'PUT' | 'DELETE'; categoryId: string };

/** Names a part of Browse Rooms. The name is stored: it has to stay as it is. */
export const makeLobbyCategoryId = (...parts: string[]): string => parts.join('|');

/** The parts of Browse Rooms that a user has folded, kept in the browser. */
export const makeClosedLobbyCategoriesAtom = (userId: string) =>
  makeLocalStorageSetAtom<FoldAction>(
    `closedLobbyCategories${userId}`,
    ({ categoryId }) => categoryId
  );

type ClosedLobbyCategoriesAtom = ReturnType<typeof makeClosedLobbyCategoriesAtom>;

const ClosedLobbyCategories = createContext<ClosedLobbyCategoriesAtom | null>(null);
export const ClosedLobbyCategoriesProvider = ClosedLobbyCategories.Provider;

export const useClosedLobbyCategoriesAtom = (): ClosedLobbyCategoriesAtom => {
  const closed = useContext(ClosedLobbyCategories);
  if (!closed) throw new Error('No folded parts of Browse Rooms provided');
  return closed;
};
