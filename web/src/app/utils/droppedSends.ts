import type { DroppedSend, DroppedSendKind } from '../../backend/protocol.gen';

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
 * been told yet, each kind once: also what was dropped while another account
 * was on the screen. Asked, it counts as told, in this tab across reloads.
 */
export const untold = (signIn: string, dropped: DroppedSend[]): DroppedSendKind[] => {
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
  return [...new Set(fresh.map(({ what }) => what))];
};
