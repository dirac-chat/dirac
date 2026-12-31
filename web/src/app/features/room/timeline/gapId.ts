/**
 * Names the gap row before an event, or the one after it. There is one of the
 * latter at most: below a thread's newest reply.
 */
export const GAP_AFTER = 'after:';
export const gapIdOf = (eventId: string, after: boolean): string =>
  after ? `${GAP_AFTER}${eventId}` : eventId;
