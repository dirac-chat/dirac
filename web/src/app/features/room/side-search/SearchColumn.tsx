import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Box, Header, Icon, IconButton, Icons, Scroll, Text, config, toRem } from 'folds';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { MessageSearch } from '../../message-search';
import { useRooms } from '../../../hooks/useRooms';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { aliasOrRoomId } from '../../../state/rooms';
import { getHomeSearchPath, getSpaceSearchPath } from '../../../pages/pathUtils';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import * as membersCss from '../MembersDrawer.css';
import { HeaderSearchBar } from './HeaderSearchBar';
import { MergedSearch } from './MergedSearch';
import {
  SEARCH_COLUMN_MAX,
  SEARCH_COLUMN_MIN,
  TIMELINE_MIN,
  fullPageSearch,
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
  const scope = useMemo(
    () => (rooms.includes(room.roomId) ? rooms : [...rooms, room.roomId]),
    [rooms, room.roomId]
  );
  const close = () =>
    navigate(
      { pathname: location.pathname, search: `?${withoutSideSearch(params).toString()}` },
      { replace: true }
    );
  const fullPage = () => {
    const path = spaceId
      ? getSpaceSearchPath(aliasOrRoomId(roomStore, spaceId))
      : getHomeSearchPath();
    navigate(`${path}?${fullPageSearch(params)}`);
  };

  // A whole space: both searches as one list. One room: that room's search.
  // Nothing sent yet: the bar above is the whole of it.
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
  if (params.has('mode') && !params.get('rooms')) {
    body = (
      <MergedSearch rooms={scope} scrollRef={scrollRef} onClose={close} onFullPage={fullPage} />
    );
  } else if (params.has('mode')) {
    body = (
      <MessageSearch
        defaultRoomsFilterName={scopeName === 'space' ? 'Space' : 'Home'}
        rooms={scope}
        scrollRef={scrollRef}
        column={{ onClose: close, onFullPage: fullPage }}
      />
    );
  }

  return (
    <Box
      direction="Column"
      shrink="No"
      data-testid="search-column"
      style={{ width: SEARCH_COLUMN_WIDTH, height: '100%' }}
    >
      <Header
        className={membersCss.MembersDrawerHeader}
        variant="Background"
        size="600"
        style={{ paddingRight: config.space.S300 }}
      >
        <HeaderSearchBar
          key={location.search}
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
