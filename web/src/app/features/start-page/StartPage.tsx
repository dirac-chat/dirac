import React, { useEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Scroll, Text } from 'folds';
import { useAccount, useStreamStatus, useStreamValue } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { Act } from '../../components/act';
import { Page, PageHeader } from '../../components/page';
import { WhosePage } from '../../components/whose-page';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomList } from '../../hooks/useRooms';
import { roomUnread } from '../../state/rooms';
import { WinterPage } from '../../styles/christmas.css';
import { getMxIdLocalPart } from '../../utils/matrix';
import * as frame from '../preferences/frame.css';
import * as rows from '../preferences/rows.css';
import * as page from '../space-rooms/page.css';
import { RoomLine } from './RoomLine';
import { Welcome } from './Welcome';
import { lastMessage } from './lastMessage';
import { FIRST, groupsOf, keptOrder, listed, orderOf } from './order';
import * as css from './start.css';
import { RunsOn } from '../../styles/RunsOn.css';

function Group({
  name,
  count,
  rooms,
  lineOf,
  children,
}: {
  name: string;
  count?: number;
  rooms: RoomSummary[];
  lineOf: (room: RoomSummary) => string | undefined;
  children?: React.ReactNode;
}) {
  const { navigateRoom } = useRoomNavigate();
  if (rooms.length === 0) return null;
  return (
    <section className={css.Group} aria-label={name}>
      <div className={css.Heading}>
        <Text as="h2" className={css.HeadingName}>
          {name}
        </Text>
        {!!count && (
          <Text as="span" size="T200" priority="300">
            {count}
          </Text>
        )}
      </div>
      <ul className={css.List}>
        {rooms.map((room) => (
          <RoomLine
            key={room.roomId}
            room={room}
            line={lineOf(room)}
            onOpen={() => navigateRoom(room.roomId)}
          />
        ))}
      </ul>
      {children}
    </section>
  );
}

/** What is unread in every space, and what was active last. */
function Rooms({ rooms }: { rooms: readonly RoomSummary[] }) {
  const own = useAccount();
  const blocked = useIgnoredUsers();
  const [all, setAll] = useState(false);
  // Set as the page opens: what comes meanwhile moves no row.
  const [order, setOrder] = useState(() => orderOf(rooms));
  const kept = useMemo(() => keptOrder(order, rooms), [order, rooms]);
  if (kept !== order) setOrder(kept);

  const names = useMemo(() => {
    const known = new Map<string, string>();
    rooms.forEach((room) =>
      room.heroes.forEach(({ userId, displayName }) => {
        if (displayName) known.set(userId, displayName);
      })
    );
    return known;
  }, [rooms]);
  const lineOf = (room: RoomSummary) =>
    lastMessage(
      room,
      own,
      blocked,
      (userId) => names.get(userId) ?? getMxIdLocalPart(userId) ?? userId
    );

  const { unread, lately } = groupsOf(kept, rooms);
  const more = all ? 0 : Math.max(0, unread.length - FIRST);
  return (
    <>
      <Group
        name="Unread"
        count={unread.filter(roomUnread).length}
        rooms={more > 0 ? unread.slice(0, FIRST) : unread}
        lineOf={lineOf}
      >
        {more > 0 && (
          <div className={classNames(css.More, page.Reach)}>
            <Act onClick={() => setAll(true)}>{`Show ${more} more`}</Act>
          </div>
        )}
      </Group>
      <Group name="Recent" rooms={lately} lineOf={lineOf} />
    </>
  );
}

/** So long at most the first rooms of an account wait for what is unread in them. */
const COUNTS_WAIT_MS = 5000;

/**
 * Whether the rooms can be put in an order that lasts. Rooms that are there
 * when the page opens are, with what was unread in them last. Those that come
 * to an open page, as after a first sign-in, first have to be counted: put in
 * order before, everything unread would stay among the others.
 */
const useCounted = (rooms: readonly RoomSummary[]): boolean => {
  const inRooms = rooms.some(listed);
  const [counted, setCounted] = useState(inRooms);
  if (!counted && inRooms && !rooms.some((room) => listed(room) && room.unread.provisional))
    setCounted(true);
  useEffect(() => {
    if (counted || !inRooms) return undefined;
    const timer = window.setTimeout(() => setCounted(true), COUNTS_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [counted, inRooms]);
  return counted;
};

/**
 * What stands beside the Home list while no room is open: the rooms with
 * something new and those active last, or, for an account without rooms, the
 * ways to begin. Until the rooms are known neither shows.
 */
export function StartPage() {
  const account = useAccount();
  const rooms = useRoomList();
  const status = useStreamStatus('rooms', {}, account);
  const session = useStreamValue('session', {}, account);
  // Rooms kept from an earlier run tell nothing of their messages, and put in
  // order by them the page would stand so for as long as it is open.
  const inRooms = status !== 'refreshing' && rooms.some(listed);
  const counted = useCounted(rooms);
  const told = status === 'ready' && session?.roomListLoaded === true;
  // An account known to be new stays so while its list is read again, and
  // until its first rooms show.
  const knownNew = useRef(false);
  if (inRooms ? counted : told) knownNew.current = !inRooms;
  const fresh = knownNew.current;

  return (
    <Page className={rows.Fill} data-testid="start-page">
      <PageHeader className={rows.Top}>
        <div className={frame.Header}>
          <Icon className={page.PageIcon} src={Icons.Home} size="200" />
          <div className={page.PageName}>
            <Text as="h1" size="H3" truncate>
              Home
            </Text>
          </div>
          <WhosePage phone={false} />
        </div>
      </PageHeader>
      <div className={classNames(css.Under, fresh && WinterPage)}>
        <Scroll className={RunsOn} hideTrack visibility="Hover">
          <div className={css.Body}>
            {inRooms && counted && <Rooms key={account} rooms={rooms} />}
            {fresh && <Welcome />}
          </div>
        </Scroll>
      </div>
    </Page>
  );
}
