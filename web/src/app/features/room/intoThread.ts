import type { EventItem } from '../../../backend/protocol.gen';

/**
 * Goes with the address of a message that is to open in its thread, where only
 * the message itself can tell whether it has one: a search does not know of a
 * message that starts a thread. The room reads the message in any case.
 */
export const INTO_THREAD = { intoThread: true } as const;

export const asksIntoThread = (state: unknown): boolean =>
  (state as Partial<typeof INTO_THREAD> | null)?.intoThread === true;

/** The first message of the thread that a message is in, or starts. */
export const threadRootOf = (item: EventItem): string | undefined =>
  item.threadRoot ?? (item.threadSummary && item.eventId) ?? undefined;

/** The thread that the address shows a message in already. */
export const threadShown = (
  { pathname, search }: { pathname: string; search: string },
  eventId: string
): string | undefined =>
  pathname.split('/').some((part) => part === eventId || part === encodeURIComponent(eventId))
    ? new URLSearchParams(search).get('thread') ?? undefined
    : undefined;
