import type { StoredMessage } from './types';

/** An event as a search returns it: the raw event with the room it is in. */
export type SearchEvent = {
  event_id: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  content: Record<string, any>;
  unsigned?: {
    redacted_because?: { content?: { reason?: string } };
    [key: string]: unknown;
  };
};

function parseJsonRecord(json: string): Record<string, unknown> {
  try {
    const value = JSON.parse(json) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // ignore malformed content
  }
  return {};
}

export function storedMessageToEventWithRoomId(msg: StoredMessage): SearchEvent {
  const content = parseJsonRecord(msg.effective_content_json);

  if (msg.thread_root_id || msg.reply_to_event_id || msg.relation_type) {
    const existingRelatesTo =
      content['m.relates_to'] && typeof content['m.relates_to'] === 'object' && !Array.isArray(content['m.relates_to'])
        ? (content['m.relates_to'] as Record<string, unknown>)
        : {};

    const relatesTo: Record<string, unknown> = { ...existingRelatesTo };
    if (msg.relation_type && msg.thread_root_id) {
      relatesTo.rel_type = msg.relation_type;
      relatesTo.event_id = msg.thread_root_id;
    }
    if (msg.reply_to_event_id) {
      relatesTo['m.in_reply_to'] = { event_id: msg.reply_to_event_id };
    }
    content['m.relates_to'] = relatesTo;
  }

  return {
    event_id: msg.event_id,
    room_id: msg.room_id,
    sender: msg.sender,
    origin_server_ts: msg.origin_server_ts,
    type: msg.type,
    content,
    unsigned: {},
  };
}
