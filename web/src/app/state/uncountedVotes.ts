import { atom } from 'jotai';

/**
 * The answers chosen in a poll whose vote could not be sent, by the account
 * and the poll. They stay on the poll until a vote is sent or the choice is
 * taken back, also while the poll is scrolled out of the room.
 */
export const uncountedVotesAtom = atom<ReadonlyMap<string, readonly string[]>>(new Map());

export const uncountedVoteKey = (account: string, pollEventId: string): string =>
  `${account} ${pollEventId}`;
