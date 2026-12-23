// Builders for the values the protocol carries, with invented contents.
// Each default is a complete value of its generated type, so a field the
// protocol gains or renames fails the type check here.

import type {
  EventBody,
  EventItem,
  Member,
  RoomDetails,
  RoomSummary,
  TimelineItem,
  Unread,
} from '../../src/backend/protocol.gen';

// The protocol carries event contents as untyped JSON. These are the shapes
// the harness pages write, so that a fixture with a misspelled field fails
// the type check instead of rendering as nothing.

/** A message's content. */
export type MessageContent = {
  msgtype: string;
  body: string;
  format?: 'org.matrix.custom.html';
  formatted_body?: string;
};

/** An event as the homeserver serves it (`event.raw`). */
export type RawEvent = {
  event_id: string;
  room_id: string;
  sender: string;
  type: string;
  origin_server_ts: number;
  content: MessageContent;
};

/** An image pack, as room state or as the personal pack's account data. */
export type PackContent = {
  pack?: { display_name?: string; avatar_url?: string; usage?: ('emoticon' | 'sticker')[] };
  images: Record<string, { url: string; body?: string }>;
};

/** The packs enabled everywhere (`im.ponies.emote_rooms`). */
export type EmoteRoomsContent = { rooms: Record<string, Record<string, Record<string, never>>> };

/** A room's power levels, as far as the pages set them. */
export type PowerLevelsContent = { users?: Record<string, number>; users_default?: number };

/** A text message's body. */
export const textBody = (
  body: string,
  extra: Partial<Omit<MessageContent, 'msgtype' | 'body'>> = {}
): EventBody => ({
  t: 'message',
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body, ...extra } satisfies MessageContent,
});

/** One event of a timeline. */
export const eventItem = (
  fields: Partial<EventItem> & Pick<EventItem, 'id' | 'sender'>
): TimelineItem => {
  const item: EventItem = {
    ts: 1_700_000_000_000,
    isOwn: false,
    editable: false,
    senderNameAmbiguous: false,
    edited: false,
    previousContents: [],
    canReply: true,
    highlighted: false,
    body: textBody(''),
    reactions: [],
    receipts: [],
    ...fields,
  };
  return { kind: 'event', ...item };
};

export const noUnread = (): Unread => ({
  messages: 0,
  notifications: 0,
  mentions: 0,
  muted: false,
  local: false,
  server: { notifications: 0, highlights: 0 },
  markedUnread: false,
  listed: 0,
  dot: false,
  activity: false,
  provisional: false,
});

/** A joined room as the room list carries it. */
export const roomSummary = (
  fields: Partial<RoomSummary> & Pick<RoomSummary, 'roomId' | 'name'>
): RoomSummary => ({
  membership: 'joined',
  isDirect: false,
  directTargets: [],
  isSpace: false,
  heroes: [],
  joinedCount: 2,
  invitedCount: 0,
  encrypted: false,
  encryptionKnown: true,
  tombstoned: false,
  unread: noUnread(),
  hasActiveCall: false,
  favorite: false,
  lowPriority: false,
  ...fields,
});

/** A room's details, as the `room` stream carries them. */
export const roomDetails = (
  summary: RoomSummary,
  fields: Partial<Omit<RoomDetails, 'summary'>> = {}
): RoomDetails => ({
  summary,
  altAliases: [],
  version: '11',
  creators: [],
  powerLevels: {},
  pinnedEventIds: [],
  membersLoaded: true,
  ...fields,
});

/** A joined member of a room. */
export const member = (fields: Partial<Member> & Pick<Member, 'userId'>): Member => ({
  membership: 'joined',
  nameAmbiguous: false,
  ignored: false,
  ...fields,
});
