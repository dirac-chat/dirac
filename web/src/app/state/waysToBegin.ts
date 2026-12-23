import { atom } from 'jotai';

/**
 * Whether the start page of a new account stands beside the list and offers
 * the ways to begin: the empty list then does not offer them a second time.
 */
export const waysToBeginAtom = atom(false);
