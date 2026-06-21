import React, { ReactNode } from 'react';
import {
  GuestAccess,
  HistoryVisibility,
  IPowerLevelsContent,
  JoinRule,
  MatrixEvent,
  Room,
} from 'matrix-js-sdk';
import { IconSrc, Icons } from 'folds';
import { RoomJoinRulesEventContent } from 'matrix-js-sdk/lib/types';
import { getMxIdLocalPart } from '../utils/matrix';
import { getMemberDisplayName } from '../utils/room';
import { useMatrixClient } from './useMatrixClient';
import { IRoomCreateContent, RoomType, StateEvent } from '../../types/matrix/room';

export type ParsedStateEventResult = {
  icon: IconSrc;
  body: ReactNode;
  details?: ReactNode;
  hide?: boolean;
};

export type StateEventParser = (mEvent: MatrixEvent) => ParsedStateEventResult | null;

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

const hasOwnKey = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

const getObjectContent = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const getContentKeys = (content: object): string[] => Object.keys(content);

const getUniqueChangedKeys = (
  nextContent: Record<string, unknown>,
  prevContent: Record<string, unknown>
): string[] => {
  const keys = new Set([...Object.keys(nextContent), ...Object.keys(prevContent)]);
  return Array.from(keys).filter((key) => nextContent[key] !== prevContent[key]);
};

const countChangedEntries = (
  nextEntries: Record<string, unknown> | undefined,
  prevEntries: Record<string, unknown> | undefined
): number => {
  const next = nextEntries ?? {};
  const prev = prevEntries ?? {};

  return getUniqueChangedKeys(next, prev).length;
};

const countPowerLevelChanges = (
  content: IPowerLevelsContent,
  prevContent: IPowerLevelsContent
): number => {
  const scalarKeys: (keyof IPowerLevelsContent)[] = [
    'ban',
    'events_default',
    'invite',
    'kick',
    'notifications',
    'redact',
    'state_default',
    'users_default',
  ];

  const scalarChanges = scalarKeys.reduce((count, key) => {
    if (content[key] === prevContent[key]) return count;
    return count + 1;
  }, 0);

  return (
    scalarChanges +
    countChangedEntries(content.users, prevContent.users) +
    countChangedEntries(content.events, prevContent.events)
  );
};

const getJoinRuleLabel = (joinRule?: string): string | undefined => {
  if (joinRule === JoinRule.Public) return 'public';
  if (joinRule === JoinRule.Invite) return 'invite only';
  if (joinRule === JoinRule.Knock) return 'knock';
  if (joinRule === JoinRule.Restricted) return 'restricted';
  if (joinRule === 'knock_restricted') return 'restricted with knock';
  if (joinRule === JoinRule.Private) return 'private';
  return joinRule;
};

const getHistoryVisibilityLabel = (visibility?: string): string | undefined => {
  if (visibility === HistoryVisibility.WorldReadable) return 'anyone';
  if (visibility === HistoryVisibility.Shared) return 'joined members';
  if (visibility === HistoryVisibility.Joined) return 'joined members only';
  if (visibility === HistoryVisibility.Invited) return 'invited members only';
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

const getDisplayName = (room: Room, userId?: string): string => {
  if (!userId) return 'Someone';
  return getMemberDisplayName(room, userId) || getMxIdLocalPart(userId) || userId;
};

const getRoomName = (room: Room | undefined, roomId: string): string =>
  room?.name || getMxIdLocalPart(room?.getCanonicalAlias() ?? '') || roomId;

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
    const nextValue = hasOwnKey(content, key) ? content[key as keyof SessionMembershipContent] : undefined;
    const prevValue = hasOwnKey(prevContent, key)
      ? prevContent[key as keyof SessionMembershipContent]
      : undefined;

    return nextValue === prevValue;
  });
};

