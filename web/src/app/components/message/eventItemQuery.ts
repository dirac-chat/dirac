import { EventItem } from '../../../backend/protocol.gen';

/** How long an event that could not be had is not asked for again. */
export const MISS_STALE_MS = 5 * 60 * 1000;
/** How soon an event this device could not decrypt is asked for again. */
export const UNDECRYPTED_STALE_MS = 30 * 1000;
/** How long an event is taken as it was read. */
export const FOUND_STALE_MS = 10 * 60 * 1000;

/** What is known of an event: `null` for one that could not be had. */
type Answer = EventItem | null | undefined;

const undecrypted = (data: Answer): boolean => data?.body.t === 'utd';

/**
 * How long an answer holds: a miss and an event still encrypted are asked
 * for again sooner, also while a preview shows them; anything else may have
 * been edited or deleted since, so it is asked for again when a preview
 * shows it after a while.
 */
export const eventItemStaleMs = (data: Answer): number => {
  if (data === null) return MISS_STALE_MS;
  if (undecrypted(data)) return UNDECRYPTED_STALE_MS;
  return FOUND_STALE_MS;
};

/** Whether a preview showing this answer asks again by itself when it is stale. */
const eventItemRetries = (data: Answer): boolean => data === null || undecrypted(data);

/**
 * The query for an event of a room as it reads now, by the rules a timeline
 * has for its edits: one request and one cached answer per room and event,
 * however many previews show it.
 */
export const eventItemQuery = (
  account: string,
  roomId: string,
  eventId: string,
  command: (method: 'event.item', params: { roomId: string; eventId: string }) => Promise<EventItem>
) => ({
  queryKey: [account, roomId, eventId, 'event.item'],
  queryFn: (): Promise<EventItem | null> =>
    command('event.item', { roomId, eventId }).catch(() => null),
  staleTime: (query: { state: { data: Answer } }) => eventItemStaleMs(query.state.data),
  refetchInterval: (query: { state: { data: Answer } }) =>
    query.state.data !== undefined && eventItemRetries(query.state.data)
      ? eventItemStaleMs(query.state.data)
      : false,
  gcTime: 60 * 60 * 1000,
});
