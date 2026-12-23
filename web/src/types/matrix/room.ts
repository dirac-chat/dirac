import type { IImageInfo } from './common';

/** Who may join a room, as `m.room.join_rules` names it. */
export enum JoinRule {
  Public = 'public',
  Knock = 'knock',
  Invite = 'invite',
  Restricted = 'restricted',
  Private = 'private',
}

/** Who may read a room's earlier messages. */
export enum HistoryVisibility {
  WorldReadable = 'world_readable',
  Shared = 'shared',
  Invited = 'invited',
  Joined = 'joined',
}

/** The types of the state events the app reads or writes. */
export enum StateEvent {
  // What a room is
  RoomCreate = 'm.room.create',
  RoomName = 'm.room.name',
  RoomTopic = 'm.room.topic',
  RoomAvatar = 'm.room.avatar',
  RoomCanonicalAlias = 'm.room.canonical_alias',
  RoomPinnedEvents = 'm.room.pinned_events',
  RoomEncryption = 'm.room.encryption',
  RoomTombstone = 'm.room.tombstone',

  // Who is in it, and what they may do
  RoomMember = 'm.room.member',
  RoomThirdPartyInvite = 'm.room.third_party_invite',
  RoomPowerLevels = 'm.room.power_levels',
  RoomJoinRules = 'm.room.join_rules',
  RoomHistoryVisibility = 'm.room.history_visibility',
  RoomGuestAccess = 'm.room.guest_access',
  RoomServerAcl = 'm.room.server_acl',
  /** One for each device in a call. */
  GroupCallMemberPrefix = 'org.matrix.msc3401.call.member',

  // Spaces
  SpaceChild = 'm.space.child',
  SpaceParent = 'm.space.parent',

  // What other clients share with us
  PoniesRoomEmotes = 'im.ponies.room_emotes',
  PowerLevelTags = 'in.cinny.room.power_level_tags',
}

/** The types of the events a timeline holds. */
export enum MessageEvent {
  RoomMessage = 'm.room.message',
  Sticker = 'm.sticker',
  Reaction = 'm.reaction',
  RoomRedaction = 'm.room.redaction',
  PollStart = 'org.matrix.msc3381.poll.start',
  PollEnd = 'org.matrix.msc3381.poll.end',
}

/** Polls by the names they got when they became part of the protocol. */
export const StablePollStart = 'm.poll.start';
export const StablePollEnd = 'm.poll.end';

/** The `type` of `m.room.create`; an ordinary room has none. */
export enum RoomType {
  Space = 'm.space',
  Call = 'org.matrix.msc3417.call',
}

export type IRoomCreateContent = {
  room_version: string;
  type?: string;
  creator?: string;
  additional_creators?: string[];
  predecessor?: { room_id: string; event_id?: string };
  'm.federate'?: boolean;
};

export type MSpaceChildContent = {
  via: string[];
  order?: string;
  suggested?: boolean;
};

/** The spaces that list a room, by the room. */
export type RoomToParents = Map<string, Set<string>>;

export type UnreadInfo = {
  roomId: string;
  total: number;
  highlight: number;
};

export type Unread = {
  total: number;
  highlight: number;
  /** How many of both are invites. */
  invites?: number;
  /** For a space: the rooms in it that are unread. */
  from: Set<string> | null;
  /** Shown in the room's own row only, not in what lies around it. */
  local?: boolean;
};

export type RoomToUnread = Map<string, Unread>;

export type MemberPowerTagIcon = {
  /** An emoji, or the address of a picture. */
  key?: string;
  info?: IImageInfo;
};

/** The name, color and icon a room gives a power level. */
export type MemberPowerTag = {
  name: string;
  color?: string;
  icon?: MemberPowerTagIcon;
};
