import { useCallback } from 'react';
import { atom, useSetAtom } from 'jotai';

/** What the box that makes rooms and spaces was asked for. */
export type CreateBoxRequest = {
  kind: 'room' | 'space';
  /** The space to make it in. */
  spaceId?: string;
  /** A room to talk in. */
  voice?: boolean;
  /** Whose it will be, when that account has only just come onto the screen. */
  account?: string;
};

export const createBoxAtom = atom<CreateBoxRequest | undefined>(undefined);

/** Opens the box, over whatever is on the screen. */
export const useOpenCreateBox = (): ((request: CreateBoxRequest) => void) => {
  const set = useSetAtom(createBoxAtom);
  return useCallback((request) => set(request), [set]);
};
