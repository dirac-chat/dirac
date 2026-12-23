import React, { memo, useEffect, useRef } from 'react';
import { Avatar, Icon, Icons, Text } from 'folds';
import { Act } from '../../components/act';
import { RoomAvatar } from '../../components/room-avatar';
import { Topic } from '../../components/topic';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { millify } from '../../plugins/millify';
import { nameInitials } from '../../utils/common';
import { focusLost } from '../../utils/dom';
import { ListedRoom, nameOfListed } from './listing';
import { Joining, Joins } from './useJoins';
import { useRoomHere } from './useRoomHere';
import * as css from './explore.css';

/** Rooms that let in only who was invited, or asked first: asking is not built yet. */
const CLOSED = ['invite', 'knock', 'knock_restricted'];

function Members({ count }: { count: number }) {
  const words = `${count.toLocaleString()} ${count === 1 ? 'member' : 'members'}`;
  return (
    <span className={css.Count} title={words}>
      <Icon src={Icons.User} size="100" aria-hidden />
      <Text as="span" size="T200" aria-hidden>
        {millify(count)}
      </Text>
      <span className={css.Spoken}>{words}</span>
    </span>
  );
}

type RoomRowProps = {
  room: ListedRoom;
  /** The address or ID it is joined by; it stays while more becomes known of the room. */
  address: string;
  /** The servers it is joined through, with a space between them. */
  via?: string;
  joining?: Joining;
  join: Joins['join'];
  done: Joins['done'];
};

/** A room of a list: whole, it opens one the account is in; else it offers to join. */
export const RoomRow = memo(({ room, address, via, joining, join, done }: RoomRowProps) => {
  const here = useRoomHere(room.roomId, room.alias);
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const joined = here?.membership === 'joined' ? here : undefined;

  const over = joined !== undefined && joining !== undefined;
  const nameRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!over) return;
    // The button that joined it is gone: the keyboard goes on at the room.
    if (focusLost()) nameRef.current?.focus({ preventScroll: true });
    done(address);
  }, [over, done, address]);

  const name = joined?.name || nameOfListed(room);
  const topic = (joined ? joined.topic : room.topic) || (joined?.canonicalAlias ?? room.alias);
  const members = joined?.joinedCount || room.members;
  const space = joined?.isSpace ?? room.space;
  const closed = CLOSED.includes(room.joinRule ?? '') && here?.membership !== 'invited';
  const problem = joining?.problem;
  const words = problem === undefined ? 'Join' : 'Try again';

  const open = () => {
    if (!joined) return;
    if (joined.isSpace) navigateSpace(joined.roomId);
    else navigateRoom(joined.roomId);
  };

  return (
    <li className={css.Row} data-row={room.roomId ?? address} data-opens={joined !== undefined}>
      <Avatar className={css.Face} aria-hidden>
        <RoomAvatar
          roomId={joined?.roomId ?? room.roomId ?? address}
          src={joined ? joined.avatarUrl : room.picture}
          alt=""
          renderFallback={() => (
            <Text as="span" size="H4">
              {nameInitials(name)}
            </Text>
          )}
        />
      </Avatar>
      <div className={css.RowText}>
        <div className={css.RowTitle}>
          {joined ? (
            <button ref={nameRef} type="button" className={css.RowOpen} onClick={open}>
              {name}
            </button>
          ) : (
            <span className={css.RowName}>{name}</span>
          )}
          {space && (
            <span className={css.Tag}>
              <Text as="span" size="T200">
                Space
              </Text>
            </span>
          )}
        </div>
        {topic && topic !== name && <Topic topic={topic} of={name} lines={2} />}
        {problem !== undefined && !joined && (
          <Text size="T200" className={css.Problem} role="alert">
            {problem}
          </Text>
        )}
      </div>
      {members !== undefined && <Members count={members} />}
      <span className={css.Action}>
        {joined && (
          <span className={css.Joined}>
            <Icon src={Icons.Check} size="100" />
            <Text as="span" size="T200">
              Joined
            </Text>
          </span>
        )}
        {!joined && closed && (
          <Text as="span" size="T200" className={css.Quiet}>
            Invite only
          </Text>
        )}
        {!joined && !closed && (
          <Act
            busy={joining !== undefined && problem === undefined}
            label={`${words}: ${name}`}
            onClick={() => join(address, via ? via.split(' ') : [])}
          >
            {words}
          </Act>
        )}
      </span>
    </li>
  );
});
