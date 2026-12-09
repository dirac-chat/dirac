// Message search beside the room: its state lives in the room's address,
// as the full-page search keeps its own in its address, so that Back,
// Forward, a reload and a link all keep it, and a result opened from it
// keeps the column open beside the room it opens.
import { createContext, useContext, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useRooms } from '../../../hooks/useRooms';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { useRecursiveChildRoomScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { useHomeRooms } from '../../../pages/client/home/useHomeRooms';

/** The results column's width: its widest, and its least, at which a result still reads well. */
export const SEARCH_COLUMN_MAX = 420;
export const SEARCH_COLUMN_MIN = 300;
/** The least the timeline goes down to beside the column, its composer still usable. */
export const TIMELINE_MIN = 380;
/** A timeline narrower than this has a phone's header: members, pins and mentions in its menu. */
export const COMPACT_HEADER_BELOW = 520;
/** The room's width (timeline and column) from which the column is offered beside it. */
export const SIDE_SEARCH_MIN = SEARCH_COLUMN_MIN + TIMELINE_MIN;
/** The room's width from which the header has room for the search bar. */
export const HEADER_BAR_MIN = 680;
/** The room's width, timeline and side column together, as last measured. */
export const RoomWidthContext = createContext(0);
export const useRoomWidth = () => useContext(RoomWidthContext);

/** Set while the search column is open beside the room. */
export const SIDE_PARAM = 'search';
/** Set to open the column with its full filters showing. */
export const FILTERS_PARAM = 'filters';

/** Every address parameter of a search, the column's own included. */
const SEARCH_PARAMS = [
  SIDE_PARAM,
  FILTERS_PARAM,
  'global',
  'mode',
  'term',
  'order',
  'rooms',
  'senders',
  'mentions',
  'reactions',
  'domains',
  'mentionedUser',
  'mentionedRoom',
  'has',
  'afterTs',
  'beforeTs',
  'at',
];

/** The room's address without the search beside it. */
export const withoutSideSearch = (params: URLSearchParams): URLSearchParams => {
  const next = new URLSearchParams(params);
  SEARCH_PARAMS.forEach((key) => next.delete(key));
  return next;
};

/**
 * What of the address a result opened from the column carries to the room it
 * opens: the search, not the thread or servers of the room it was in.
 */
export const sideSearchCarried = (search: string): string => {
  const params = new URLSearchParams(search);
  [...params.keys()].forEach((key) => {
    if (!SEARCH_PARAMS.includes(key)) params.delete(key);
  });
  params.delete(FILTERS_PARAM);
  const carried = params.toString();
  return carried ? `?${carried}` : '';
};

/** Whether the search column is open, and the address it reads. */
export const useSideSearch = () => {
  const [params] = useSearchParams();
  const location = useLocation();
  return { open: params.get(SIDE_PARAM) === '1', params, location };
};

/** The rooms "everywhere" means beside a room: its space's, or Home's. */
export const useSideSearchRooms = (): { rooms: string[]; scopeName: 'space' | 'home' } => {
  const spaceId = useSpaceIdOptionally();
  const roomStore = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const spaceRooms = useSpaceChildren(
    allRoomsAtom,
    spaceId ?? '',
    useRecursiveChildRoomScope(roomStore, mDirects, roomToParents)
  );
  const homeRooms = useHomeRooms();
  return useMemo(
    () =>
      spaceId ? { rooms: spaceRooms, scopeName: 'space' } : { rooms: homeRooms, scopeName: 'home' },
    [spaceId, spaceRooms, homeRooms]
  );
};
