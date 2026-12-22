import { atom } from 'jotai';
import type { DroppedSend, DroppedSendKind } from '../../backend/protocol.gen';

/**
 * What the messages acted on say was dropped, until the user dismisses it.
 * `signIn`: whose act it was, as two accounts may show the same message.
 */
export const droppedHereAtom = atom<(DroppedSend & { signIn: string })[]>([]);

const FAILED: Record<DroppedSendKind, { here: string; elsewhere: string }> = {
  reaction: { here: 'Your reaction was not sent', elsewhere: 'A reaction was not sent' },
  deletion: { here: 'This was not deleted', elsewhere: 'Something you deleted is still there' },
  vote: { here: 'Your vote was not counted', elsewhere: 'A vote in a poll was not counted' },
  pollEnd: { here: 'This poll was not ended', elsewhere: 'A poll you ended goes on' },
};

/** What the user reads about it: under the message (`here`), or anywhere. */
export const droppedText = (
  { what, gaveUp }: Pick<DroppedSend, 'what' | 'gaveUp'>,
  here: boolean
): string =>
  `${FAILED[what][here ? 'here' : 'elsewhere']}: ${
    gaveUp
      ? 'your homeserver did not take it for seven days, and Dirac gave up'
      : 'your homeserver refused it'
  }.`;

const keyOf = (signIn: string) => `dirac.droppedTold.${signIn}`;

/** The last one told in this page, for each sign-in. */
const toldHere = new Map<string, number>();

const lastTold = (signIn: string): number => {
  let kept: string | null = null;
  try {
    kept = sessionStorage.getItem(keyOf(signIn));
  } catch {
    // Not allowed here: a reload tells again.
  }
  return Math.max(toldHere.get(signIn) ?? 0, Number(kept) || 0);
};

/**
 * What of the sends dropped for a sign-in (`Session.dropped`) the user has not
 * been told yet: also what was dropped while another account was on the
 * screen. Asked, it counts as told, in this tab across reloads.
 */
export const untold = (signIn: string, dropped: DroppedSend[]): DroppedSend[] => {
  const told = lastTold(signIn);
  const fresh = dropped.filter(({ id }) => id > told);
  if (fresh.length === 0) return [];
  const latest = fresh[fresh.length - 1].id;
  toldHere.set(signIn, latest);
  try {
    sessionStorage.setItem(keyOf(signIn), String(latest));
  } catch {
    // As above.
  }
  return fresh;
};
