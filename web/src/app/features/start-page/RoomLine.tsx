import React from 'react';
import { Text } from 'folds';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { UnreadBadge, unreadWords } from '../../components/unread-badge';
import { useSetting, useTimeZone } from '../../state/preferences';
import { roomAvatarMxc, roomUnread } from '../../state/rooms';
import { nameInitials } from '../../utils/common';
import { timeDayMonYear, timeHourMinute, today, yesterday } from '../../utils/time';
import { Face } from '../preferences/faces';
import * as css from './start.css';

function When({ ts }: { ts: number }) {
  const zone = useTimeZone();
  const [hour24Clock] = useSetting('clock24');
  const [dateFormat] = useSetting('dateFormat');
  let words = timeDayMonYear(ts, dateFormat, zone);
  if (today(ts, zone)) words = timeHourMinute(ts, hour24Clock, zone);
  else if (yesterday(ts, zone)) words = 'Yesterday';
  return (
    <Text as="time" size="T200" priority="300" dateTime={new Date(ts).toISOString()}>
      {words}
    </Text>
  );
}

/** A room with its last message; all of it opens the room. */
export function RoomLine({
  room,
  line,
  onOpen,
}: {
  room: RoomSummary;
  line: string | undefined;
  onOpen: () => void;
}) {
  const unread = roomUnread(room);
  return (
    <li className={css.Line}>
      <button
        type="button"
        className={css.LineOpen}
        data-room={room.roomId}
        data-unread={!!unread}
        onClick={onOpen}
      >
        <Face size={40} round={10}>
          <RoomAvatar
            roomId={room.roomId}
            src={roomAvatarMxc(room, room.isDirect)}
            alt=""
            renderFallback={() =>
              room.isDirect ? (
                <Text as="span" size="H5">
                  {nameInitials(room.name)}
                </Text>
              ) : (
                <RoomIcon size="200" filled joinRule={room.joinRule} roomType={room.roomType} />
              )
            }
          />
        </Face>
        <span className={css.LineWords}>
          <Text as="span" className={css.LineName} truncate>
            {room.name}
          </Text>
          {line !== undefined && (
            <Text as="span" size="T300" priority="300" truncate data-last-message>
              {line}
            </Text>
          )}
        </span>
        <span className={css.LineEnd}>
          {room.recencyTs !== undefined && <When ts={room.recencyTs} />}
          {unread && (
            <span className={css.LineBadge}>
              <UnreadBadge
                highlight={unread.highlight > 0}
                count={unread.total}
                label={unreadWords(unread)}
              />
            </span>
          )}
        </span>
      </button>
    </li>
  );
}
