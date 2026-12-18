import { notifiesHere } from '../../host/ways';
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

/** How much of a head start the tab the user is looking at gets. */
const FOCUS_HEAD_START_MS = 250;

/** Where a ring that sounded is written down, in the storage all tabs share. */
const SOUNDED = 'dirac-ring-sounded:';

type RingStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

/** Runs `decide` alone among the app's tabs, where the browser can say so. */
type Exclusive = (name: string, decide: () => boolean) => Promise<boolean>;

const browserStore = (): RingStore | undefined => {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

const browserExclusive: Exclusive = (name, decide) => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(decide());
  return locks.request(name, async () => decide()).catch(() => decide());
};

/**
 * Whether this tab sounds the ring of `revision` that lasts until `until`:
 * the first tab to ask, once for the ring's whole life. A second tab, the
 * same tab drawing the ring again (after the room was muted and unmuted), or
 * a page loaded again while it rings, finds it sounded already. Where tabs
 * share no storage, each sounds it.
 */
export const claimRing = async (
  revision: string,
  until: number,
  now: () => number = Date.now,
  store: RingStore | undefined = browserStore(),
  exclusive: Exclusive = browserExclusive,
  focused: () => boolean = () => typeof document === 'undefined' || document.hasFocus(),
  here: boolean = notifiesHere()
): Promise<boolean> => {
  // A browser tab of the desktop app sounds a ring only while the user looks
  // at it: otherwise the app's window does, as for every window of the app.
  if (!here && !focused()) return false;
  // The tab the user is looking at asks first.
  if (!focused()) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, FOCUS_HEAD_START_MS);
    });
  }
  return exclusive(`dirac-ring:${revision}`, () => {
    if (!store) return true;
    try {
      // The rings that ended are forgotten.
      const ended: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key?.startsWith(SOUNDED) && Number(store.getItem(key)) <= now()) ended.push(key);
      }
      ended.forEach((key) => store.removeItem(key));
      const key = SOUNDED + revision;
      if (store.getItem(key) !== null) return false;
      store.setItem(key, String(until));
    } catch {
      // Storage refused: as with none.
    }
    return true;
  });
};
