import React, { ReactNode } from 'react';
import { Avatar, Box, Icon, IconSrc, Text } from 'folds';
import { useMatch } from 'react-router-dom';
import { NavItem, NavItemContent, NavLink } from '../../components/nav';

type ListEntryProps = {
  /** The page, as one of the app's own path functions gives it. */
  to: string;
  icon: IconSrc;
  name: string;
  /** Whether something on the page is unread. */
  highlight?: boolean;
  /** What stands at its right. */
  children?: ReactNode;
  'data-testid'?: string;
};
/** A page at the top of a list, above its rooms. */
export function ListEntry({
  to,
  icon,
  name,
  highlight,
  children,
  'data-testid': testId,
}: ListEntryProps) {
  // The router compares the address as it reads, not as it is written.
  const open = useMatch({ path: decodeURIComponent(to), end: false }) !== null;
  return (
    <NavItem highlight={highlight} aria-selected={open} data-testid={testId}>
      <NavLink to={to}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={icon} size="100" filled={open} />
            </Avatar>
            <Box as="span" grow="Yes">
              <Text as="span" size="Inherit" truncate>
                {name}
              </Text>
            </Box>
            {children}
          </Box>
        </NavItemContent>
      </NavLink>
    </NavItem>
  );
}
