import React, { ReactNode } from 'react';
import { IconSrc, Icons } from 'folds';
import {
  IRoomCreateContent,
  MessageEvent,
  RoomType,
  StablePollEnd,
  StablePollStart,
  StateEvent,
} from '../../../types/matrix/room';
import { readPowerLevel } from '../../hooks/usePowerLevels';
import { nameInWords } from '../../utils/nameInWords';

export type ParsedStateEventResult = {
  icon: IconSrc;
  /** Single sentence describing what happened, in the room's own words. */
  body: ReactNode;
  /** Supporting detail. A plain string is rendered as muted text, a node as-is. */
  details?: ReactNode;
  hide?: boolean;
};

/** A state event, reduced to what describing it takes. */
export type StateEventLike = {
  type: string;
  stateKey: string;
  sender: string;
  content: Record<string, unknown>;
  /** The state this event replaced; empty when there was none. */
  prevContent: Record<string, unknown>;
};

export type StateEventParser = (event: StateEventLike) => ParsedStateEventResult | null;

/** What the parser needs to know about the room the events are from. */
export type StateEventParserContext = {
  /** What a user is called in the room. */
  memberName(userId: string): string;
  /** What a room the account knows is called; `undefined` for other rooms. */
  roomName(roomId: string): string | undefined;
  /** What the room calls a power level. */
  powerName(power: number): string;
  /** Shows the named events, for pins. */
  renderEvents?(eventIds: string[]): ReactNode;
};

type IPowerLevelsContent = {
  users_default?: number;
  state_default?: number;
  events_default?: number;
  invite?: number;
  redact?: number;
  kick?: number;
  ban?: number;
  events?: Record<string, number>;
  users?: Record<string, number>;
  notifications?: Record<string, number>;
};

type JoinRulesContent = {
  join_rule?: string;
  allow?: Array<{ type?: string; room_id?: string }>;
};

type SessionMembershipContent = {
  application?: string;
  call_id?: string;
  device_id?: string;
  scope?: 'm.room' | 'm.user' | string;
  expires?: number;
  created_ts?: number;
  membershipID?: string;
  ['m.call.intent']?: string;
};

/** Call membership event types: unstable MSC3401 plus the stable MSC4143 name. */
const CALL_MEMBER_TYPES = [StateEvent.GroupCallMemberPrefix, 'm.call.member', 'm.rtc.member'];

/** Widget state events. Element's legacy type plus the MSC2764 name. */
const WIDGET_TYPES = ['im.vector.modular.widgets', 'm.widget'];

const hasOwnKey = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const getObjectContent = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const getContentKeys = (content: object): string[] => Object.keys(content);

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const getUniqueChangedKeys = (
  nextContent: Record<string, unknown>,
  prevContent: Record<string, unknown>
): string[] => {
  const keys = new Set([...Object.keys(nextContent), ...Object.keys(prevContent)]);
  return Array.from(keys).filter((key) => nextContent[key] !== prevContent[key]);
};

/** "A", "A and B", "A, B and C", "A, B and 4 others" */
const joinList = (items: string[], max = 3): string => {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];

  const shown = items.slice(0, max);
  const hidden = items.length - shown.length;
  if (hidden > 0) return `${shown.join(', ')} and ${hidden} more`;

  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
};

const pluralize = (count: number, singular: string, plural?: string): string =>
  `${count} ${count === 1 ? singular : plural ?? `${singular}s`}`;

const diffLists = (next: string[], prev: string[]) => ({
  added: next.filter((item) => !prev.includes(item)),
  removed: prev.filter((item) => !next.includes(item)),
});

/**
 * Turn an event type into something readable for events we have no copy for.
 * `m.room.pinned_events` -> `Pinned events`, `com.example.thing` -> `Thing`.
 */
export const humanizeEventType = (eventType: string): string => {
  const trimmed = eventType
    .replace(/^m\.room\./, '')
    .replace(/^m\./, '')
    .replace(/^org\.matrix\.msc\d+\./, '')
    .replace(/^im\.vector\.modular\./, '')
    .replace(/^im\.ponies\./, '')
    .replace(/^in\.cinny\./, '');

  const words = trimmed.split(/[._]/).filter(Boolean);
  if (words.length === 0) return eventType;

  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
};

