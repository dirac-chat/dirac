import { atom } from 'jotai';
import { boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import type { LeftOver } from './create';

/*
 * Rooms that were made with something left to do, kept until it is done or
 * the app closes. Each belongs to the sign-in that made it, whichever account
 * is on the screen when the homeserver's answer comes.
 */

const byOwnerAtom = atom<ReadonlyMap<string, readonly LeftOver[]>>(new Map());
const NONE: readonly LeftOver[] = [];

/** Those of the account on the screen. */
export const leftOversAtom = atom(
  (get) => get(byOwnerAtom).get(get(boundAtomsOwnerAtom) ?? '') ?? NONE
);

/** Keeps what is left of a room, in the place of what was; nothing takes it off. */
export const setLeftOverAtom = atom(
  null,
  (get, set, owner: string, roomId: string, left: LeftOver | undefined) => {
    const all = get(byOwnerAtom);
    const now = all.get(owner) ?? NONE;
    const at = now.findIndex((one) => one.roomId === roomId);
    let next: readonly LeftOver[];
    if (!left) next = now.filter((one) => one.roomId !== roomId);
    else if (at < 0) next = [...now, left];
    else next = now.map((one, index) => (index === at ? left : one));
    set(byOwnerAtom, new Map(all).set(owner, next));
  }
);
