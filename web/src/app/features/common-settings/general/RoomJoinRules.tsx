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
import { useAccount, useCommand } from '../../../../backend/hooks';
import {
  AccessIO,
  canChangeJoinRule,
  joinRulesToSave,
  spacesLetIn,
  spacesLine,
  Subspaces,
} from './restrictedAllow';
import {
  homeserverRoomState,
  homeserverStateReader,
  isForbidden,
} from '../../../utils/homeserverState';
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
  const command = useCommand();
  // The restricted rules name the spaces whose members may join, so they are
  // on offer when the settings were opened in a space.
  const inSpace = !!spaceId;

  const canEdit = canChangeJoinRule(permissions, userId);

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
        // Everything the new rule is built on is read from the homeserver
        // now, not taken from what had synced when the page opened.
        const readState = homeserverStateReader(command);
        const readRoomState = homeserverRoomState(command);
        const io: AccessIO = {
          readParents: async () =>
            (await readRoomState(roomId)).filter((event) => event.type === StateEvent.SpaceParent),
          readChild: (parentId) => io.readLink(parentId, roomId),
          readLink: (parentId, childId) =>
            readState(parentId, StateEvent.SpaceChild, childId).catch((error) => {
              if (isForbidden(error)) return null;
              throw error;
            }),
          readJoinRules: () => readState(roomId, StateEvent.RoomJoinRules, ''),
          readJoined: async () => {
            const answer = (await command('raw.request', {
              method: 'GET',
              path: '/_matrix/client/v3/joined_rooms',
              query: [],
            })) as { joined_rooms?: unknown } | null;
            if (!Array.isArray(answer?.joined_rooms)) {
              throw new Error('the homeserver did not say which rooms you are in');
            }
            return new Set(
              answer.joined_rooms.filter((id): id is string => typeof id === 'string')
            );
          },
        };
        const below: Subspaces = new Map(
          subspaces.map((id) => [id, Array.from(roomIdToParents.get(id) ?? [])])
        );
        const next = await joinRulesToSave(io, joinRule, spaceId, below);
        await sendState(StateEvent.RoomJoinRules, next as RoomJoinRulesContent);
        return next;
      },
      [sendState, roomId, command, spaceId, subspaces, roomIdToParents]
    )
  );

  const submitting = submitState.status === AsyncStatus.Loading;
  // Who the saved rule lets in, by the spaces' names.
  const letIn =
    submitState.status === AsyncStatus.Success
      ? spacesLine(spacesLetIn(submitState.data).map((id) => rooms.get(id)?.name ?? id))
      : undefined;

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
            // A failure shows below, from the state.
            onChange={(joinRule) => {
              submit(joinRule).catch(() => undefined);
            }}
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
        {letIn && (
          <Text data-testid="room-access-spaces" size="T200">
            {letIn}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}
