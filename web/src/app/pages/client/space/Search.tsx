import React, { useRef } from 'react';
import { Box, Icon, Icons, Text, Scroll, IconButton } from 'folds';
import { useAtomValue } from 'jotai';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../../components/page';
import { MessageSearch } from '../../../features/message-search';
import { allOfScope } from '../../../features/message-search/filterValues';
import { useSpaceId } from '../../../hooks/useSpaceRooms';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { useRecursiveChildRoomScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { RunsOn } from '../../../styles/RunsOn.css';

function SpaceSearchContent({ spaceId }: { spaceId: string }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const space = useRoomSummary(spaceId);
  const roomStore = useRooms();
  const screenSize = useScreenSizeContext();
  const setMobileNavOpen = useSetMobileNavOpen();

  const mDirects = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const rooms = useSpaceChildren(
    allRoomsAtom,
    spaceId,
    useRecursiveChildRoomScope(roomStore, mDirects, roomToParents)
  );

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes" basis="No">
            {screenSize === ScreenSize.Mobile && (
              <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
                <Icon src={Icons.ArrowLeft} />
              </IconButton>
            )}
          </Box>
          <Box justifyContent="Center" alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.MessageSearch} />}
            <Text size="H3" truncate>
              Message Search
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>
      <Box style={{ position: 'relative' }} grow="Yes">
        <Scroll className={RunsOn} ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <MessageSearch
                defaultRoomsFilterName={allOfScope(space?.name || 'this space')}
                scope={`space:${spaceId}`}
                rooms={rooms}
                scrollRef={scrollRef}
              />
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}

export function SpaceSearch() {
  const spaceId = useSpaceId();
  return <SpaceSearchContent key={spaceId} spaceId={spaceId} />;
}
