import type { TimelineItem } from '../../../backend/protocol.gen';

/**
 * How long a read of nothing but the user's own messages waits at most, while
 * they stay in the room.
 */
export const OWN_READ_MS = 60_000;

/**
 * Whether all that came after the message the room is read up to is the
 * user's own. Not when that message is not among `items`, or the newest one:
 * what is not known counts as someone else's.
 */
export const onlyOwnSince = (
  items: readonly TimelineItem[],
  isRead: (eventId: string) => boolean
): boolean => {
  let own = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'event' && item.eventId) {
      if (isRead(item.eventId)) return own;
      if (!item.isOwn) return false;
      own = true;
    }
  }
  return false;
};

/**
 * The read of the user's own messages. Nothing shows as unread for them, on
 * any device, so telling the homeserver at once of each would only cost a
 * request more for every message sent, and wake all the devices again. It
 * goes with the next read of someone else's message, or by itself when the
 * user leaves the room or the window, or after a while.
 */
export class OwnReads {
  private target?: string;

  private timer?: ReturnType<typeof setTimeout>;

  /** When it was seen. */
  private at = 0;

  private readonly send: (target: string, at: number) => void;

  constructor(send: (target: string, at: number) => void) {
    this.send = send;
  }

  /** The newest own message was seen. */
  wait(target: string): void {
    this.target = target;
    this.at = Date.now();
    this.timer ??= setTimeout(() => this.flush(), OWN_READ_MS);
  }

  /** A read goes out, which covers what waited. */
  covered(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.target = undefined;
  }

  flush(): void {
    const { target } = this;
    this.covered();
    if (target !== undefined) this.send(target, this.at);
  }
}
