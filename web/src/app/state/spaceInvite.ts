import { atom } from 'jotai';

/**
 * A request to open the invite prompt of a space of the account on the
 * screen, made from a menu that does not stay open for it: the menu of the
 * space on another account's part of the rail, which switches first.
 */
export type SpaceInviteRequest = { roomId: string };

export const spaceInviteAtom = atom<SpaceInviteRequest | undefined>(undefined);
