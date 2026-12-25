import { EventItem } from '../../../backend/protocol.gen';
import { getEventDisplayBody, trimReplyFromBody } from '../../utils/room';

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * What a one-line preview of an event says, from the event as the homeserver
 * has it (decrypted where this device can): `undefined` while it loads,
 * `null` when it cannot be had.
 */
export const previewOfRawEvent = (
  event: unknown
): { sender?: string; body: string; muted: boolean } => {
  if (event === undefined) return { body: 'Loading message…', muted: true };
  const raw = asObject(event);
  if (!raw) return { body: 'Message unavailable', muted: true };

  const sender = typeof raw.sender === 'string' ? raw.sender : undefined;
  const unsigned = asObject(raw.unsigned);
  if (unsigned?.redacted_because) return { sender, body: 'Message deleted', muted: true };

  // The latest edit, when the homeserver bundled it with the event.
  const replacement = asObject(asObject(unsigned?.['m.relations'])?.['m.replace']);
  const content =
    asObject(asObject(replacement?.content)?.['m.new_content']) ?? asObject(raw.content) ?? {};
  const type = typeof raw.type === 'string' ? raw.type : '';
  // Still encrypted: this device has no key for it.
  if (type === 'm.room.encrypted')
    return { sender, body: 'This message couldn’t be decrypted.', muted: true };
  const body = getEventDisplayBody(type, content);
  if (!body) return { sender, body: 'Message', muted: true };

  return { sender, body: trimReplyFromBody(body), muted: false };
};

/** What a one-line preview of an event says, from the event as a timeline shows it now. */
export const previewOfItem = (
  item: EventItem
): { sender?: string; body: string; muted: boolean } => {
  const { body, sender } = item;
  switch (body.t) {
    case 'redacted':
      return { sender, body: 'Message deleted', muted: true };
    case 'utd':
      return { sender, body: 'This message couldn’t be decrypted.', muted: true };
    case 'message':
    case 'sticker':
    case 'poll':
    case 'pollEnd':
    case 'other':
      return previewOfRawEvent({ type: body.eventType, sender, content: body.content });
    default:
      return { sender, body: 'Message', muted: true };
  }
};

/**
 * The preview of an event, from the freshest place that has it: the
 * timeline it is shown beside, the room's pinned messages, or else the event
 * as the homeserver had it.
 */
export const previewOf = (
  shown: EventItem | undefined,
  pinned: EventItem | undefined,
  raw: unknown
): { sender?: string; body: string; muted: boolean } => {
  const item = shown ?? pinned;
  return item ? previewOfItem(item) : previewOfRawEvent(raw);
};

export type KeptPreview = {
  eventId: string;
  preview: { sender?: string; body: string; muted: boolean };
};

/**
 * The preview to show now: from the freshest source that has the event, or,
 * while none has it (it left the timeline's window, the pinned list opens
 * again, the homeserver's copy is on its way), the last preview of the same
 * event. A preview never falls back to loading once it showed the message.
 */
export const keptPreviewOf = (
  last: KeptPreview | undefined,
  eventId: string,
  shown: EventItem | undefined,
  pinned: EventItem | undefined,
  raw: unknown
): KeptPreview => {
  if (!shown && !pinned && raw === undefined && last?.eventId === eventId) return last;
  const preview = previewOf(shown, pinned, raw);
  const same =
    last?.eventId === eventId &&
    last.preview.sender === preview.sender &&
    last.preview.body === preview.body &&
    last.preview.muted === preview.muted;
  return same ? last : { eventId, preview };
};
