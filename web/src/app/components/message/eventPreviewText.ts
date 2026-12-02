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
    return { sender, body: 'Unable to decrypt message', muted: true };
  const body = getEventDisplayBody(type, content);
  if (!body) return { sender, body: 'Message', muted: true };

  return { sender, body: trimReplyFromBody(body), muted: false };
};
