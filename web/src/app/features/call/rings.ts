import type { IncomingCall, RingRef } from '../../../backend/protocol.gen';

/** The ring as answering or declining it names it. */
export const ringRef = (ring: IncomingCall): RingRef => ({
  roomId: ring.roomId,
  caller: ring.sender,
  callerDevice: ring.callerDevice,
  generation: ring.generation,
  notification: ring.notification,
});

/** The caller's call a ring is of: the system notification of a ring there replaces the last. */
export const ringTag = (ring: IncomingCall): string =>
  `ring:${ring.roomId}:${ring.sender}:${ring.callerDevice}`;

/**
 * One revision of a ring: the caller's call, its generation and the ring's
 * notification. What the page keeps for a ring (its card's pending buttons
 * and errors, its tone, its claim on the system notification) is of one
 * revision, and starts over with the next.
 */
export const ringRevision = (ring: IncomingCall): string =>
  `${ringTag(ring)}:${ring.generation}:${ring.notification}`;

/** The rings that still ring at `now`. */
export const ringing = (rings: IncomingCall[], now: number): IncomingCall[] =>
  rings.filter((ring) => ring.expiresTs > now);

type Clock = {
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
};

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Calls `onEnd` when the first of `drawn`, the rings the page drew, stops
 * ringing by its own end, whether or not the backend says anything more:
 * at once if that end passed between the drawing and this call. The result
 * stops watching.
 */
export const watchRingEnds = (
  drawn: IncomingCall[],
  onEnd: () => void,
  clock: Clock = realClock
): (() => void) => {
  if (drawn.length === 0) return () => undefined;
  const first = Math.min(...drawn.map((ring) => ring.expiresTs));
  const timer = clock.setTimeout(onEnd, Math.max(0, first - clock.now()));
  return () => clock.clearTimeout(timer);
};
