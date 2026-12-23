import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { ListedNotification, NotifiedMessage } from '../../../../backend/protocol.gen';
import { reasonOf } from '../../../features/explore-rooms/reason';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { useRoomList } from '../../../hooks/useRooms';
import { RoomRows, groupByRoom } from './groupOrder';
import {
  StillUnreadAnswer,
  checkedRows,
  markReadSince,
  mergeNotifications,
  notifiedSource,
  sourceKey,
  withoutIgnored,
  withoutUnchecked,
} from './mergeNotifications';
import { goesOn, isMessage, isReadingMore } from './serverList';
import { useReadInTurn } from './useReadInTurn';
import { FOR_GOOD, useServerList } from './useServerList';

const NO_ROWS: ListedNotification[] = [];
const NOBODY_LISTED: ReadonlyMap<string, number> = new Map();

/**
 * The rooms whose messages are listed, with what their counts say changed.
 * The same map until one of them changes, whatever else happens in the rooms.
 */
const useListedRooms = (): { listed: ReadonlyMap<string, number>; revision: string } => {
  const rooms = useRoomList();
  const revision = rooms
    .filter((room) => room.membership === 'joined' && !room.unread.muted)
    .map((room) => `${room.roomId} ${room.unread.listed}`)
    .sort()
    .join('\n');
  return useMemo(() => {
    if (revision === '') return { listed: NOBODY_LISTED, revision };
    const entries = revision.split('\n').map((line): [string, number] => {
      const end = line.lastIndexOf(' ');
      return [line.slice(0, end), Number(line.slice(end + 1))];
    });
    return { listed: new Map(entries), revision };
  }, [revision]);
};

type CheckInput = {
  revision: string;
  messages: NotifiedMessage[];
  listedAt: ReadonlyMap<string, number>;
};

/** What the page shows below its buttons. */
type Shown = {
  /** Which list it is. */
  view: string;
  /**
   * `waiting`: nothing is known yet. `none`: there is nothing. `failed`:
   * nobody could say. `gone`: what stood here is, and the answers come.
   */
  what: 'waiting' | 'rows' | 'none' | 'failed' | 'gone';
  rows: ListedNotification[];
};

/** The order of the rooms, and whether it is settled for as long as someone reads. */
type Placed = { view: string; rooms: string[]; settled: boolean };

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((one, index) => one === b[index]);

export type NotificationRows = {
  what: Shown['what'];
  groups: RoomRows[];
  /** The homeserver keeps no list: only what this device knows is here. */
  unsupported: boolean;
  /** Why the rows, or whether they are still unread, could not be read. */
  problem?: string;
  /** The user asks for the newest: the rooms are put in order again. */
  refresh: () => Promise<void>;
  refreshing: boolean;
  /** Reads what failed once more. */
  tryAgain: () => void;
  /** After rooms were marked as read: everything is read once more. */
  readAgain: () => Promise<void>;
  /** Whether further pages may bring more. */
  more: boolean;
  readingMore: boolean;
  moreProblem?: string;
  readMore: () => void;
};

/**
 * The unread messages the account was notified about, a group for each room:
 * the homeserver's list, checked against what was read since, with what only
 * this device knows of.
 */
