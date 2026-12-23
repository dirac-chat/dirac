import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCode } from '../../app/cs-errorcode';
import { KeySymbol } from '../../app/utils/key-symbol';
import { AccountDataEvent } from './accountData';
import {
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
  MATRIX_SPOILER_PROPERTY_NAME,
  MATRIX_SPOILER_REASON_PROPERTY_NAME,
} from './common';
import {
  HistoryVisibility,
  JoinRule,
  MessageEvent,
  RoomType,
  StablePollEnd,
  StablePollStart,
  StateEvent,
} from './room';

// These names are what homeservers and other clients read and write. One that
// changes loses the rooms, messages and settings written under it.

test('room state is read and written under the names of the protocol', () => {
  assert.deepEqual(
    [
      StateEvent.RoomCanonicalAlias,
      StateEvent.RoomCreate,
      StateEvent.RoomJoinRules,
      StateEvent.RoomMember,
      StateEvent.RoomThirdPartyInvite,
      StateEvent.RoomPowerLevels,
      StateEvent.RoomName,
      StateEvent.RoomTopic,
      StateEvent.RoomAvatar,
      StateEvent.RoomPinnedEvents,
      StateEvent.RoomEncryption,
      StateEvent.RoomHistoryVisibility,
      StateEvent.RoomGuestAccess,
      StateEvent.RoomServerAcl,
      StateEvent.RoomTombstone,
      StateEvent.SpaceChild,
      StateEvent.SpaceParent,
      StateEvent.GroupCallMemberPrefix,
      StateEvent.PoniesRoomEmotes,
      StateEvent.PowerLevelTags,
    ],
    [
      'm.room.canonical_alias',
      'm.room.create',
      'm.room.join_rules',
      'm.room.member',
      'm.room.third_party_invite',
      'm.room.power_levels',
      'm.room.name',
      'm.room.topic',
      'm.room.avatar',
      'm.room.pinned_events',
      'm.room.encryption',
      'm.room.history_visibility',
      'm.room.guest_access',
      'm.room.server_acl',
      'm.room.tombstone',
      'm.space.child',
      'm.space.parent',
      'org.matrix.msc3401.call.member',
      'im.ponies.room_emotes',
      'in.cinny.room.power_level_tags',
    ]
  );
});

test('who may join a room and read it is named as the protocol names it', () => {
  assert.deepEqual(
    [
      JoinRule.Invite,
      JoinRule.Knock,
      JoinRule.Restricted,
      JoinRule.Public,
      JoinRule.Private,
      HistoryVisibility.Invited,
      HistoryVisibility.Joined,
      HistoryVisibility.Shared,
      HistoryVisibility.WorldReadable,
    ],
    [
      'invite',
      'knock',
      'restricted',
      'public',
      'private',
      'invited',
      'joined',
      'shared',
      'world_readable',
    ]
  );
});

test('kinds of rooms and messages are named as the protocol names them', () => {
  assert.deepEqual(
    [
      RoomType.Space,
      RoomType.Call,
      MessageEvent.RoomMessage,
      MessageEvent.Sticker,
      MessageEvent.RoomRedaction,
      MessageEvent.Reaction,
      MessageEvent.PollStart,
      MessageEvent.PollEnd,
      StablePollStart,
      StablePollEnd,
    ],
    [
      'm.space',
      'org.matrix.msc3417.call',
      'm.room.message',
      'm.sticker',
      'm.room.redaction',
      'm.reaction',
      'org.matrix.msc3381.poll.start',
      'org.matrix.msc3381.poll.end',
      'm.poll.start',
      'm.poll.end',
    ]
  );
});

test('what an account keeps on its homeserver stays where it is', () => {
  assert.deepEqual(
    [
      AccountDataEvent.PushRules,
      AccountDataEvent.Direct,
      AccountDataEvent.CinnySpaces,
      AccountDataEvent.DiracPinnedRooms,
      AccountDataEvent.DiracPinnedSpaces,
      AccountDataEvent.DiracHiddenMedia,
      AccountDataEvent.DiracRoomNotifications,
      AccountDataEvent.PoniesUserEmotes,
      AccountDataEvent.PoniesEmoteRooms,
    ],
    [
      'm.push_rules',
      'm.direct',
      'in.cinny.spaces',
      'chat.dirac.pinned_rooms',
      'chat.dirac.pinned_spaces',
      'chat.dirac.hidden_media',
      'chat.dirac.room_notifications',
      'im.ponies.user_emotes',
      'im.ponies.emote_rooms',
    ]
  );
});

test("a picture's blurred stand-in, movement and spoiler are found where clients put them", () => {
  assert.equal(MATRIX_BLUR_HASH_PROPERTY_NAME, 'xyz.amorgan.blurhash');
  assert.equal(MATRIX_IMAGE_ANIMATED_PROPERTY_NAME, 'page.codeberg.everypizza.animated');
  assert.equal(MATRIX_SPOILER_PROPERTY_NAME, 'page.codeberg.everypizza.msc4193.spoiler');
  assert.equal(
    MATRIX_SPOILER_REASON_PROPERTY_NAME,
    'page.codeberg.everypizza.msc4193.spoiler.reason'
  );
});

test("an error's code is the homeserver's own", () => {
  const codes = [
    ErrorCode.M_FORBIDDEN,
    ErrorCode.M_NOT_FOUND,
    ErrorCode.M_LIMIT_EXCEEDED,
    ErrorCode.M_UNRECOGNIZED,
    ErrorCode.M_USER_DEACTIVATED,
    ErrorCode.M_USER_IN_USE,
    ErrorCode.M_INVALID_USERNAME,
    ErrorCode.M_WEAK_PASSWORD,
    ErrorCode.M_PASSWORD_TOO_SHORT,
    ErrorCode.M_EXCLUSIVE,
  ];
  assert.deepEqual(codes, [
    'M_FORBIDDEN',
    'M_NOT_FOUND',
    'M_LIMIT_EXCEEDED',
    'M_UNRECOGNIZED',
    'M_USER_DEACTIVATED',
    'M_USER_IN_USE',
    'M_INVALID_USERNAME',
    'M_WEAK_PASSWORD',
    'M_PASSWORD_TOO_SHORT',
    'M_EXCLUSIVE',
  ]);
});

test('the keys of a Mac are shown by their signs', () => {
  assert.equal(KeySymbol.Command, '\u2318');
  assert.equal(KeySymbol.Hyper, '\u2726');
});
