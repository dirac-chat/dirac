import React, { useId, useMemo, useState } from 'react';
import { Avatar, Icon, Icons, Text } from 'folds';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../backend/hooks';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { useKeptRead } from '../../hooks/useKeptRead';
import { useRooms } from '../../hooks/useRooms';
import { OwnDirection } from '../../styles/Text.css';
import { inListOrder } from './rules';
import * as css from './card.css';
import { chatPerson } from '../../state/rooms';

/** The rooms one shares with a person, as a line that opens into a list. */
export function MutualRooms({
  userId,
  picture,
  onOpen,
}: {
  userId: string;
  /** The person's picture, for a chat with them. */
  picture: string | undefined;
  onOpen: (roomId: string, isSpace: boolean) => void;
}) {
  const command = useCommand();
  const account = useAccount();
  const known = useRooms();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const { data, error } = useKeptRead({
    view: [account, 'mutual-rooms', userId],
    read: async () => (await command('user.rooms', { userId })).shared,
  });
  const rooms = useMemo(
    () =>
      data &&
      inListOrder(
        data
          .map((roomId) => known.get(roomId))
          .filter((room): room is RoomSummary => room?.membership === 'joined')
      ),
    [data, known]
  );

  if (!rooms && error) return null;
  if (!rooms || rooms.length === 0) {
    return (
      <div className={css.Line}>
        <Text size="T300">{rooms ? 'No mutual rooms' : 'Mutual rooms'}</Text>
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className={css.Line}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <Text as="span" size="T300">
          {rooms.length === 1 ? '1 mutual room' : `${rooms.length} mutual rooms`}
        </Text>
        <Icon size="100" src={open ? Icons.ChevronTop : Icons.ChevronBottom} />
      </button>
      {open && (
        <div id={listId} className={css.Rooms}>
          {rooms.map((room) => (
            <button
              key={room.roomId}
              type="button"
              className={css.RoomRow}
              onClick={() => onOpen(room.roomId, room.isSpace)}
            >
              <Avatar size="200" radii="300">
                <RoomAvatar
                  roomId={room.roomId}
                  src={room.avatarUrl ?? (room.isDirect ? picture : undefined)}
                  person={chatPerson(room)}
                  alt=""
                  renderFallback={() => (
                    <RoomIcon size="50" joinRule={room.joinRule} roomType={room.roomType} filled />
                  )}
                />
              </Avatar>
              <Text as="span" size="T300" dir="auto" className={OwnDirection} truncate>
                {room.name}
              </Text>
              {room.isSpace && (
                <Text as="span" size="T200" className={css.RoomTag}>
                  Space
                </Text>
              )}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