export const useNotificationRows = (mentions: boolean): NotificationRows => {
  const account = useAccount();
  const command = useCommand();
  const ignored = useIgnoredUsers();
  const { listed, revision: listedRevision } = useListedRooms();
  const view = `${account} ${mentions ? 'mentions' : 'all'}`;
  // Makes both of this device's reads old, for the user or after a read.
  const [stamp, setStamp] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const server = useServerList(mentions);
  const serverRows = useMemo(
    () => (server.data?.rows ?? NO_ROWS).filter((row) => listed.has(row.roomId) && isMessage(row)),
    [server.data?.rows, listed]
  );

  const local = useReadInTurn({
    view: [account, 'notifications-local'],
    input: useMemo(() => ({ revision: `${stamp}\n${listedRevision}` }), [stamp, listedRevision]),
    keep: FOR_GOOD,
    read: () => command('notifications.local', {}),
  });

  const checkInput = useMemo((): CheckInput => {
    const messages = serverRows.flatMap((row) => (row.read ? [] : notifiedSource(row) ?? []));
    const listedAt = new Map(
      messages.map(({ roomId }): [string, number] => [roomId, listed.get(roomId) ?? 0])
    );
    const revision = [
      stamp,
      ...messages.map(sourceKey),
      ...Array.from(listedAt, (entry) => entry.join(' ')),
    ].join('\n');
    return { revision, messages, listedAt };
  }, [serverRows, listed, stamp]);
  const check = useReadInTurn({
    view: [account, 'notifications-unread', mentions ? 'mentions' : 'all'],
    input: checkInput,
    enabled: server.data !== undefined,
    keep: FOR_GOOD,
    read: async ({ messages, listedAt }): Promise<StillUnreadAnswer> => {
      const unread =
        messages.length > 0 ? await command('notifications.stillUnread', { messages }) : [];
      const keys = messages.map(sourceKey);
      return {
        asked: new Set(keys),
        readNow: new Set(keys.filter((key, index) => !unread[index])),
        listedAt,
      };
    },
  });

  const { rows, checked } = useMemo(() => {
    const { read, unchecked, stale } = checkedRows(serverRows, check.data, listed);
    const unreadRows = markReadSince(withoutUnchecked(serverRows, unchecked), read);
    const own = (local.data ?? NO_ROWS).filter((row) => listed.has(row.roomId) && isMessage(row));
    return {
      rows: withoutIgnored(mergeNotifications(unreadRows, own, mentions), new Set(ignored)),
      checked: unchecked.size === 0 && stale.size === 0,
    };
  }, [serverRows, check.data, local.data, listed, mentions, ignored]);

  const reads = [server, local, check];
  const busy = refreshing || reads.some((read) => read.refreshing);
  // A page is asked for only once it is known what the ones before it show.
  const known = checked && reads.every((read) => read.current);
  const more = goesOn(server.data) && server.data?.more?.problem === undefined;
  const answered = !busy && !more && known;
  const error = reads.map((read) => read.error).find((one) => one !== undefined);
  const failed = error !== undefined && !busy;

  // Rows leave together with the word that there is nothing, not before it,
  // and once that was said nothing takes it back but a new row.
  const last = useRef<Shown>({ view, what: 'waiting', rows: NO_ROWS });
  const shown = useMemo((): Shown => {
    if (rows.length > 0) return { view, what: 'rows', rows };
    if (answered) return { view, what: 'none', rows };
    if (failed) return { view, what: 'failed', rows };
    const before = last.current;
    if (before.view !== view || before.what === 'failed') return { view, what: 'waiting', rows };
    if (before.what !== 'rows') return before;
    // What is gone for good does not stay: a room left, somebody ignored.
    const kept = withoutIgnored(
      before.rows.filter((row) => listed.has(row.roomId)),
      new Set(ignored)
    );
    return { view, what: kept.length > 0 ? 'rows' : 'gone', rows: kept };
  }, [rows, answered, failed, view, listed, ignored]);
  useEffect(() => {
    last.current = shown;
  }, [shown]);

  // The rooms are put in order until all of the first answers are there, and
  // keep their places from then on.
  const [placed, setPlaced] = useState<Placed>({ view, rooms: [], settled: false });
  const settled = placed.view === view && placed.settled && !refreshing;
  const groups = useMemo(
    () => groupByRoom(shown.rows, settled ? placed.rooms : undefined),
    [shown.rows, settled, placed.rooms]
  );
  const now: Placed = {
    view,
    rooms: groups.map(({ roomId }) => roomId),
    settled: settled || answered || failed,
  };
  if (
    placed.view !== now.view ||
    placed.settled !== now.settled ||
    !sameList(placed.rooms, now.rooms)
  ) {
    setPlaced(now);
  }

  const readServer = server.refetch;
  const readAgain = useCallback(async () => {
    await readServer();
    setStamp((before) => before + 1);
  }, [readServer]);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    await readAgain();
    setRefreshing(false);
  }, [readAgain]);

  return {
    what: shown.what,
    groups,
    unsupported: server.data?.unsupported === true,
    problem: error === undefined ? undefined : reasonOf(error),
    refresh,
    refreshing,
    tryAgain: () => reads.forEach((read) => read.error !== undefined && read.refetch()),
    readAgain,
    more: more && known,
    readingMore: isReadingMore(server.data),
    moreProblem: server.data?.more?.problem,
    readMore: server.readMore,
  };
};
