export enum AccountDataEvent {
  PushRules = 'm.push_rules',
  Direct = 'm.direct',
  IgnoredUserList = 'm.ignored_user_list',

  CinnySpaces = 'in.cinny.spaces',

  DiracPinnedRooms = 'chat.dirac.pinned_rooms',
  DiracPinnedSpaces = 'chat.dirac.pinned_spaces',
  DiracHiddenMedia = 'chat.dirac.hidden_media',
  DiracRoomNotifications = 'chat.dirac.room_notifications',

  ElementRecentEmoji = 'io.element.recent_emoji',

  PoniesUserEmotes = 'im.ponies.user_emotes',
  PoniesEmoteRooms = 'im.ponies.emote_rooms',

  SecretStorageDefaultKey = 'm.secret_storage.default_key',

  CrossSigningMaster = 'm.cross_signing.master',
  CrossSigningSelf = 'm.cross_signing.self',
  CrossSigningUser = 'm.cross_signing.user',
  MegolmBackupV1 = 'm.megolm_backup.v1',
}

export type MDirectContent = Record<string, string[]>;

export type DiracPinnedRoomsContent = {
  room_ids?: string[];
};

export type DiracPinnedSpacesContent = {
  // The spaces kept on the rail while the account's group is collapsed.
  room_ids?: string[];
};

export type DiracHiddenMediaContent = {
  // Senders whose media renders blurred by default (per-user media filter).
  user_ids?: string[];
  // Rooms where media is not auto-loaded at all (per-room auto-load switch).
  room_ids?: string[];
};

// One room's dirac-only notification overrides, snake_case on the wire to
// match `user_ids` / `room_ids`. `Mute Room` is deliberately absent: it travels
// as the standard Matrix override push rule instead, so there is exactly one
// source of truth for mute and no way for the two channels to disagree.
export type DiracRoomNotificationOverrideContent = {
  // RegularNotificationLevel, unvalidated: an unknown level from a newer
  // client is sanitized back to "Default" on adopt rather than trusted here.
  regular?: string;
  // SpecialNotificationLevel, same.
  special?: string;
  // Only ever `true`; omitted when off.
  suppress_at_room?: boolean;
};

export type DiracRoomNotificationsContent = {
  // Keyed by room ID. An absent room means every control is "Default".
  rooms?: Record<string, DiracRoomNotificationOverrideContent>;
};

export type SecretStorageDefaultKeyContent = {
  key: string;
};

export type SecretStoragePassphraseContent = {
  algorithm: string;
  salt: string;
  iterations: number;
  bits?: number;
};

export type SecretStorageKeyContent = {
  name?: string;
  algorithm: string;
  iv?: string;
  mac?: string;
  passphrase?: SecretStoragePassphraseContent;
};

export type SecretContent = {
  iv: string;
  ciphertext: string;
  mac: string;
};

export type SecretAccountData = {
  encrypted: Record<string, SecretContent>;
};
