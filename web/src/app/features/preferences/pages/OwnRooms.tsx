import React, { useMemo } from 'react';
import type { AccountSummary, RoomSummary } from '../../../../backend/protocol.gen';
import { useStreamItems } from '../../../../backend/hooks';
import { useRoomNotificationOverrides } from '../../../state/hooks/roomNotificationOverrides';
import {
  ROOM_NOTIFICATION_SYNC_COPY,
  useRoomNotificationSyncController,
} from '../../../state/hooks/roomNotificationSync';
import { JoinList } from '../JoinList';
import { RoomFace } from '../faces';
import { ownWords } from '../levels';
import { useFollow } from '../links';
import { LinkRow, Row, Section, Spot } from '../rows';
import { chatPerson } from '../../../state/rooms';

/** The account's rooms among `ids`, by name. */
export const useRoomsOf = (account: string, ids: readonly string[]): RoomSummary[] => {
  const rooms = useStreamItems('rooms', {}, account);
  return useMemo(() => {
    const wanted = new Set(ids);
    return rooms
      .filter((room) => wanted.has(room.roomId) && room.membership === 'joined')
      .sort((a, b) => a.name.localeCompare(b.name) || a.roomId.localeCompare(b.roomId));
  }, [rooms, ids]);
};

/** The rooms that do not follow the account's levels, each with what it has. */
export function OwnRooms({ who }: { who: AccountSummary }) {
  const follow = useFollow();
  const overrides = useRoomNotificationOverrides();
  const ids = useMemo(
    () => Object.keys(overrides).filter((id) => ownWords(overrides[id])),
    [overrides]
  );
  const rooms = useRoomsOf(who.account, ids);
  const controller = useRoomNotificationSyncController();
  return (
    <Section title="Rooms with their own setting">
      <JoinList controller={controller} copy={ROOM_NOTIFICATION_SYNC_COPY} />
      <Spot s="ownRooms">
        {rooms.map((room) => {
          const words = ownWords(overrides[room.roomId]) ?? '';
          const long = words.includes(',');
          return (
            <LinkRow
              key={room.roomId}
              before={
                <RoomFace
                  id={room.roomId}
                  name={room.name}
                  picture={room.avatarUrl}
                  person={chatPerson(room)}
                />
              }
              title={room.name}
              note={long ? words : undefined}
              shown={long ? undefined : words}
              onClick={() =>
                follow(
                  { room: room.roomId, page: 'mine-notifications', account: who.account },
                  'ownRooms'
                )
              }
            />
          );
        })}
        {rooms.length === 0 && <Row title="None" note="Every room follows the levels above." />}
      </Spot>
    </Section>
  );
}
