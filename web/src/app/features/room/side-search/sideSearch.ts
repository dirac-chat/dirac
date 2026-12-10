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
/** Whether the column fits beside the timeline in a room this wide (0: not measured yet). */
export const sideSearchFits = (roomWidth: number): boolean =>
  roomWidth === 0 || roomWidth >= SIDE_SEARCH_MIN;
/** The room's width, timeline and side column together, as last measured. */
export const RoomWidthContext = createContext(0);
export const useRoomWidth = () => useContext(RoomWidthContext);

/** The chips the search bar shows at most before the rest are counted in one. */
const CHIPS_SHOWN = 2;
/**
 * The most a chip takes (its label is cut at about twelve characters), and what
 * the rest of the bar keeps (icon, typed text, "+N", Clear). A chip is shown
 * whole or not at all: what does not fit is counted in "+N".
 */
const CHIP_ROOM = 150;
const BAR_KEEPS = 230;
/** The chips a search bar this wide shows (0: not measured yet): fewer as it narrows, the rest in "+N". */
export const chipsFitting = (barWidth: number): number =>
  barWidth === 0
    ? CHIPS_SHOWN
    : Math.max(0, Math.min(CHIPS_SHOWN, Math.floor((barWidth - BAR_KEEPS) / CHIP_ROOM)));

/** Gives the focus back to the room's composer, as a search closed leaves it. */
export const focusComposer = () => {
  const composer = document.querySelector<HTMLElement>(
    '[data-room-composer] [contenteditable="true"]'
  );
  composer?.focus();
};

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
export const sideSearchCarried = (search: string, opened?: string): string => {
  const params = new URLSearchParams(search);
  [...params.keys()].forEach((key) => {
    if (!SEARCH_PARAMS.includes(key)) params.delete(key);
  });
  params.delete(FILTERS_PARAM);
  // The result opened is the list's cursor there too: a reload of the room
  // it opened shows the list on it.
  if (opened) params.set('at', opened);
  const carried = params.toString();
  return carried ? `?${carried}` : '';
};

/**
 * The same search on the full-page search: every parameter of it, without
 * the column's own or the room's thread and servers.
 */
export const fullPageSearch = (params: URLSearchParams): string => {
  const next = new URLSearchParams(params);
  [SIDE_PARAM, FILTERS_PARAM, 'thread', 'via'].forEach((key) => next.delete(key));
  return next.toString();
};

/**
 * Whether the search column is open, and the address it reads. Its address
 * outlasts a window narrowed below the width that fits it: the column then
 * steps aside (`shown`) and comes back as the window widens.
 */
export const useSideSearch = () => {
  const [params] = useSearchParams();
  const location = useLocation();
  const roomWidth = useRoomWidth();
  const open = params.get(SIDE_PARAM) === '1';
  return { open, shown: open && sideSearchFits(roomWidth), params, location };
};

/** Every joined room that is not a space or a direct chat: what "Global" searches. */
export const useGlobalRooms = (): string[] => {
  const roomStore = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const joined = useAtomValue(allRoomsAtom);
  return useMemo(
    () =>
      joined.filter((roomId) => {
        const room = roomStore.get(roomId);
        return !!room && !room.isSpace && !mDirects.has(roomId);
      }),
    [joined, roomStore, mDirects]
  );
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
