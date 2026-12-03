import React from 'react';
import { Chip, Text } from 'folds';
import { useAtomValue } from 'jotai';
import { RoomIcon } from '../../components/room-avatar';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { getOrphanParents } from '../../utils/room';
import { mDirectAtom } from '../../state/mDirectList';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';

type CallRoomNameProps = {
  roomId: string;
};
export function CallRoomName({ roomId }: CallRoomNameProps) {
  const room = useRoomSummary(roomId);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const dm = useAtomValue(mDirectAtom).has(roomId);
  // The space the room opens in, as navigating to it picks it.
  const parentId = dm ? undefined : getOrphanParents(roomToParents, roomId)[0];
  const parent = useRoomSummary(parentId ?? '');

  const { navigateRoom } = useRoomNavigate();

  return (
    <Chip
      variant="Background"
      radii="Pill"
      before={
        <RoomIcon
          size="200"
          joinRule={room?.joinRule ?? 'restricted'}
          roomType={room?.roomType}
          filled
        />
      }
      onClick={() => navigateRoom(roomId)}
    >
      <Text size="L400" truncate>
        {room?.name ?? roomId}
        {parentId && (
          <Text as="span" size="T200" priority="300">
            {' •'} <b>{parent?.name ?? parentId}</b>
          </Text>
        )}
      </Text>
    </Chip>
  );
}
