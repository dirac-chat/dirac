import React, { useMemo } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Spinner, Text, color } from 'folds';
import { useAtomValue } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import {
  Page,
  PageContent,
  PageContentCenter,
  PageHeader,
  PageHero,
  PageHeroSection,
} from '../../components/page';
import { RoomCard, RoomCardGrid } from '../../components/room-card';
import { RoomTopicViewer } from '../../components/room-topic-viewer';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { useSpaceId } from '../../hooks/useSpaceRooms';
import { useRoomSummary } from '../../hooks/useRooms';
import { useAccount, useCommand } from '../../../backend/hooks';
import { HierarchyRoom, LobbySection, lobbySections } from './hierarchy';

const PAGE_SIZE = 50;
/** More pages than any space needs; a homeserver that never stops is not followed forever. */
const MAX_PAGES = 20;

type HierarchyPage = {
  rooms?: HierarchyRoom[];
  next_batch?: string;
};

/**
 * What a space holds, as its homeserver lists it: its rooms and the spaces
 * below it with theirs, each with a way in. Arranging a space (adding,
 * removing, ordering) is not here yet.
 */
export function SpaceLobby() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);
  const account = useAccount();
  const command = useCommand();
  const allRooms = useAtomValue(allRoomsAtom);
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const screenSize = useScreenSizeContext();
  const setMobileNavOpen = useSetMobileNavOpen();

  const { data, isLoading, error } = useQuery({
    queryKey: [account, 'hierarchy', spaceId],
    // What is listed changes as rooms are added elsewhere; a look at the
    // lobby is a reason to ask again.
    staleTime: 0,
    queryFn: async () => {
      const rooms: HierarchyRoom[] = [];
      let from: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query: [string, string][] = [['limit', String(PAGE_SIZE)]];
        if (from) query.push(['from', from]);
        // eslint-disable-next-line no-await-in-loop
        const answer = (await command('raw.request', {
          method: 'GET',
          path: `/_matrix/client/v1/rooms/${encodeURIComponent(spaceId)}/hierarchy`,
          query,
        })) as HierarchyPage | null;
        rooms.push(...(answer?.rooms ?? []));
        from = answer?.next_batch;
        if (!from) break;
      }
      return rooms;
    },
  });

  const sections: LobbySection[] = useMemo(
    () => (data ? lobbySections(spaceId, data) : []),
    [spaceId, data]
  );
  const empty = sections.every((section) => section.children.length === 0);

  return (
    <Page>
      {screenSize === ScreenSize.Mobile && (
        <PageHeader>
          <Box shrink="No">
            <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          </Box>
        </PageHeader>
      )}
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="200" data-testid="space-lobby">
                <PageHeroSection>
                  <PageHero
                    icon={<Icon size="600" src={Icons.Flag} />}
                    title={space?.name ?? 'Lobby'}
                    subTitle={space?.topic ?? 'The rooms and spaces of this space.'}
                  />
                </PageHeroSection>
                {isLoading && (
                  <Box justifyContent="Center">
                    <Spinner variant="Secondary" size="600" />
                  </Box>
                )}
                {error && (
                  <Text style={{ color: color.Critical.Main }} align="Center">
                    {error instanceof Error ? error.message : 'Failed to load the space.'}
                  </Text>
                )}
                {data && empty && <Text align="Center">This space has no rooms yet.</Text>}
                <Box direction="Column" gap="700">
                  {sections
                    .filter((section) => section.children.length > 0)
                    .map((section) => (
                      <Box key={section.spaceId} direction="Column" gap="400">
                        <Text size="H4">
                          {section.spaceId === spaceId ? 'Rooms' : section.name}
                        </Text>
                        <RoomCardGrid>
                          {section.children.map(({ room, via }) => (
                            <RoomCard
                              key={room.room_id}
                              roomIdOrAlias={room.room_id}
                              allRooms={allRooms}
                              avatarUrl={room.avatar_url}
                              name={room.name ?? room.canonical_alias}
                              topic={room.topic}
                              memberCount={room.num_joined_members}
                              roomType={room.room_type}
                              viaServers={via}
                              onView={room.room_type === 'm.space' ? navigateSpace : navigateRoom}
                              renderTopicViewer={(name, topic, requestClose) => (
                                <RoomTopicViewer
                                  name={name}
                                  topic={topic}
                                  requestClose={requestClose}
                                />
                              )}
                            />
                          ))}
                        </RoomCardGrid>
                      </Box>
                    ))}
                </Box>
              </Box>
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