const getJoinRuleLabel = (joinRule?: string): string | undefined => {
  if (joinRule === 'public') return 'public';
  if (joinRule === 'invite') return 'invite only';
  if (joinRule === 'knock') return 'knock';
  if (joinRule === 'restricted') return 'restricted';
  if (joinRule === 'knock_restricted') return 'restricted with knock';
  if (joinRule === 'private') return 'private';
  return joinRule;
};

const getHistoryVisibilityLabel = (visibility?: string): string | undefined => {
  if (visibility === 'world_readable') return 'anyone';
  if (visibility === 'shared') return 'joined members';
  if (visibility === 'joined') return 'joined members only';
  if (visibility === 'invited') return 'invited members only';
  return visibility;
};

const getCallIntentLabel = (intent?: string): string | undefined => {
  if (intent === 'm.voice') return 'voice call';
  if (intent === 'm.video') return 'video call';
  if (intent === 'm.prompt') return 'prompt call';
  return intent;
};

const getCallScopeLabel = (scope?: string): string | undefined => {
  if (scope === 'm.room') return 'room call';
  if (scope === 'm.user') return 'breakout call';
  return scope;
};

const getCallMembershipDetails = (content: SessionMembershipContent): string | undefined => {
  const details = [
    getCallIntentLabel(content['m.call.intent']),
    getCallScopeLabel(content.scope),
    typeof content.device_id === 'string' ? `device ${content.device_id}` : undefined,
  ].filter(Boolean);

  if (details.length === 0) return undefined;
  return details.join(' | ');
};

const isCallMembershipRefresh = (
  content: SessionMembershipContent,
  prevContent: SessionMembershipContent
): boolean => {
  const relevantKeys = ['application', 'call_id', 'device_id', 'scope', 'm.call.intent'];

  return relevantKeys.every((key) => {
    const nextValue = hasOwnKey(content, key)
      ? content[key as keyof SessionMembershipContent]
      : undefined;
    const prevValue = hasOwnKey(prevContent, key)
      ? prevContent[key as keyof SessionMembershipContent]
      : undefined;

    return nextValue === prevValue;
  });
};

/* -------------------------------------------------------------------------- */
/*                                power levels                                */
/* -------------------------------------------------------------------------- */

const POWER_ACTION_LABELS: Record<string, string> = {
  ban: 'Ban members',
  kick: 'Remove members',
  invite: 'Invite members',
  redact: 'Delete messages',
  events_default: 'Send messages',
  state_default: 'Change room settings',
  users_default: 'Default member role',
};

const POWER_EVENT_LABELS: Record<string, string> = {
  'm.room.message': 'Send messages',
  'm.room.encrypted': 'Send messages',
  'm.reaction': 'Send reactions',
  'm.sticker': 'Send stickers',
  'm.room.redaction': 'Delete own messages',
  'm.room.name': 'Change room name',
  'm.room.topic': 'Change room topic',
  'm.room.avatar': 'Change room avatar',
  'm.room.pinned_events': 'Pin messages',
  'm.room.canonical_alias': 'Publish addresses',
  'm.room.power_levels': 'Change permissions',
  'm.room.history_visibility': 'Change history visibility',
  'm.room.join_rules': 'Change room access',
  'm.room.guest_access': 'Change guest access',
  'm.room.encryption': 'Enable encryption',
  'm.room.tombstone': 'Upgrade room',
  'm.room.server_acl': 'Change server access',
  'm.space.child': 'Manage space rooms',
  'm.space.parent': 'Manage parent spaces',
  'im.ponies.room_emotes': 'Manage emojis & stickers',
  'im.vector.modular.widgets': 'Manage widgets',
  'in.cinny.room.power_level_tags': 'Edit power levels',
  [StateEvent.GroupCallMemberPrefix]: 'Join calls',
};

// The types that are sent as messages, of those the app knows.
const MESSAGE_TYPES: readonly string[] = [
  ...Object.values(MessageEvent),
  StablePollStart,
  StablePollEnd,
  'm.room.encrypted',
];

/** Whether a type is one of a room's state, as far as its name tells. */
const isStateType = (type: string): boolean =>
  !MESSAGE_TYPES.includes(type) &&
  (type in POWER_EVENT_LABELS || /^m\.(room|space|policy)\./.test(type));

