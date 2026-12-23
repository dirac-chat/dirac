import { useCallback, useMemo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import { StateEvent } from '../../../types/matrix/room';
import { useRoomList } from '../../hooks/useRooms';
import { useRoomsDetails, roomPermissions } from '../../hooks/useRoomDetails';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { getMxIdServer } from '../../utils/matrix';
import { useSpaceChildState } from './spaceChildren';
import { useSpaceTree } from './useSpaceTree';
import { KnownRoom, useArranging } from './useArranging';
import { Entry, GroupView, groupViews } from './view';

/** How long "Join" goes on after the homeserver said yes, until the room is here. */
const ARRIVAL_MS = 15_000;

/** Everything the page of a space shows, and what can be done on it. */
export const useSpacePage = (spaceId: string) => {
  const account = useAccount();
  const command = useCommand();
  const replica = useReplica();
  const signIn = useSignIn();
  const rooms = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const roomList = useRoomList();
  const unread = useAtomValue(roomToUnreadAtom);
  const { groups, listings, retry } = useSpaceTree(spaceId);
  const { updateChild, removeChild } = useSpaceChildState();

  const spaceIds = useMemo(
    () => groups.filter((group) => group.rooms).map((group) => group.spaceId),
    [groups]
  );
  const details = useRoomsDetails(spaceIds);
  // Which spaces the account may change, and whom it may invite where.
  const changeable = useMemo(() => {
    const ids = new Set<string>();
    details.forEach((one, id) => {
      if (roomPermissions(one).stateEvent(StateEvent.SpaceChild, account)) ids.add(id);
    });
    return ids;
  }, [details, account]);
  const may = useCallback((id: string) => changeable.has(id), [changeable]);
  const own = details.get(spaceId);
  const mayInvite = !!own && roomPermissions(own).action('invite', account);

  // What was shown last, for what stays when a new answer fails.
  const unseen = useRef<ReadonlySet<string>>(new Set());
  const viewOf = useCallback(
    (shown: typeof groups): GroupView[] =>
      groupViews(
        shown,
        {
          room: (id) => rooms.get(id),
          unread,
          listings,
          wasUnseen: ({ roomId, parentId }) => unseen.current.has(`${parentId} ${roomId}`),
        },
        may
      ),
    // `roomList` is what says that a room in `rooms` has changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rooms, roomList, unread, listings, may]
  );

  const known = useCallback(
    (roomId: string): KnownRoom => {
      const room = rooms.get(roomId);
      if (room?.membership === 'joined') {
        return { name: room.name, joined: true, joinRule: room.joinRule };
      }
      let name: string | undefined;
      let joinRule: string | undefined;
      listings.forEach((listing) => {
        const listed = listing.rooms.get(roomId);
        name ??= listed?.name || listed?.alias;
        joinRule ??= listed?.joinRule;
      });
      return { name: name ?? 'the room', joined: false, joinRule };
    },
    [rooms, listings]
  );
  const arranging = useArranging({ groups, may, known });

  const view = useMemo(() => {
    const next = viewOf([...arranging.groups]);
    const ids = new Set<string>();
    next.forEach((group) =>
      [group.space, ...group.rooms].forEach(({ standing, parentId, roomId }) => {
        if (standing === 'unseen') ids.add(`${parentId} ${roomId}`);
      })
    );
    unseen.current = ids;
    return next;
  }, [viewOf, arranging.groups]);

  const latest = useRef({ groups, known });
  latest.current = { groups, known };
  const join = useCallback(
    async (parentId: string, roomId: string) => {
      const via = latest.current.groups
        .flatMap(({ link, rooms: links = [] }) => (link ? [link, ...links] : links))
        .find((link) => link.parentId === parentId && link.roomId === roomId)?.via;
      const server = getMxIdServer(roomId);
      await command('room.join', {
        idOrAlias: roomId,
        via: via ?? (server ? [server] : []),
      });
      // The row turns into a joined one when the room is here.
      await new Promise<void>((resolve) => {
        let stop = () => undefined as void;
        const timer = setTimeout(() => {
          stop();
          resolve();
        }, ARRIVAL_MS);
        const look = () => {
          if (rooms.get(roomId)?.membership !== 'joined') return;
          clearTimeout(timer);
          stop();
          resolve();
        };
        stop = rooms.subscribe(look);
        look();
      });
    },
    [command, rooms]
  );
  const suggest = useCallback(
    (parentId: string, roomId: string, suggested: boolean) =>
      updateChild(parentId, roomId, { suggested }),
    [updateChild]
  );
  const nameOf = useCallback((id: string) => latest.current.known(id).name, []);

  const space: Entry | undefined = view[0]?.space;
  return {
    space,
    groups: view,
    may,
    mayInvite,
    mayArrange: changeable.size > 0,
    retry,
    arranging,
    acts: useMemo(
      () => ({ join, suggest, remove: removeChild, nameOf }),
      [join, suggest, removeChild, nameOf]
    ),
  };
};
