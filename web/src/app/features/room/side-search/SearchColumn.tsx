import React, { KeyboardEvent, useCallback, useMemo, useRef, useState } from 'react';
import { Box, Header, Icon, IconButton, Icons, Scroll, Text, config, toRem } from 'folds';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { memberName, useMembers } from '../../../hooks/useMembers';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { allOfScope } from '../../message-search/filterValues';
import { SearchNamesContext } from '../../message-search/SearchFilters';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { aliasOrRoomId } from '../../../state/rooms';
import { getHomeSearchPath, getSpaceSearchPath } from '../../../pages/pathUtils';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import * as membersCss from '../MembersDrawer.css';
import { HeaderSearchBar } from './HeaderSearchBar';
import { MergedSearch } from './MergedSearch';
import { overlayOpen } from '../../../utils/dom';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';
import {
  SEARCH_COLUMN_MAX,
  SEARCH_COLUMN_MIN,
  TIMELINE_MIN,
  focusComposer,
  fullPageSearch,
  useGlobalRooms,
  useSideSearchRooms,
  withoutSideSearch,
} from './sideSearch';

/**
 * Wider than the member list, whose place it takes: results need the room.
 * It narrows before the timeline does, down to its least, and the timeline
 * then down to its own.
 */
const SEARCH_COLUMN_WIDTH = `clamp(${toRem(SEARCH_COLUMN_MIN)}, calc(100% - ${toRem(
  TIMELINE_MIN
)}), ${toRem(SEARCH_COLUMN_MAX)})`;

type SearchColumnProps = {
  room: RoomSummary;
  direct: boolean;
};

/**
 * The results of a search beside the room, in a column over the member
 * list's place: the header's search bar stays above them, the timeline
 * narrows beside them, and a result opened jumps in the timeline while the
 * column stays.
 */
export function SearchColumn({ room, direct }: SearchColumnProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // The list mounts once its scroll element is there: it finds it from its
  // first effects on, to put itself back where it was left.
  const [scrollShown, setScrollShown] = useState(false);
  const attachScroll = useCallback((element: HTMLDivElement | null) => {
    scrollRef.current = element;
    setScrollShown(!!element);
  }, []);
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const spaceId = useSpaceIdOptionally();
  const roomStore = useRooms();
  const { rooms, scopeName } = useSideSearchRooms();
  const globalRooms = useGlobalRooms();
  const global = params.get('global') === 'true';
  const scope = useMemo(() => {
    const within = global ? globalRooms : rooms;
    return within.includes(room.roomId) ? within : [...within, room.roomId];
  }, [global, globalRooms, rooms, room.roomId]);
  const members = useMembers(room.roomId);
  const people = useMemo(() => members.map((member) => member.userId), [members]);
  const space = useRoomSummary(spaceId ?? '');
  // People picked as filters, by the names the room knows them by.
  const nameOf = useCallback(
    (userId: string) =>
      memberName(
        members.find((member) => member.userId === userId),
        userId
      ),
    [members]
  );
  const close = () =>
    navigate(
      { pathname: location.pathname, search: `?${withoutSideSearch(params).toString()}` },
      { replace: true }
    );
  // Escape with the focus in the results closes them, unless something
  // open over them (a menu, the filters, a picker) takes it; the bar above
  // handles its own.
  const columnRef = useRef<HTMLDivElement>(null);
  const overOpen = useRef(false);
  const noteOverlay = (event: KeyboardEvent) => {
    if (event.key === 'Escape') overOpen.current = overlayOpen();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || overOpen.current || escapeTaken(event.nativeEvent)) return;
    if (!columnRef.current?.contains(event.target as Node)) return;
    takeEscape(event.nativeEvent);
    close();
    focusComposer();
  };
  const fullPage = () => {
    const path = spaceId
      ? getSpaceSearchPath(aliasOrRoomId(roomStore, spaceId))
      : getHomeSearchPath();
    navigate(`${path}?${fullPageSearch(params)}`);
  };

  // Both searches as one list, over the whole scope or the rooms picked
  // (the room itself, by default outside a space). Nothing sent yet: the
  // bar above is the whole of it.
  let body = (
    <Box justifyContent="SpaceBetween" alignItems="Center" gap="200">
      <Text size="T300" priority="300">
        Results show here, beside the room.
      </Text>
      <IconButton
        size="300"
        radii="300"
        variant="SurfaceVariant"
        aria-label="Close the search"
        onClick={close}
      >
        <Icon size="100" src={Icons.Cross} />
      </IconButton>
    </Box>
  );
  if (params.has('mode')) {
    body = (
      <SearchNamesContext.Provider value={nameOf}>
        <MergedSearch
          rooms={scope}
          defaultRoomsFilterName={allOfScope(
            scopeName === 'space' ? space?.name || 'this space' : 'Home'
          )}
          people={people}
          scrollRef={scrollRef}
          onClose={close}
          onFullPage={fullPage}
        />
      </SearchNamesContext.Provider>
    );
  }

  return (
    <Box
      direction="Column"
      shrink="No"
      data-testid="search-column"
      ref={columnRef}
      onKeyDownCapture={noteOverlay}
      onKeyDown={onKeyDown}
      style={{ width: SEARCH_COLUMN_WIDTH, height: '100%' }}
    >
      <Header
        className={membersCss.MembersDrawerHeader}
        variant="Background"
        size="600"
        style={{ paddingRight: config.space.S300 }}
      >
        <HeaderSearchBar
          key={room.roomId}
          room={room}
          direct={direct}
          // Opened empty from the header's search button: typed into at once.
          autoFocus={!params.has('mode')}
        />
      </Header>
      <Box grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
        <Scroll ref={attachScroll} hideTrack visibility="Hover">
          <Box
            direction="Column"
            style={{ padding: `${config.space.S300} ${config.space.S300} ${config.space.S500}` }}
          >
            {scrollShown && body}
          </Box>
        </Scroll>
      </Box>
    </Box>
  );
}
