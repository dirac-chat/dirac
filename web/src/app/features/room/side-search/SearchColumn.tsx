import React, { useMemo, useRef } from 'react';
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
import { FILTERS_PARAM, SIDE_PARAM, useSideSearchRooms, withoutSideSearch } from './sideSearch';

/** Wider than the member list, whose place it takes: results need the room. */
export const SEARCH_COLUMN_WIDTH = toRem(420);

type SearchColumnProps = {
  room: RoomSummary;
  direct: boolean;
  /** Over the room in a narrow window, where the header has no bar. */
  overlay?: boolean;
};

/**
 * The results of a search beside the room, in a column over the member
 * list's place: the header's search bar stays above them, the timeline
 * narrows beside them, and a result opened jumps in the timeline while the
 * column stays.
 */
export function SearchColumn({ room, direct, overlay }: SearchColumnProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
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
    const next = new URLSearchParams(params);
    next.delete(SIDE_PARAM);
    next.delete(FILTERS_PARAM);
    next.delete('thread');
    next.delete('via');
    const path = spaceId
      ? getSpaceSearchPath(aliasOrRoomId(roomStore, spaceId))
      : getHomeSearchPath();
    navigate(`${path}?${next.toString()}`);
  };

  return (
    <Box
      direction="Column"
      shrink="No"
      data-testid="search-column"
      style={{ width: SEARCH_COLUMN_WIDTH, maxWidth: '100%', height: '100%' }}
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
          autoFocus={overlay && !params.get('term')}
        />
      </Header>
      <Box grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
        <Scroll ref={scrollRef} hideTrack visibility="Hover">
          <Box
            direction="Column"
            style={{ padding: `${config.space.S300} ${config.space.S300} ${config.space.S500}` }}
          >
            {params.has('mode') ? (
              <MessageSearch
                defaultRoomsFilterName={scopeName === 'space' ? 'Space' : 'Home'}
                rooms={scope}
                scrollRef={scrollRef}
                column={{ onClose: close, onFullPage: fullPage }}
              />
            ) : (
              // Opened before anything was searched: the bar above is the whole of it.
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
            )}
          </Box>
        </Scroll>
      </Box>
    </Box>
  );
}
