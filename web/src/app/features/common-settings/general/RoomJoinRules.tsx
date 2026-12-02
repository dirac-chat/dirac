import React, { useCallback, useMemo } from 'react';
import { color, Text } from 'folds';
import { JoinRule } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import {
  ExtendedJoinRules,
  JoinRulesSwitcher,
  useRoomJoinRuleIcon,
  useRoomJoinRuleLabel,
  useSpaceJoinRuleIcon,
} from '../../../components/JoinRulesSwitcher';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../../room-settings/styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useAccount, useStreamItems } from '../../../../backend/hooks';
import { useRoomStateContent, useSendRoomState, useSettingsRoom } from '../settingsRoom';
import { StateEvent } from '../../../../types/matrix/room';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useRecursiveChildSpaceScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { useRooms } from '../../../hooks/useRooms';
import {
  knockRestrictedSupported,
  knockSupported,
  restrictedSupported,
} from '../../../utils/matrix';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';

type RestrictedRoomAllowContent = {
  room_id: string;
  type: 'm.room_membership';
};

type RoomJoinRulesContent = {
  join_rule?: string;
  allow?: RestrictedRoomAllowContent[];
};

type RoomJoinRulesProps = {
  permissions: RoomPermissionsAPI;
};
export function RoomJoinRules({ permissions }: RoomJoinRulesProps) {
  const userId = useAccount();
  const { roomId, summary, details, spaceId } = useSettingsRoom();
  const sendState = useSendRoomState();
  const version = details.version ?? '1';
  const allowKnockRestricted = knockRestrictedSupported(version);
  const allowRestricted = restrictedSupported(version);
  const allowKnock = knockSupported(version);

  const rooms = useRooms();
  const roomIdToParents = useAtomValue(roomToParentsAtom);
  const subspaces = useSpaceChildren(
    allRoomsAtom,
    spaceId ?? '',
    useRecursiveChildSpaceScope(rooms, roomIdToParents)
  );
  const parentEvents = useStreamItems(
    'roomState',
    { roomId, type: StateEvent.SpaceParent },
    userId
  );
  // The restricted rules name the spaces whose members may join, so they are
  // on offer when the settings were opened in a space.
  const inSpace = !!spaceId;

  const canEdit = permissions.stateEvent(StateEvent.RoomHistoryVisibility, userId);

  const content = useRoomStateContent<RoomJoinRulesContent>(StateEvent.RoomJoinRules);
  const rule: JoinRule = (content?.join_rule as JoinRule | undefined) ?? JoinRule.Invite;

  const joinRules: Array<ExtendedJoinRules> = useMemo(() => {
    const r: ExtendedJoinRules[] = [JoinRule.Invite];
    if (allowKnock) {
      r.push(JoinRule.Knock);
    }
    if (allowRestricted && inSpace) {
      r.push(JoinRule.Restricted);
    }
    if (allowKnockRestricted && inSpace) {
      r.push('knock_restricted');
    }
    r.push(JoinRule.Public);

    return r;
  }, [allowKnockRestricted, allowRestricted, allowKnock, inSpace]);

  const icons = useRoomJoinRuleIcon();
  const spaceIcons = useSpaceJoinRuleIcon();
  const labels = useRoomJoinRuleLabel();

  const [submitState, submit] = useAsyncCallback(
    useCallback(
      async (joinRule: ExtendedJoinRules) => {
        const allow: RestrictedRoomAllowContent[] = [];
        if (joinRule === JoinRule.Restricted || joinRule === 'knock_restricted') {
          // The members of the spaces the room names as its parents may
          // join, as far as they list the room too. A room that names none
          // takes the space the settings were opened in, and the spaces
          // below it, that list the room.
          const roomParents = roomIdToParents.get(roomId);
          const parents = parentEvents
            .map((event) => event.stateKey)
            .filter((parentId) => roomParents?.has(parentId));
          if (parents.length === 0 && spaceId && roomParents) {
            subspaces
              .filter((subspaceId) => roomParents.has(subspaceId))
              .forEach((subspaceId) => parents.push(subspaceId));
            if (roomParents.has(spaceId)) parents.push(spaceId);
          }
          parents.forEach((parentRoomId) => {
            allow.push({
              type: 'm.room_membership',
              room_id: parentRoomId,
            });
          });
        }

        const c: RoomJoinRulesContent = {
          join_rule: joinRule,
        };
        if (allow.length > 0) c.allow = allow;
        await sendState(StateEvent.RoomJoinRules, c);
      },
      [sendState, roomId, roomIdToParents, parentEvents, spaceId, subspaces]
    )
  );

  const submitting = submitState.status === AsyncStatus.Loading;

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title={summary.isSpace ? 'Space Access' : 'Room Access'}
        description={
          summary.isSpace
            ? 'Change how people can join the space.'
            : 'Change how people can join the room.'
        }
        after={
          <JoinRulesSwitcher
            icons={summary.isSpace ? spaceIcons : icons}
            labels={labels}
            rules={joinRules}
            value={rule}
            onChange={submit}
            disabled={!canEdit || submitting}
            changing={submitting}
          />
        }
      >
        {submitState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200">
            {(submitState.error as Error).message}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}
