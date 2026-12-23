import React, { ReactNode } from 'react';
import { Avatar, Box, Icon, IconSrc, Text } from 'folds';
import { NavItem, NavItemContent, NavLink } from '../../components/nav';

type ListEntryProps = {
  to: string;
  icon: IconSrc;
  name: string;
  selected: boolean;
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
  selected,
  highlight,
  children,
  'data-testid': testId,
}: ListEntryProps) {
  return (
    <NavItem highlight={highlight} aria-selected={selected} data-testid={testId}>
      <NavLink to={to}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={icon} size="100" filled={selected} />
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
