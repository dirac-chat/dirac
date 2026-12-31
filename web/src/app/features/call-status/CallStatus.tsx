import React, { useMemo } from 'react';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { Box, Chip, Icon, Icons, Spinner, Text, color } from 'folds';
import { Announced } from '../../components/Announced';
import { RoomIcon } from '../../components/room-avatar';
import { useRoomCall } from '../../hooks/useCall';
import { useCallError, useCallState } from '../../hooks/useCallEmbed';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import type { RunningCall } from '../../plugins/call/running';
import { mDirectAtom } from '../../state/mDirectList';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { getOrphanParents } from '../../utils/room';
import { calls } from '../call/build/element';
import { useCallMessage } from '../call/callButtons';
import { CallControl } from './CallControl';
import { LiveCount, PeoplePictures } from './CallPeople';
import { StatusDivider } from './components';
import { callEntries, speakingKeys, speakingUsers } from './entries';
import { speakingText } from './speakingText';
import * as css from './styles.css';

/** What a room is called; its ID while nothing is known of it. */
function RoomName({ roomId, as }: { roomId: string; as: 'b' | 'span' }) {
  return React.createElement(as, null, useRoomSummary(roomId)?.name ?? roomId);
}

/** The space a press on the room's name opens it in; a direct chat is in none. */
const useSpaceOf = (roomId: string): string | undefined => {
  const parents = useAtomValue(roomToParentsAtom);
  const direct = useAtomValue(mDirectAtom);
  return direct.has(roomId) ? undefined : getOrphanParents(parents, roomId)[0];
};

/** The room of the call; a press leads back to it. */
function CallRoom({ roomId }: { roomId: string }) {
  const { roomType, joinRule = 'restricted' } = useRoomSummary(roomId) ?? {};
  const spaceId = useSpaceOf(roomId);
  const { navigateRoom } = useRoomNavigate();
  const setListOpen = useSetMobileNavOpen();
  const icon = <RoomIcon roomType={roomType} joinRule={joinRule} filled size="200" />;
  return (
    <Chip
      as="button"
      type="button"
      onClick={() => {
        navigateRoom(roomId);
        // It can be the room under the list.
        setListOpen(false);
      }}
      before={icon}
      radii="Pill"
      variant="Background"
    >
      <Text truncate size="L400">
        <RoomName as="span" roomId={roomId} />
        {spaceId && (
          <Text priority="300" size="T200" as="span">
            {' • '}
            <RoomName as="b" roomId={spaceId} />
          </Text>
        )}
      </Text>
    </Chip>
  );
}

function SpeakingNames({ roomId, users }: { roomId: string; users: string[] }) {
  const lookup = useMembersOf(roomId, users);
  const names = users.map((userId) => memberName(lookup(userId), userId));
  return (
    <Box alignItems="Center" gap="100">
      <Icon size="100" src={Icons.Mic} filled />
      <Text size="T200" truncate>
        {speakingText(names).map(({ text, who }, index) => {
          // Two may have the same name: only its place tells one piece from another.
          const key = `${index}`;
          return who ? (
            <b key={key}>{text}</b>
          ) : (
            <Text key={key} as="span" size="Inherit" priority="300">
              {text}
            </Text>
          );
        })}
      </Text>
    </Box>
  );
}

/** The bar at the foot of the window during a call: who is in it, and its buttons. */
export function CallStatus({ callEmbed }: { callEmbed: RunningCall }) {
  const { roomId } = callEmbed;
  const compact = useScreenSizeContext() === ScreenSize.Mobile;
  const joined = useCallState(callEmbed, (embed) => embed.joined) ?? false;
  const error = useCallError(callEmbed);
  const { message, trying } = useCallMessage(callEmbed);
  const call = useRoomCall(roomId);
  const entries = useMemo(() => callEntries(call), [call]);
  const speakers = calls.useSpeakers(callEmbed, joined);
  const users = Array.from(speakingUsers(entries, speakers));

  const people = joined && !message && entries.length > 0;
  const waiting = trying || (!message && !people);
  const room = <CallRoom roomId={roomId} />;
  return (
    <Box
      className={classNames(ContainerColor({ variant: 'Background' }), css.CallStatus)}
      shrink="No"
      direction={compact ? 'Column' : 'Row'}
      alignItems={compact ? undefined : 'Center'}
      gap="400"
    >
      <Box grow="Yes" alignItems="Center" gap="200">
        {people && (
          <Box shrink="No">
            <LiveCount roomId={roomId} entries={entries} />
          </Box>
        )}
        {waiting && <Spinner size="200" variant="Secondary" />}
        <Announced>
          {message && (
            <Text
              as="span"
              size="L400"
              truncate
              style={{ color: trying ? color.Warning.Main : color.Critical.Main }}
            >
              {message}
            </Text>
          )}
        </Announced>
        <Box grow="Yes" alignItems="Center" gap="200">
          {!compact && room}
          {!compact && users.length > 0 && (
            <>
              <StatusDivider />
              <span />
              <SpeakingNames roomId={roomId} users={users} />
            </>
          )}
        </Box>
        {people && (
          <Box shrink="No">
            <PeoplePictures
              roomId={roomId}
              entries={entries}
              speaking={speakingKeys(entries, speakers)}
            />
          </Box>
        )}
      </Box>
      {people && !compact && <StatusDivider />}
      <Box shrink="No" alignItems="Center" gap="400">
        {compact && <Box grow="Yes">{room}</Box>}
        <CallControl
          callEmbed={callEmbed}
          compact={compact}
          running={joined && !trying && error === undefined}
        />
      </Box>
    </Box>
  );
}
