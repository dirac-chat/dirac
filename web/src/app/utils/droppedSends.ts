import { atom } from 'jotai';
import type { DroppedSend, DroppedSendKind } from '../../backend/protocol.gen';
import { unwritten } from './unwritten';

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
  pin: { here: 'This was not pinned', elsewhere: 'A message you pinned is not pinned' },
  unpin: { here: 'This was not unpinned', elsewhere: 'A message you unpinned is still pinned' },
  spaceOrder: {
    here: 'Your change to your spaces was not saved',
    elsewhere: 'Your change to your spaces was not saved',
  },
  pinnedRooms: {
    here: 'Your change to your pinned rooms was not saved',
    elsewhere: 'Your change to your pinned rooms was not saved',
  },
};

/** What the user reads about it: under the message (`here`), or anywhere. */
export const droppedText = (
  { what, gaveUp, identityReplaced }: Pick<DroppedSend, 'what' | 'gaveUp' | 'identityReplaced'>,
  here: boolean
): string => {
  let why = 'your homeserver refused it';
  if (gaveUp) why = 'your homeserver did not take it for seven days, and Dirac gave up';
  if (identityReplaced) why = unwritten('dropped.identity');
  return `${FAILED[what][here ? 'here' : 'elsewhere']}: ${why}.`;
};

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
 * screen.
 */
export const untold = (signIn: string, dropped: DroppedSend[]): DroppedSend[] => {
  const told = lastTold(signIn);
  return dropped.filter(({ id }) => id > told);
};

/** Notes that the user was told of these, for this tab across reloads. */
export const markTold = (signIn: string, told: DroppedSend[]): void => {
  if (told.length === 0) return;
  const latest = Math.max(lastTold(signIn), ...told.map(({ id }) => id));
  toldHere.set(signIn, latest);
  try {
    sessionStorage.setItem(keyOf(signIn), String(latest));
  } catch {
    // As above.
  }
};

/**
 * Marks what shows the line about what was dropped for an event under it.
 * `deleted`: it reads as deleted, as an event does while its deletion waits.
 */
export const droppedPlace = (eventId: string | undefined | null, deleted = false) => ({
  'data-dropped-place': eventId ?? undefined,
  'data-dropped-place-deleted': (eventId && deleted) || undefined,
});

/** What the screen has for an event: a place for that line, or one that still reads as deleted. */
export type DroppedPlace = 'none' | 'deleted' | 'ready';

export const droppedPlaceOf = (eventId: string): DroppedPlace => {
  const places = [
    ...document.querySelectorAll(`[data-dropped-place="${CSS.escape(eventId)}"]`),
  ].filter((place) => {
    const { top, bottom, height } = place.getBoundingClientRect();
    return height > 0 && bottom > 0 && top < window.innerHeight;
  });
  if (places.length === 0) return 'none';
  return places.some((place) => !place.hasAttribute('data-dropped-place-deleted'))
    ? 'ready'
    : 'deleted';
};

/** How long a refused deletion waits for its event's row to come back. */
export const ROW_BACK_WITHIN_MS = 3_000;

/**
 * Which of these are told under the message, and which in a notice; nothing
 * while that is not known yet. The timeline brings an event back after its
 * refused deletion, before or after the session tells of the refusal, and the
 * row that comes back may have no place for the line (a call's): a row that
 * still reads as deleted is waited for, and not used once the wait is `over`.
 */
export const whereToTell = (
  fresh: DroppedSend[],
  placeOf: (eventId: string) => DroppedPlace,
  over: boolean
): { here: DroppedSend[]; elsewhere: DroppedSend[] } | undefined => {
  const placed = fresh.map((send) => {
    const place = send.eventId ? placeOf(send.eventId) : 'none';
    const waits = send.what === 'deletion' && place === 'deleted';
    return { send, waits, under: place !== 'none' && !waits };
  });
  if (!over && placed.some(({ waits }) => waits)) return undefined;
  const told = (where: boolean) =>
    placed.filter(({ under }) => under === where).map(({ send }) => send);
  return { here: told(true), elsewhere: told(false) };
};
