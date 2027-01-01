import React, { ReactNode } from 'react';
import { Avatar, Text, toRem } from 'folds';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { chatPerson, roomAvatarMxc } from '../../state/rooms';
import * as css from './ResultGroupHead.css';

/** The size a room's picture is asked for in, in px. */
const PICTURE = 96;

type ResultGroupHeadProps = {
  room: RoomSummary;
  direct: boolean;
  /** Beside a room. */
  compact: boolean;
  /** At the end of the line. */
  action?: ReactNode;
};

/** The room whose results follow. */
export function ResultGroupHead({ room, direct, compact, action }: ResultGroupHeadProps) {
  const { roomId, name, roomType, joinRule } = room;
  const mediaUrl = useMediaUrl();
  const size = toRem(compact ? 18 : 24);

  return (
    <header className={css.Head}>
      <Avatar radii="300" style={{ width: size, height: size }}>
        <RoomAvatar
          roomId={roomId}
          src={mediaUrl(roomAvatarMxc(room, direct), PICTURE)}
          alt={name}
          person={chatPerson(room, direct)}
          renderFallback={() => (
            <RoomIcon size="50" roomType={roomType} joinRule={joinRule ?? 'restricted'} filled />
          )}
        />
      </Avatar>
      <Text
        size={compact ? 'L400' : 'H4'}
        priority={compact ? '300' : undefined}
        dir="auto"
        className={css.Name}
        truncate
      >
        {name}
      </Text>
      {action && <div className={css.Action}>{action}</div>}
    </header>
  );
}