/** What each action takes; a level that is left out has its default from the specification. */
const POWER_ACTION_READERS: Record<string, (content: IPowerLevelsContent) => number> = {
  ban: (content) => readPowerLevel.action(content, 'ban'),
  kick: (content) => readPowerLevel.action(content, 'kick'),
  invite: (content) => readPowerLevel.action(content, 'invite'),
  redact: (content) => readPowerLevel.action(content, 'redact'),
  events_default: (content) => readPowerLevel.event(content, undefined),
  state_default: (content) => readPowerLevel.state(content, undefined),
  users_default: (content) => readPowerLevel.user(content, undefined),
};

/** The level sending a type takes: its own, else the one for messages or for state. */
const getEventPower = (content: IPowerLevelsContent, type: string): number =>
  isStateType(type) ? readPowerLevel.state(content, type) : readPowerLevel.event(content, type);

const DESCRIBED_KEYS = [...Object.keys(POWER_ACTION_LABELS), 'events', 'users', 'notifications'];

/** Whether anything differs that no line here is about. */
const changedElsewhere = (
  content: Record<string, unknown>,
  prevContent: Record<string, unknown>
): boolean =>
  Object.keys({ ...content, ...prevContent }).some(
    (key) =>
      !DESCRIBED_KEYS.includes(key) &&
      JSON.stringify(content[key]) !== JSON.stringify(prevContent[key])
  );

type UserPowerChange = { userId: string; from: number; to: number };
type SettingPowerChange = { label: string; from: number; to: number };

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' ? value : fallback;

const getUserPower = (content: IPowerLevelsContent, userId: string): number =>
  numberOr(content.users?.[userId], numberOr(content.users_default, 0));

const getUserPowerChanges = (
  content: IPowerLevelsContent,
  prevContent: IPowerLevelsContent
): UserPowerChange[] => {
  const userIds = new Set([
    ...Object.keys(content.users ?? {}),
    ...Object.keys(prevContent.users ?? {}),
  ]);

  return Array.from(userIds).reduce<UserPowerChange[]>((changes, userId) => {
    const to = getUserPower(content, userId);
    const from = getUserPower(prevContent, userId);
    if (to !== from) changes.push({ userId, from, to });
    return changes;
  }, []);
};

const getSettingPowerChanges = (
  content: IPowerLevelsContent,
  prevContent: IPowerLevelsContent
): SettingPowerChange[] => {
  const changes: SettingPowerChange[] = [];

  const add = (label: string, from: number, to: number) => {
    if (from !== to) changes.push({ label, from, to });
  };

  Object.entries(POWER_ACTION_READERS).forEach(([key, read]) =>
    add(POWER_ACTION_LABELS[key], read(prevContent), read(content))
  );

  Object.keys({ ...content.events, ...prevContent.events }).forEach((type) =>
    add(
      POWER_EVENT_LABELS[type] ?? humanizeEventType(type),
      getEventPower(prevContent, type),
      getEventPower(content, type)
    )
  );

  const notifications = getObjectContent(content.notifications);
  const prevNotifications = getObjectContent(prevContent.notifications);
  Object.keys({ ...notifications, ...prevNotifications }).forEach((key) =>
    // The specification names a default for `room` alone; others are taken alike.
    add(
      key === 'room' ? 'Ping @room' : `Notify ${key}`,
      numberOr(prevNotifications[key], 50),
      numberOr(notifications[key], 50)
    )
  );

  return changes;
};

/* -------------------------------------------------------------------------- */

