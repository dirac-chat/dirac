import React, { useCallback } from 'react';
import classNames from 'classnames';
import { Box, Button, Spinner, Text, color } from 'folds';

import * as css from './RoomTombstone.css';
import { BreakWord, LineClamp3 } from '../../styles/Text.css';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { Announced } from '../../components/Announced';
import { RoomInputPlaceholder } from './RoomInputPlaceholder';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useAccount, useCommand, useStreamItem } from '../../../backend/hooks';
import { StateEvent } from '../../../types/matrix/room';
import { tombstoneText } from '../../utils/tombstone';
import { useRoomSummary } from '../../hooks/useRooms';

type RoomTombstoneProps = { roomId: string; body?: string; replacementRoomId?: string };
export function RoomTombstone({ roomId, body, replacementRoomId }: RoomTombstoneProps) {
  const command = useCommand();
  const { navigateRoom } = useRoomNavigate();
  const replacementRoom = useRoomSummary(replacementRoomId ?? '');
  // The text the upgrade left in the old room, when the caller has none.
  const tombstone = useStreamItem(
    'roomState',
    { roomId, type: StateEvent.RoomTombstone },
    useAccount(),
    ''
  );
  const tombstoneBody = (tombstone?.content as { body?: unknown } | undefined)?.body;
  const text = tombstoneText(body, tombstoneBody);

  const [joinState, handleJoin] = useAsyncCallback(
    useCallback(async () => {
      if (!replacementRoomId) throw new Error('The room names no replacement.');
      // The servers of the old room are the ones that know the new one.
      const via = await command('room.via', { roomId }).catch(() => [] as string[]);
      return command('room.join', { idOrAlias: replacementRoomId, via });
    }, [command, roomId, replacementRoomId])
  );

  const handleOpen = () => {
    if (replacementRoom) navigateRoom(replacementRoom.roomId);
    else if (joinState.status === AsyncStatus.Success) navigateRoom(joinState.data.roomId);
  };

  return (
    <RoomInputPlaceholder
      alignItems="Center"
      gap="600"
      className={css.RoomTombstone}
      data-testid="room-tombstone"
    >
      <Box direction="Column" grow="Yes" style={{ minWidth: 0 }}>
        {/* Another client's text can be long or one unbroken word. */}
        <Text size="T400" className={classNames(BreakWord, LineClamp3)} title={text}>
          {text || 'This room has been replaced and is no longer active.'}
        </Text>
        <Announced>
          {replacementRoom?.membership !== 'joined' && joinState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T200">
              {(joinState.error as Error | undefined)?.message ?? 'Couldn’t join the new room.'}
            </Text>
          )}
        </Announced>
      </Box>
      {replacementRoomId && (
        <Box shrink="No">
          {replacementRoom?.membership === 'joined' || joinState.status === AsyncStatus.Success ? (
            <Button onClick={handleOpen} size="300" variant="Success" fill="Solid" radii="300">
              <Text size="B300">Open New Room</Text>
            </Button>
          ) : (
            <Button
              onClick={() => handleJoin().catch(() => undefined)}
              size="300"
              variant="Primary"
              fill="Solid"
              radii="300"
              before={
                joinState.status === AsyncStatus.Loading && (
                  <Spinner size="100" variant="Primary" fill="Solid" />
                )
              }
              disabled={joinState.status === AsyncStatus.Loading}
            >
              <Text size="B300">Join New Room</Text>
            </Button>
          )}
        </Box>
      )}
    </RoomInputPlaceholder>
  );
}
