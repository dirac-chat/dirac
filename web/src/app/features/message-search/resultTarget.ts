import type { SearchEvent } from './searchIndex';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

const idIn = (value: unknown): string | undefined => {
  const id = asRecord(value)?.event_id;
  return typeof id === 'string' ? id : undefined;
};

/** What a message relates to, by the content of any copy of it. */
type Told = Pick<SearchEvent, 'event_id'> & {
  content?: unknown;
  unsigned?: Record<string, unknown>;
};

const relationOf = (event: Told) => asRecord(asRecord(event.content)?.['m.relates_to']);

/** The first message of the thread a message is in, or starts. */
export const threadOf = (event: Told): string | undefined => {
  const relation = relationOf(event);
  if (relation?.rel_type === 'm.thread') return idIn(relation);
  return asRecord(event.unsigned?.['m.relations'])?.['m.thread'] ? event.event_id : undefined;
};

/**
 * Opens a message in its room, or in its thread where that is known. `asItSays`:
 * in the thread that the message itself tells of once the room has read it.
 */
export type OpenMessage = (
  roomId: string,
  eventId: string,
  threadRootId?: string,
  asItSays?: boolean
) => void;

export type ResultTarget = {
  /** The message itself, also where an edit of it was found. */
  eventId: string;
  threadRootId?: string;
  /** Found was an edit, which does not say what thread its message is in. */
  ofEdit: boolean;
};

/** Where a result leads. */
export const resultTarget = (event: Told): ResultTarget => {
  const relation = relationOf(event);
  const edited = relation?.rel_type === 'm.replace' ? idIn(relation) : undefined;
  return edited === undefined
    ? { eventId: event.event_id, threadRootId: threadOf(event), ofEdit: false }
    : { eventId: edited, ofEdit: true };
};

/** The message a result answers, and the thread they are in; not what only stands in for a thread. */
export const quotedBy = (event: Told): { eventId: string; threadRootId?: string } | undefined => {
  const relation = relationOf(event);
  const eventId = idIn(relation?.['m.in_reply_to']);
  if (eventId === undefined) return undefined;
  if (relation?.rel_type !== 'm.thread') return { eventId };
  return relation.is_falling_back === true ? undefined : { eventId, threadRootId: idIn(relation) };
};