export const makeStateEventParser = (context: StateEventParserContext): StateEventParser => {
  const { powerName } = context;
  const getDisplayName = (userId?: string): string =>
    userId ? context.memberName(userId) : 'Someone';
  const getRoomName = (roomId: string): string => context.roomName(roomId) ?? roomId;

  const parseStateEvent: StateEventParser = (mEvent) => {
    const senderName = getDisplayName(mEvent.sender);

    if (mEvent.type === StateEvent.RoomCreate) {
      const content = mEvent.content as IRoomCreateContent;
      const isSpace = content.type === RoomType.Space;
      const isCall = content.type === RoomType.Call;

      let created = ' created the room';
      if (isSpace) created = ' created the space';
      if (isCall) created = ' created this call room';

      const details = [
        content.predecessor?.room_id ? 'Upgraded from an older room' : undefined,
        typeof content.room_version === 'string'
          ? `Room version ${content.room_version}`
          : undefined,
        content['m.federate'] === false ? 'Federation disabled' : undefined,
      ].filter(Boolean);

      return {
        icon: isSpace ? Icons.Space : Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {created}
          </>
        ),
        details: details.length > 0 ? details.join(' | ') : undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomName) {
      const content = mEvent.content as { name?: string };
      const prevContent = mEvent.prevContent as { name?: string };
      const name = asString(content.name);
      const prevName = asString(prevContent.name);
      let action = ' removed the room name';
      if (name) action = prevName ? ' changed the room name' : ' set the room name';

      return {
        icon: Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details:
          name && prevName
            ? `${nameInWords(prevName)} → ${nameInWords(name)}`
            : name || prevName || undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomTopic) {
      const content = mEvent.content as { topic?: string };
      const prevContent = mEvent.prevContent as { topic?: string };
      const topic = asString(content.topic);
      const prevTopic = asString(prevContent.topic);
      let action = ' removed the room topic';
      if (topic) action = prevTopic ? ' changed the room topic' : ' set the room topic';

      return {
        icon: Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details: topic || prevTopic || undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomAvatar) {
      const content = mEvent.content as { url?: string };
      const prevContent = mEvent.prevContent as { url?: string };
      const hasAvatar = typeof content.url === 'string';
      const hadAvatar = typeof prevContent.url === 'string';
      let action = ' removed the room avatar';
      if (hasAvatar) action = hadAvatar ? ' changed the room avatar' : ' set the room avatar';

      return {
        icon: Icons.Photo,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
      };
    }

    if (mEvent.type === StateEvent.RoomPinnedEvents) {
      const pinned = asStringArray(mEvent.content.pinned);
      const prevPinned = asStringArray(getObjectContent(mEvent.prevContent).pinned);
      const { added, removed } = diffLists(pinned, prevPinned);

      if (added.length === 0 && removed.length === 0) {
        if (pinned.length === 0) return { icon: Icons.Pin, body: null, hide: true };

        return {
          icon: Icons.Pin,
          body: (
            <>
              <b>{senderName}</b>
              {' reordered the pinned messages'}
            </>
          ),
          details: `${pluralize(pinned.length, 'message')} pinned`,
        };
      }

      let action: string;
      if (added.length > 0 && removed.length > 0) action = ' changed the pinned messages';
      else if (added.length > 0)
        action = added.length === 1 ? ' pinned a message' : ` pinned ${added.length} messages`;
      else if (pinned.length === 0 && removed.length > 1) action = ' unpinned all messages';
      else
        action =
          removed.length === 1 ? ' unpinned a message' : ` unpinned ${removed.length} messages`;

      return {
        icon: Icons.Pin,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details: context.renderEvents?.(added.length > 0 ? added : removed),
      };
    }

    if (mEvent.type === StateEvent.RoomPowerLevels) {
      const content = mEvent.content as IPowerLevelsContent;
      const prevContent = mEvent.prevContent as IPowerLevelsContent;

      if (getContentKeys(getObjectContent(prevContent)).length === 0) {
        return {
          icon: Icons.Lock,
          body: (
            <>
              <b>{senderName}</b>
              {' set up the room permissions'}
            </>
          ),
          details: `Everyone joins as ${powerName(numberOr(content.users_default, 0))}`,
        };
      }

      const userChanges = getUserPowerChanges(content, prevContent);
      const settingChanges = getSettingPowerChanges(content, prevContent);

      const nothing = userChanges.length === 0 && settingChanges.length === 0;
      if (nothing && !changedElsewhere({ ...content }, { ...prevContent })) {
        // Only written down differently, such as its defaults for the first time.
        return { icon: Icons.Lock, body: null, hide: true };
      }

      if (userChanges.length === 1 && settingChanges.length === 0) {
        const [change] = userChanges;
        const memberName = getDisplayName(change.userId);
        const promoted = change.to > change.from;

        return {
          icon: Icons.Power,
          body: (
            <>
              <b>{senderName}</b>
              {promoted ? ' promoted ' : ' demoted '}
              <b>{memberName}</b>
              {' to '}
              <b>{powerName(change.to)}</b>
            </>
          ),
          details: `${nameInWords(powerName(change.from))} → ${nameInWords(powerName(change.to))}`,
        };
      }

      const memberLines = userChanges.map(
        (change) =>
          `${nameInWords(getDisplayName(change.userId))} → ${nameInWords(powerName(change.to))}`
      );
      const settingLines = settingChanges.map(
        (change) =>
          `${change.label}: ${nameInWords(powerName(change.from))} → ${nameInWords(
            powerName(change.to)
          )}`
      );

      let action = ' updated room permissions';
      if (userChanges.length > 0 && settingChanges.length > 0)
        action = ' updated room permissions and member roles';
      else if (userChanges.length > 0)
        action = ` updated ${pluralize(userChanges.length, 'member role')}`;

      const lines = [...memberLines, ...settingLines];

      return {
        icon: Icons.Lock,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details: lines.length > 0 ? joinList(lines) : undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomJoinRules) {
      const content = mEvent.content as JoinRulesContent;
      const joinRule = getJoinRuleLabel(content.join_rule);

      const allowedSpaces = (Array.isArray(content.allow) ? content.allow : [])
        .map((allow) => (typeof allow?.room_id === 'string' ? allow.room_id : undefined))
        .filter((roomId): roomId is string => !!roomId)
        .map((roomId) => getRoomName(roomId));

      let details = joinRule ? `Now ${joinRule}` : undefined;
      if (allowedSpaces.length > 0) details = `Open to members of ${joinList(allowedSpaces)}`;

      return {
        icon: content.join_rule === 'public' ? Icons.Globe : Icons.HashLock,
        body: (
          <>
            <b>{senderName}</b>
            {' changed room access'}
          </>
        ),
        details,
      };
    }

    if (mEvent.type === StateEvent.RoomCanonicalAlias) {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const alias = asString(content.alias);
      const prevAlias = asString(prevContent.alias);
      const { added, removed } = diffLists(
        asStringArray(content.alt_aliases),
        asStringArray(prevContent.alt_aliases)
      );

      if (alias !== prevAlias) {
        let action = ' removed the main address';
        if (alias) action = prevAlias ? ' changed the main address' : ' set the main address';

        return {
          icon: Icons.Link,
          body: (
            <>
              <b>{senderName}</b>
              {action}
            </>
          ),
          details: alias ?? prevAlias,
        };
      }

      const details = [
        added.length > 0 ? `Added ${joinList(added)}` : undefined,
        removed.length > 0 ? `Removed ${joinList(removed)}` : undefined,
      ].filter(Boolean);

      return {
        icon: Icons.Link,
        body: (
          <>
            <b>{senderName}</b>
            {' updated the room addresses'}
          </>
        ),
        details: details.length > 0 ? details.join(' | ') : undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomHistoryVisibility) {
      const content = mEvent.content as { history_visibility?: string };
      const visibility = getHistoryVisibilityLabel(content.history_visibility);

      return {
        icon: Icons.Eye,
        body: (
          <>
            <b>{senderName}</b>
            {' changed history visibility'}
          </>
        ),
        details: visibility ? `Visible to ${visibility}` : undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomGuestAccess) {
      const content = mEvent.content as { guest_access?: string };

      return {
        icon: Icons.User,
        body: (
          <>
            <b>{senderName}</b>
            {content.guest_access === 'can_join'
              ? ' allowed guest access'
              : ' disabled guest access'}
          </>
        ),
      };
    }

    if (mEvent.type === StateEvent.RoomEncryption) {
      const content = mEvent.content as { algorithm?: string };
      const algorithm = content.algorithm === 'm.megolm.v1.aes-sha2' ? 'Megolm' : content.algorithm;

      return {
        icon: Icons.ShieldLock,
        body: (
          <>
            <b>{senderName}</b>
            {' enabled end-to-end encryption'}
          </>
        ),
        details: algorithm ? `Algorithm: ${algorithm}` : undefined,
      };
    }

    if (mEvent.type === StateEvent.RoomServerAcl) {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const allow = asStringArray(content.allow);
      const deny = asStringArray(content.deny);
      const allowDiff = diffLists(allow, asStringArray(prevContent.allow));
      const denyDiff = diffLists(deny, asStringArray(prevContent.deny));

      const details = [
        denyDiff.added.length > 0 ? `Blocked ${joinList(denyDiff.added)}` : undefined,
        denyDiff.removed.length > 0 ? `Unblocked ${joinList(denyDiff.removed)}` : undefined,
        allowDiff.added.length > 0 ? `Allowed ${joinList(allowDiff.added)}` : undefined,
        allowDiff.removed.length > 0
          ? `No longer allowed ${joinList(allowDiff.removed)}`
          : undefined,
      ].filter(Boolean);

      if (details.length === 0) {
        details.push(`${pluralize(allow.length, 'server')} allowed, ${deny.length} blocked`);
      }
      if (content.allow_ip_literals === false && prevContent.allow_ip_literals !== false) {
        details.push('IP address servers blocked');
      }

      return {
        icon: Icons.Shield,
        body: (
          <>
            <b>{senderName}</b>
            {getContentKeys(prevContent).length === 0
              ? ' set the server access rules'
              : ' changed the server access rules'}
          </>
        ),
        details: details.join(' | '),
      };
    }

    if (mEvent.type === StateEvent.RoomTombstone) {
      const content = getObjectContent(mEvent.content);
      const replacementRoomId = asString(content.replacement_room);
      const reason = asString(content.body);
      const replacementName = replacementRoomId ? getRoomName(replacementRoomId) : undefined;

      return {
        icon: Icons.ArrowGoRight,
        body: (
          <>
            <b>{senderName}</b>
            {' upgraded this room'}
          </>
        ),
        details: [reason ?? 'This room has been replaced', replacementName]
          .filter(Boolean)
          .join(' | '),
      };
    }

    if (mEvent.type === StateEvent.RoomThirdPartyInvite) {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const invitee =
        asString(content.display_name) ?? asString(prevContent.display_name) ?? 'someone';
      const revoked = getContentKeys(content).length === 0;

      return {
        icon: revoked ? Icons.ArrowGoRightCross : Icons.MailPlus,
        body: (
          <>
            <b>{senderName}</b>
            {revoked ? ' revoked the invitation for ' : ' invited '}
            <b>{invitee}</b>
          </>
        ),
        details: revoked ? undefined : 'Invited by email',
      };
    }

    if (mEvent.type === StateEvent.SpaceChild) {
      const content = getObjectContent(mEvent.content);
      const { stateKey } = mEvent;
      if (!stateKey) return null;

      const childName = getRoomName(stateKey);
      const added = getContentKeys(content).length > 0;

      return {
        icon: added ? Icons.SpacePlus : Icons.Space,
        body: (
          <>
            <b>{senderName}</b>
            {added ? ' added ' : ' removed '}
            <b>{childName}</b>
            {added ? ' to this space' : ' from this space'}
          </>
        ),
        details: added && content.suggested === true ? 'Suggested room' : undefined,
      };
    }

    if (mEvent.type === StateEvent.SpaceParent) {
      const content = getObjectContent(mEvent.content);
      const { stateKey } = mEvent;
      if (!stateKey) return null;

      const parentName = getRoomName(stateKey);
      const linked = getContentKeys(content).length > 0;

      return {
        icon: Icons.Link,
        body: (
          <>
            <b>{senderName}</b>
            {linked ? ' linked this room to ' : ' unlinked this room from '}
            <b>{parentName}</b>
          </>
        ),
        details: linked && content.canonical === true ? 'Main space' : undefined,
      };
    }

    if (mEvent.type === StateEvent.PoniesRoomEmotes) {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const images = getContentKeys(getObjectContent(content.images));
      const prevImages = getContentKeys(getObjectContent(prevContent.images));
      const { added, removed } = diffLists(images, prevImages);
      const packName = asString(getObjectContent(content.pack).display_name);

      let action = ' updated the emoji pack';
      if (added.length > 0 && removed.length === 0)
        action = ` added ${pluralize(added.length, 'emoji', 'emojis')}`;
      else if (removed.length > 0 && added.length === 0)
        action = ` removed ${pluralize(removed.length, 'emoji', 'emojis')}`;

      return {
        icon: Icons.Smile,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details: [packName, `${pluralize(images.length, 'image')} in pack`]
          .filter(Boolean)
          .join(' | '),
      };
    }

    if (mEvent.type === StateEvent.PowerLevelTags) {
      const tags = getContentKeys(getObjectContent(mEvent.content));

      return {
        icon: Icons.Power,
        body: (
          <>
            <b>{senderName}</b>
            {' renamed the member roles'}
          </>
        ),
        details: tags.length > 0 ? `${pluralize(tags.length, 'role')} defined` : undefined,
      };
    }

    if (WIDGET_TYPES.includes(mEvent.type)) {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const hasContent = getContentKeys(content).length > 0;
      const hadContent = getContentKeys(prevContent).length > 0;
      const source = hasContent ? content : prevContent;
      const widgetName =
        asString(source.name) ??
        asString(source.type) ??
        asString(getObjectContent(source.data).title);

      let action = ' removed a widget';
      if (hasContent) action = hadContent ? ' updated a widget' : ' added a widget';

      return {
        icon: Icons.Monitor,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
        details: widgetName,
      };
    }

    if (mEvent.type === 'm.room.retention') {
      const content = getObjectContent(mEvent.content);
      const maxLifetime =
        typeof content.max_lifetime === 'number' ? content.max_lifetime : undefined;
      const days = maxLifetime ? Math.round(maxLifetime / (24 * 60 * 60 * 1000)) : undefined;

      return {
        icon: Icons.Clock,
        body: (
          <>
            <b>{senderName}</b>
            {days ? ' changed the message retention' : ' removed the message retention limit'}
          </>
        ),
        details: days ? `Messages kept for ${pluralize(days, 'day')}` : undefined,
      };
    }

    if (mEvent.type === 'm.room.aliases') {
      const server = mEvent.stateKey;
      const { added, removed } = diffLists(
        asStringArray(getObjectContent(mEvent.content).aliases),
        asStringArray(getObjectContent(mEvent.prevContent).aliases)
      );

      const details = [
        added.length > 0 ? `Added ${joinList(added)}` : undefined,
        removed.length > 0 ? `Removed ${joinList(removed)}` : undefined,
      ].filter(Boolean);

      return {
        icon: Icons.Link,
        body: (
          <>
            <b>{senderName}</b>
            {' updated the room addresses'}
            {server ? ` on ${server}` : ''}
          </>
        ),
        details: details.length > 0 ? details.join(' | ') : undefined,
      };
    }

    if (mEvent.type === 'org.matrix.msc3401.call') {
      const content = getObjectContent(mEvent.content);
      const prevContent = getObjectContent(mEvent.prevContent);
      const hasContent = getContentKeys(content).length > 0;
      const hadPrevContent = getContentKeys(prevContent).length > 0;
      let action = ' ended the room call';
      if (!hadPrevContent) action = ' started a call';
      else if (hasContent) action = ' updated the room call';

      return {
        icon: hasContent ? Icons.Phone : Icons.PhoneDown,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
      };
    }

    if (CALL_MEMBER_TYPES.includes(mEvent.type)) {
      const content = mEvent.content as SessionMembershipContent;
      const prevContent = mEvent.prevContent as SessionMembershipContent;
      const hasContent = getContentKeys(getObjectContent(content)).length > 0;
      const hadPrevContent = getContentKeys(getObjectContent(prevContent)).length > 0;
      const details = getCallMembershipDetails(hasContent ? content : prevContent);

      if (!hasContent) {
        return {
          icon: Icons.PhoneDown,
          body: (
            <>
              <b>{senderName}</b>
              {' left the call'}
            </>
          ),
          details,
        };
      }

      if (!hadPrevContent) {
        return {
          icon: Icons.Phone,
          body: (
            <>
              <b>{senderName}</b>
              {' joined the call'}
            </>
          ),
          details,
        };
      }

      if (isCallMembershipRefresh(content, prevContent)) {
        return {
          icon: Icons.Phone,
          body: (
            <>
              <b>{senderName}</b>
              {' refreshed call membership'}
            </>
          ),
          hide: true,
        };
      }

      const changedKeys = getUniqueChangedKeys(
        getObjectContent(content),
        getObjectContent(prevContent)
      ).filter((key) => !['created_ts', 'expires', 'membershipID'].includes(key));

      return {
        icon: Icons.Phone,
        body: (
          <>
            <b>{senderName}</b>
            {' updated call participation'}
          </>
        ),
        details:
          changedKeys.length > 0
            ? `${changedKeys.length} call setting ${
                changedKeys.length === 1 ? 'changed' : 'changes'
              }`
            : details,
      };
    }

    return null;
  };

  return parseStateEvent;
};
