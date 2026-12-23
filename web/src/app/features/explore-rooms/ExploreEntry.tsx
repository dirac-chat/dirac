import React from 'react';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { useMatch } from 'react-router-dom';
import { useAccount } from '../../../backend/hooks';
import { NavItem, NavItemContent, NavLink } from '../../components/nav';
import { useClientConfig } from '../../hooks/useClientConfig';
import { getExplorePath } from '../../pages/pathUtils';
import { exploreStartPath } from './place';

/** The page's name, wherever there is a way to it. */
export const EXPLORE_ROOMS = 'Explore Rooms';

/** The way to the page in the Home list. */
export function ExploreEntry() {
  const config = useClientConfig();
  const account = useAccount();
  const selected = useMatch({ path: getExplorePath(), end: false }) !== null;
  return (
    <NavItem
      variant="Background"
      radii="400"
      aria-selected={selected}
      data-testid="home-explore-rooms"
    >
      <NavLink to={exploreStartPath(config, account)}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={Icons.Explore} size="100" filled={selected} />
            </Avatar>
            <Box as="span" grow="Yes">
              <Text as="span" size="Inherit" truncate>
                {EXPLORE_ROOMS}
              </Text>
            </Box>
          </Box>
        </NavItemContent>
      </NavLink>
    </NavItem>
  );
}
