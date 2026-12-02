/** How long an event that could not be had is not asked for again. */
export const MISS_STALE_MS = 5 * 60 * 1000;

/**
 * The query for an event of a room as the homeserver has it: one request and
 * one cached answer per room and event, however many previews show it, and a
 * miss (`null`) is remembered for a while.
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
  staleTime: (query: { state: { data: unknown } }) =>
    query.state.data === null ? MISS_STALE_MS : Infinity,
  gcTime: 60 * 60 * 1000,
});
