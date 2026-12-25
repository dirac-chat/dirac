import React, { useCallback, useState } from 'react';
import { Avatar, Box, Button, Spinner, Text, as, color } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { Announced } from '../Announced';
import { RoomAvatar } from '../room-avatar';
import { nameInitials } from '../../utils/common';
import { RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { useAccount, useCommand, useStreamItem } from '../../../backend/hooks';
import { useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { roomAvatarMxc } from '../../state/rooms';
import { memberNameWithId, useMember } from '../../hooks/useMembers';
import { StateEvent } from '../../../types/matrix/room';
import { timeDateAndTime } from '../../utils/time';
import { useSetting, useTimeZone } from '../../state/preferences';
import { InvitePeople } from '../../features/invite-people';

export type RoomIntroProps = {
  room: RoomSummary;
  details: RoomDetails;
  direct: boolean;
};

export const RoomIntro = as<'div', RoomIntroProps>(({ room, details, direct, ...props }, ref) => {
  const command = useCommand();
  const mediaUrl = useMediaUrl();
  const { navigateRoom } = useRoomNavigate();
  const canInvite = useOwnPermissions(details).action('invite');
  const [invitePrompt, setInvitePrompt] = useState(false);
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const timeZone = useTimeZone();
  const createEvent = useStreamItem(
    'roomState',
    { roomId: room.roomId, type: StateEvent.RoomCreate },
    useAccount(),
    ''
  );
  const created = createEvent?.ts;

  const avatarMxc = roomAvatarMxc(room, direct);
  const { name, topic } = room;
  const creatorId: string | undefined = details.creators[0];
  const creator = useMember(room.roomId, creatorId ?? '');
  const prevRoomId = details.predecessor;
  const prevRoom = useRoomSummary(prevRoomId ?? '');

  const [prevRoomState, joinPrevRoom] = useAsyncCallback(
    useCallback(
      async (oldRoomId: string) => {
        // Who is in this room may know the old one: a room's ID alone does not say who does.
        const via = await command('room.via', { roomId: room.roomId }).catch(() => [] as string[]);
        return command('room.join', { idOrAlias: oldRoomId, via });
      },
      [command, room.roomId]
    )
  );

  return (
    <Box direction="Column" grow="Yes" gap="500" {...props} ref={ref}>
      <Box>
        <Avatar size="500">
          <RoomAvatar
            roomId={room.roomId}
            src={mediaUrl(avatarMxc)}
            alt={name}
            renderFallback={() => <Text size="H2">{nameInitials(name)}</Text>}
          />
        </Avatar>
      </Box>
      <Box direction="Column" gap="300">
        <Box direction="Column" gap="100">
          <Text size="H3" priority="500">
            {name}
          </Text>
          <Text size="T400" priority="400">
            {typeof topic === 'string' ? topic : 'This is the start of the conversation.'}
          </Text>
          {creatorId && (
            <Text size="T200" priority="300">
              {'Created by '}
              <b>@{memberNameWithId(creator, creatorId)}</b>
              {created !== undefined &&
                ` on ${timeDateAndTime(created, dateFormatString, hour24Clock, timeZone)}`}
            </Text>
          )}
        </Box>
        <Box gap="200" wrap="Wrap">
          <Button
            onClick={() => setInvitePrompt(true)}
            variant="Secondary"
            size="300"
            radii="300"
            disabled={!canInvite}
          >
            <Text size="B300">Invite Member</Text>
          </Button>
          {invitePrompt && (
            <InvitePeople roomId={room.roomId} requestClose={() => setInvitePrompt(false)} />
          )}
          {typeof prevRoomId === 'string' &&
            (prevRoom?.membership === 'joined' ? (
              <Button
                onClick={() => navigateRoom(prevRoomId, details.predecessorEventId)}
                variant="Success"
                size="300"
                fill="Soft"
                radii="300"
              >
                <Text size="B300">Open Old Room</Text>
              </Button>
            ) : (
              <Button
                onClick={() => joinPrevRoom(prevRoomId).catch(() => undefined)}
                variant="Secondary"
                size="300"
                fill="Soft"
                radii="300"
                disabled={prevRoomState.status === AsyncStatus.Loading}
                after={
                  prevRoomState.status === AsyncStatus.Loading ? (
                    <Spinner size="50" variant="Secondary" fill="Soft" />
                  ) : undefined
                }
              >
                <Text size="B300">Join Old Room</Text>
              </Button>
            ))}
        </Box>
        <Announced>
          {prevRoom?.membership !== 'joined' && prevRoomState.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              {(prevRoomState.error as Error).message}
            </Text>
          )}
        </Announced>
      </Box>
    </Box>
  );
});
