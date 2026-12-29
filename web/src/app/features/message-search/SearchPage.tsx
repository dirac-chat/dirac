import React, { useRef } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { RunsOn } from '../../styles/RunsOn.css';
import { MessageSearch } from './MessageSearch';
import { allOfScope } from './filterValues';

type SearchPageProps = {
  rooms: string[];
  scope: string;
  /** What the place is called whose rooms these are. */
  placeName: string;
};

/** The page that searches the messages of Home's rooms, or of a space's. */
export function SearchPage({ rooms, scope, placeName }: SearchPageProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setMobileNavOpen = useSetMobileNavOpen();
  const scrollRef = useRef<HTMLDivElement>(null);

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
          {/* Two sides as wide as each other keep the title in the middle. */}
          <Box grow="Yes" basis="No">
            {phone && (
              <IconButton aria-label="Back" onClick={() => setMobileNavOpen(true)}>
                <Icon src={Icons.ArrowLeft} />
              </IconButton>
            )}
          </Box>
          <Box alignItems="Center" justifyContent="Center" gap="200" style={{ minWidth: 0 }}>
            {!phone && <Icon size="400" src={Icons.MessageSearch} />}
            <Text as="h1" size="H3" truncate>
              Message Search
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>
      <Box grow="Yes" style={{ position: 'relative' }}>
        <Scroll className={RunsOn} ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <MessageSearch
                rooms={rooms}
                scope={scope}
                defaultRoomsFilterName={allOfScope(placeName)}
                scrollRef={scrollRef}
              />
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
