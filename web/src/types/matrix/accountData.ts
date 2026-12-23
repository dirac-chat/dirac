/**
 * Where an account keeps things on its homeserver. What was saved under a
 * name is lost to the app when the name changes.
 */
export enum AccountDataEvent {
  PushRules = 'm.push_rules',
  Direct = 'm.direct',

  // Shared with other clients
  CinnySpaces = 'in.cinny.spaces',
  PoniesUserEmotes = 'im.ponies.user_emotes',
  PoniesEmoteRooms = 'im.ponies.emote_rooms',

  DiracPinnedRooms = 'chat.dirac.pinned_rooms',
  DiracPinnedSpaces = 'chat.dirac.pinned_spaces',
  DiracHiddenMedia = 'chat.dirac.hidden_media',
  DiracRoomNotifications = 'chat.dirac.room_notifications',
}

/** The rooms of the direct chats with each person, by user ID. */
export type MDirectContent = Record<string, string[]>;

export type DiracPinnedRoomsContent = {
  room_ids?: string[];
};

export type DiracPinnedSpacesContent = {
  room_ids?: string[];
};

export type DiracHiddenMediaContent = {
  /** People whose pictures and videos are blurred until asked for. */
  user_ids?: string[];
  /** Rooms that load no media by themselves. */
  room_ids?: string[];
};

/**
 * What one room does otherwise than the account's defaults. The levels are
 * plain texts, since a newer version may write ones this one does not know.
 * A muted room is not among these: that is a push rule.
 */
export type DiracRoomNotificationOverrideContent = {
  regular?: string;
  special?: string;
  /** Only ever `true`, or missing. */
  suppress_at_room?: boolean;
};

export type DiracRoomNotificationsContent = {
  /** By room ID; a room that is missing follows the defaults. */
  rooms?: Record<string, DiracRoomNotificationOverrideContent>;
};