export const useStateEventParser = (room: Room): StateEventParser => {
  const mx = useMatrixClient();

  const parseStateEvent: StateEventParser = (mEvent) => {
    const senderName = getDisplayName(room, mEvent.getSender() ?? undefined);

    if (mEvent.getType() === StateEvent.RoomCreate) {
      const content = mEvent.getContent<IRoomCreateContent>();
      let roomTypeDetail: string | undefined;
      if (content.type === RoomType.Call) roomTypeDetail = 'Call room';
      if (content.type === RoomType.Space) roomTypeDetail = 'Space';

      const details = [
        typeof content.room_version === 'string' ? `Room version ${content.room_version}` : undefined,
        roomTypeDetail,
        content['m.federate'] === false ? 'Federation disabled' : undefined,
      ].filter(Boolean);

      return {
        icon: Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {content.type === RoomType.Call ? ' created this call room' : ' created the room'}
          </>
        ),
        details: details.length > 0 ? details.join(' | ') : undefined,
      };
    }

    if (mEvent.getType() === StateEvent.RoomName) {
      const content = mEvent.getContent<{ name?: string }>();
      const prevContent = mEvent.getPrevContent() as { name?: string };
      const name = typeof content.name === 'string' ? content.name.trim() : '';
      const prevName = typeof prevContent.name === 'string' ? prevContent.name.trim() : '';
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
        details: name || prevName || undefined,
      };
    }

    if (mEvent.getType() === StateEvent.RoomTopic) {
      const content = mEvent.getContent<{ topic?: string }>();
      const prevContent = mEvent.getPrevContent() as { topic?: string };
      const topic = typeof content.topic === 'string' ? content.topic.trim() : '';
      const prevTopic = typeof prevContent.topic === 'string' ? prevContent.topic.trim() : '';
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

    if (mEvent.getType() === StateEvent.RoomAvatar) {
      const content = mEvent.getContent<{ url?: string }>();
      const prevContent = mEvent.getPrevContent() as { url?: string };
      const hasAvatar = typeof content.url === 'string';
      const hadAvatar = typeof prevContent.url === 'string';
      let action = ' removed the room avatar';
      if (hasAvatar) action = hadAvatar ? ' changed the room avatar' : ' set the room avatar';

      return {
        icon: Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
      };
    }

    if (mEvent.getType() === StateEvent.RoomPowerLevels) {
      const content = mEvent.getContent<IPowerLevelsContent>();
      const prevContent = mEvent.getPrevContent() as IPowerLevelsContent;
      const changedEntries = countPowerLevelChanges(content, prevContent);

      return {
        icon: Icons.Lock,
        body: (
          <>
            <b>{senderName}</b>
            {' updated room permissions'}
          </>
        ),
        details:
          changedEntries > 0
            ? `${changedEntries} permission ${changedEntries === 1 ? 'entry' : 'entries'} changed`
            : undefined,
      };
    }

    if (mEvent.getType() === StateEvent.RoomJoinRules) {
      const content = mEvent.getContent<RoomJoinRulesEventContent>();
      const joinRule = getJoinRuleLabel(content.join_rule);

      return {
        icon: Icons.Hash,
        body: (
          <>
            <b>{senderName}</b>
            {' changed room access'}
          </>
        ),
        details: joinRule ? `Now ${joinRule}` : undefined,
      };
    }

    if (mEvent.getType() === StateEvent.RoomHistoryVisibility) {
      const content = mEvent.getContent<{ history_visibility?: string }>();
      const visibility = getHistoryVisibilityLabel(content.history_visibility);

      return {
        icon: Icons.Lock,
        body: (
          <>
            <b>{senderName}</b>
            {' changed history visibility'}
          </>
        ),
        details: visibility ? `Visible to ${visibility}` : undefined,
      };
    }

    if (mEvent.getType() === StateEvent.RoomGuestAccess) {
      const content = mEvent.getContent<{ guest_access?: string }>();

      return {
        icon: Icons.User,
        body: (
          <>
            <b>{senderName}</b>
            {content.guest_access === GuestAccess.CanJoin
              ? ' allowed guest access'
              : ' disabled guest access'}
          </>
        ),
      };
    }

    if (mEvent.getType() === StateEvent.RoomEncryption) {
      const content = mEvent.getContent<{ algorithm?: string }>();
      const algorithm =
        content.algorithm === 'm.megolm.v1.aes-sha2' ? 'Megolm' : content.algorithm;

      return {
        icon: Icons.Lock,
        body: (
          <>
            <b>{senderName}</b>
            {' enabled end-to-end encryption'}
          </>
        ),
        details: algorithm ? `Algorithm: ${algorithm}` : undefined,
      };
    }

    if (mEvent.getType() === StateEvent.SpaceParent) {
      const content = getObjectContent(mEvent.getContent());
      const stateKey = mEvent.getStateKey();
      if (!stateKey) return null;

      const parentRoom = mx.getRoom(stateKey);
      const parentName = getRoomName(parentRoom ?? undefined, stateKey);

      return {
        icon: Icons.Link,
        body: (
          <>
            <b>{senderName}</b>
            {getContentKeys(content).length > 0 ? ' linked this room to a parent space' : ' removed the parent space link'}
          </>
        ),
        details: parentName,
      };
    }

    if (mEvent.getType() === 'org.matrix.msc3401.call') {
      const content = getObjectContent(mEvent.getContent());
      const prevContent = getObjectContent(mEvent.getPrevContent());
      const hasContent = getContentKeys(content).length > 0;
      const hadPrevContent = getContentKeys(prevContent).length > 0;
      let action = ' cleared the room call state';
      if (!hadPrevContent) action = ' created the room call';
      else if (hasContent) action = ' updated the room call';

      return {
        icon: Icons.Phone,
        body: (
          <>
            <b>{senderName}</b>
            {action}
          </>
        ),
      };
    }

    if (mEvent.getType() === StateEvent.GroupCallMemberPrefix) {
      const content = mEvent.getContent<SessionMembershipContent>();
      const prevContent = mEvent.getPrevContent() as SessionMembershipContent;
      const hasContent = getContentKeys(content).length > 0;
      const hadPrevContent = getContentKeys(prevContent).length > 0;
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
            ? `${changedKeys.length} call setting ${changedKeys.length === 1 ? 'changed' : 'changes'}`
            : details,
      };
    }

    return null;
  };

  return parseStateEvent;
};
