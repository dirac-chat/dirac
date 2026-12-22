import { BackendError } from '../../../backend/client';

/** A box on screen, as `getBoundingClientRect` gives it. */
export type ScreenBox = { left: number; right: number; top: number; bottom: number };

/** How far, in pixels, a row may end below the view and still count as seen. */
const END_SLACK = 2;

/**
 * Whether a row is seen to its end: its bottom edge is in the view between
 * `top` and `bottom`. The newest message counts as read only then, not while
 * just its top shows at the bottom of the view.
 */
export const rowEndInView = (row: ScreenBox, top: number, bottom: number): boolean =>
  row.bottom > row.top && row.bottom > top && row.bottom <= bottom + END_SLACK;

/**
 * Points across the part of a row inside the view, at its middle height: if
 * none of them shows the timeline itself, something is over the row (a
 * dialog, a sheet, the room left on screen while the next one opens).
 */
export const coverProbes = (row: ScreenBox, view: ScreenBox): Array<{ x: number; y: number }> => {
  const top = Math.max(row.top, view.top);
  const bottom = Math.min(row.bottom, view.bottom);
  const left = Math.max(row.left, view.left);
  const right = Math.min(row.right, view.right);
  if (bottom <= top || right <= left) return [];
  const y = (top + bottom) / 2;
  const width = right - left;
  return [0.15, 0.5, 0.85].map((at) => ({ x: left + width * at, y }));
};

/** A message that was seen; `offered`: with Jump to Unread on offer. */
export type SeenRead = { eventId: string; offered: boolean };

/** With when it was seen. */
export type TimedRead = SeenRead & { at: number };

/**
 * `params` with the read of a message that was seen. How long ago that was is
 * worked out as the command goes out: it may wait for the connection first.
 */
export const withRead = <P extends object>(params: P, read: TimedRead) => ({
  ...params,
  upTo: read.eventId,
  get seenAgo() {
    return Math.max(0, Date.now() - read.at);
  },
});

/** The first pause after a read that failed; it doubles with each. */
export const FAILED_READ_MS = 1000;
const FAILED_READ_MAX_MS = 30_000;

/** Whether the homeserver refused a read, so that the same one is again. */
const refusedForGood = (error: unknown): boolean => {
  const answer = error instanceof BackendError ? error.matrix : undefined;
  if (!answer || answer.errcode === 'M_LIMIT_EXCEEDED') return false;
  return answer.status >= 400 && answer.status < 500 && ![408, 429].includes(answer.status);
};

/**
 * The reads a timeline makes on its own, up to messages that were seen: one
 * at a time, in the order they were seen, so that an older read never ends
 * after a newer one. A read that fails is tried again, less and less often,
 * for the newest message seen by then, and none is sent before that pause is
 * over. One the homeserver refuses is not tried again: the next message seen
 * is, or the same one when the room is opened again. Once the view went, the
 * newest message seen is still read, with one try. A read that goes out late
 * says how long ago its message was seen: what the user did in the room since,
 * maybe on another device, is newer.
 */
export class SeenReads {
  private readonly send: (read: TimedRead) => Promise<unknown> | undefined;

  private readonly done: (read: SeenRead, last: boolean) => void;

  private reading?: string;

  /** The newest message seen since, to read next. */
  private next?: TimedRead;

  private pause = FAILED_READ_MS;

  private timer?: ReturnType<typeof setTimeout>;

  private refused?: string;

  private open = true;

  /**
   * `send` answers undefined where the read is no longer to be made; `done`
   * is told of a read that went through, and whether no other follows it.
   */
  constructor(
    send: (read: TimedRead) => Promise<unknown> | undefined,
    done: (read: SeenRead, last: boolean) => void
  ) {
    this.send = send;
    this.done = done;
  }

  /** Whether the view is still up. */
  setOpen(open: boolean) {
    this.open = open;
  }

  /** A message was seen, `at` (now, if not said). */
  see({ eventId, offered }: SeenRead, at = Date.now()) {
    this.take({ eventId, offered, at });
  }

  private take(read: TimedRead) {
    if (read.eventId === this.reading || read.eventId === this.refused) return;
    if (this.reading !== undefined || this.timer !== undefined) this.next = read;
    else this.start(read);
  }

  private start(read: TimedRead) {
    this.next = undefined;
    const answer = this.send(read);
    if (!answer) return;
    this.reading = read.eventId;
    answer.then(
      () => {
        const next = this.ended();
        this.pause = FAILED_READ_MS;
        this.done(read, !next);
        // Seen, so read, also once the view went.
        if (next) this.take(next);
      },
      (error) => {
        const next = this.ended();
        console.error('[RoomTimeline] Failed to mark as read:', error);
        if (refusedForGood(error)) {
          this.refused = read.eventId;
          if (next) this.take(next);
          return;
        }
        if (!this.open && !next) return;
        this.next = next ?? read;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (this.next) this.start(this.next);
        }, this.pause);
        this.pause = Math.min(this.pause * 2, FAILED_READ_MAX_MS);
      }
    );
  }

  /** What was seen while the read was on its way. */
  private ended(): TimedRead | undefined {
    const { next } = this;
    this.reading = undefined;
    this.next = undefined;
    return next;
  }
}
