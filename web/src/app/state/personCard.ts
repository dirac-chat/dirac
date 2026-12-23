import { atom, useAtomValue, useSetAtom } from 'jotai';
import { useCallback } from 'react';
import type { RectCords } from 'folds';
import type { AccountSummary } from '../../backend/protocol.gen';

export type Side = 'Top' | 'Right' | 'Bottom' | 'Left';

/** Whose card is open, for which room, and beside what. */
export type OpenPersonCard = {
  roomId: string;
  /** The space the room was opened in. */
  spaceId?: string;
  userId: string;
  /** What was pressed, and the side of it the card is to stand on. */
  beside: RectCords;
  side: Side;
  /** The account that looks, where it is not the one open in the app. */
  who?: AccountSummary;
};

const openPersonCardAtom = atom<OpenPersonCard | undefined>(undefined);

export const useOpenedPersonCard = (): OpenPersonCard | undefined =>
  useAtomValue(openPersonCardAtom);

/** Opens the card of a person in a room, in place of the one that is open. */
export const useOpenPersonCard = () => {
  const set = useSetAtom(openPersonCardAtom);
  return useCallback(
    (
      roomId: string,
      spaceId: string | undefined,
      userId: string,
      beside: RectCords,
      side?: Side,
      who?: AccountSummary
    ) => set({ roomId, spaceId, userId, beside, side: side ?? 'Top', who }),
    [set]
  );
};

export const useClosePersonCard = (): (() => void) => {
  const set = useSetAtom(openPersonCardAtom);
  return useCallback(() => set(undefined), [set]);
};
