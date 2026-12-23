import { Position, RectCords } from 'folds';
import { atom } from 'jotai';
import type { AccountSummary } from '../../backend/protocol.gen';

export type UserRoomProfileState = {
  userId: string;
  roomId: string;
  spaceId?: string;
  cords: RectCords;
  position?: Position;
  /** The account that looks, where it is not the one open in the app. */
  who?: AccountSummary;
};

export const userRoomProfileAtom = atom<UserRoomProfileState | undefined>(undefined);
