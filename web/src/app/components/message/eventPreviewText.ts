import { EventItem } from '../../../backend/protocol.gen';
import { getEventDisplayBody, trimReplyFromBody } from '../../utils/room';

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export type Preview = { sender?: string; body: string; muted: boolean };

const previewOfContent = (sender: string, type: string, content: unknown): Preview => {
  const body = getEventDisplayBody(type, asObject(content) ?? {});
  if (!body) return { sender, body: 'Message', muted: true };
  return { sender, body: trimReplyFromBody(body), muted: false };
};

/** What a one-line preview of an event says, from the event as a timeline shows it now. */
export const previewOfItem = (item: EventItem): Preview => {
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
      return previewOfContent(sender, body.eventType, body.content);
    default:
      return { sender, body: 'Message', muted: true };
  }
};

/**
 * The preview of an event, from the freshest place that has it: the
 * timeline it is shown beside, the room's pinned messages, or else the event
 * read by itself: `undefined` while it loads, `null` when it cannot be had.
 */
export const previewOf = (
  shown: EventItem | undefined,
  pinned: EventItem | undefined,
  loose: EventItem | null | undefined
): Preview => {
  const item = shown ?? pinned ?? loose;
  if (item) return previewOfItem(item);
  return { body: item === null ? 'Message unavailable' : 'Loading message…', muted: true };
};

export type KeptPreview = {
  eventId: string;
  preview: Preview;
};

/**
 * The preview to show now: from the freshest source that has the event, or,
 * while none has it (it left the timeline's window, the pinned list opens
 * again, the event read by itself is on its way), the last preview of the same
 * event. A preview never falls back to loading once it showed the message.
 */
export const keptPreviewOf = (
  last: KeptPreview | undefined,
  eventId: string,
  shown: EventItem | undefined,
  pinned: EventItem | undefined,
  loose: EventItem | null | undefined
): KeptPreview => {
  if (!shown && !pinned && loose === undefined && last?.eventId === eventId) return last;
  const preview = previewOf(shown, pinned, loose);
  const same =
    last?.eventId === eventId &&
    last.preview.sender === preview.sender &&
    last.preview.body === preview.body &&
    last.preview.muted === preview.muted;
  return same ? last : { eventId, preview };
};
