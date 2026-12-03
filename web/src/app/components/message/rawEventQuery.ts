/** How long an event that could not be had is not asked for again. */
export const MISS_STALE_MS = 5 * 60 * 1000;
/** How soon an event this device could not decrypt is asked for again. */
export const UNDECRYPTED_STALE_MS = 30 * 1000;
/** How long an event as the homeserver had it is taken as it stands. */
export const FOUND_STALE_MS = 10 * 60 * 1000;

const undecrypted = (data: unknown): boolean =>
  !!data && typeof data === 'object' && (data as { type?: unknown }).type === 'm.room.encrypted';

/**
 * How long an answer holds: a miss and an event still encrypted are asked
 * for again sooner, also while a preview shows them; anything else may have
 * been edited or deleted since, so it is asked for again when a preview
 * shows it after a while.
 */
export const rawEventStaleMs = (data: unknown): number => {
  if (data === null) return MISS_STALE_MS;
  if (undecrypted(data)) return UNDECRYPTED_STALE_MS;
  return FOUND_STALE_MS;
};

/** Whether a preview showing this answer asks again by itself when it is stale. */
export const rawEventRetries = (data: unknown): boolean => data === null || undecrypted(data);

/**
 * The query for an event of a room as the homeserver has it: one request and
 * one cached answer per room and event, however many previews show it.
 */
export const rawEventQuery = (
  account: string,
  roomId: string,
  eventId: string,
  load: (roomId: string, eventId: string) => Promise<unknown>
) => ({
  queryKey: [account, roomId, eventId, 'event.raw'],
  queryFn: (): Promise<unknown> =>
    load(roomId, eventId)
      .then((raw) => raw ?? null)
      .catch(() => null),
  staleTime: (query: { state: { data: unknown } }) => rawEventStaleMs(query.state.data),
  refetchInterval: (query: { state: { data: unknown } }) =>
    query.state.data !== undefined && rawEventRetries(query.state.data)
      ? rawEventStaleMs(query.state.data)
      : false,
  gcTime: 60 * 60 * 1000,
});
