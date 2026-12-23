import React, { useMemo } from 'react';
import classNames from 'classnames';
import { Box, Chip, Spinner, Text, color, toRem } from 'folds';
import { useAccount, useStreamItems } from '../../../backend/hooks';
import { Announced } from '../../components/Announced';
import { useRoomCall } from '../../hooks/useCall';
import { useCallState } from '../../hooks/useCallEmbed';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import type { CallEmbed } from '../../plugins/call';
import { useCallSpeakers } from '../../plugins/call/hooks';
import { roomToParentsOf } from '../../state/rooms';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useCallMessage } from '../call/callButtons';
import { CallControl } from './CallControl';
import { LiveCount, PeoplePictures } from './CallPeople';
import { StatusDivider } from './components';
import { callEntries, speakingKeys, speakingUsers } from './entries';
import { speakingText } from './speakingText';
import * as css from './styles.css';

/** The room of the call, and the space it is in; a press leads to it. */
function CallRoomName({ roomId }: { roomId: string }) {
  const room = useRoomSummary(roomId);
  const spaces = useStreamItems('spaces', {}, useAccount());
  const parents = useMemo(() => roomToParentsOf(spaces), [spaces]);
  const [spaceId] = parents.get(roomId) ?? [];
  const space = useRoomSummary(spaceId ?? '');
  const { navigateRoom } = useRoomNavigate();
  return (
    <Chip
      as="button"
      type="button"
      variant="Background"
      radii="Pill"
      style={{ minWidth: 0, flexShrink: 1 }}
      onClick={() => navigateRoom(roomId)}
    >
      <Text as="span" size="L400" truncate>
        {room?.name ?? roomId}
      </Text>
      {space && (
        <Text as="span" size="T200" priority="300" truncate>
          {space.name}
        </Text>
      )}
    </Chip>
  );
}

function SpeakingNames({ roomId, users }: { roomId: string; users: string[] }) {
  const lookup = useMembersOf(roomId, users);
  return (
    <Text as="span" size="T200" priority="300" truncate>
      {speakingText(users.map((userId) => memberName(lookup(userId), userId)))}
    </Text>
  );
}

/** The bar at the foot of the window during a call: who is in it, and its buttons. */
export function CallStatus({ callEmbed }: { callEmbed: CallEmbed }) {
  const { roomId } = callEmbed;
  const compact = useScreenSizeContext() === ScreenSize.Mobile;
  const joined = useCallState(callEmbed, (embed) => embed.joined) ?? false;
  const { message, trying } = useCallMessage(callEmbed);
  const call = useRoomCall(roomId);
  const entries = useMemo(() => callEntries(call), [call]);
  const speakers = useCallSpeakers(callEmbed, joined && !message);
  const users = Array.from(speakingUsers(entries, speakers));

  const waiting = trying || (!joined && !message);
  return (
    <Box
      className={classNames(ContainerColor({ variant: 'Background' }), css.CallStatus)}
      shrink="No"
      direction={compact ? 'Column' : 'Row'}
      alignItems={compact ? undefined : 'Center'}
      gap={compact ? '400' : '300'}
    >
      <Box
        grow="Yes"
        shrink="Yes"
        alignItems="Center"
        gap="200"
        style={{ minWidth: 0, height: toRem(compact ? 24 : 26) }}
      >
        {waiting && <Spinner size="200" variant="Secondary" />}
        {joined && !message && <LiveCount roomId={roomId} entries={entries} />}
        {!compact && (waiting || !message) && <StatusDivider />}
        <CallRoomName roomId={roomId} />
        <Announced>
          {message && (
            <Text as="span" size="T200" truncate style={{ color: color.Critical.Main }}>
              {message}
            </Text>
          )}
        </Announced>
        {!message && users.length > 0 && <SpeakingNames roomId={roomId} users={users} />}
        <Box grow="Yes" />
        {joined && !message && (
          <PeoplePictures
            roomId={roomId}
            entries={entries}
            speaking={speakingKeys(entries, speakers)}
          />
        )}
      </Box>
      {!compact && <StatusDivider />}
      <CallControl callEmbed={callEmbed} compact={compact} callJoined={joined} />
    </Box>
  );
}
