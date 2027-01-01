import type { EventItem, TimelineItem } from '../../../../backend/protocol.gen';

/** The message with this event ID in a timeline: looked for from the newest on, where most are. */
export const eventIn = (
  items: ReadonlyArray<TimelineItem>,
  eventId: string | undefined
): EventItem | undefined => {
  if (eventId === undefined) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'event' && item.eventId === eventId) return item;
  }
  return undefined;
};
