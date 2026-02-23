import React from 'react';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { NavButton, NavItem, NavItemContent } from '../../components/nav';
import { UnreadBadge, UnreadBadgeCenter } from '../../components/unread-badge';
import { UserAvatar } from '../../components/user-avatar';

type ThreadNavItemProps = {
  title: string;
  preview: string;
  selected: boolean;
  unread: number;
  latestSenderId?: string;
  latestSenderAvatarSrc?: string;
  onClick: () => void;
};

export function ThreadNavItem({
  title,
  preview,
  selected,
  unread,
  latestSenderId,
  latestSenderAvatarSrc,
  onClick,
}: ThreadNavItemProps) {
  return (
    <NavItem
      variant="Background"
      radii="400"
      highlight={unread > 0}
      aria-selected={selected}
      title={title}
    >
      <NavButton onClick={onClick}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={Icons.Thread} size="100" filled={selected} />
            </Avatar>
            <Box as="span" grow="Yes" direction="Column" style={{ minWidth: 0 }}>
              <Text
                as="span"
                size="T300"
                priority={unread > 0 ? '400' : '300'}
                truncate
                style={{ lineHeight: 1.2 }}
              >
                {title}
              </Text>
              <Text as="span" size="T200" priority="300" truncate style={{ lineHeight: 1.2 }}>
                {preview}
              </Text>
            </Box>
            {latestSenderId && (
              <Avatar size="200" radii="Pill">
                <UserAvatar
                  userId={latestSenderId}
                  src={latestSenderAvatarSrc}
                  alt={latestSenderId}
                  renderFallback={() => <Icon size="100" src={Icons.User} filled />}
                />
              </Avatar>
            )}
            {unread > 0 && (
              <UnreadBadgeCenter>
                <UnreadBadge highlight={false} count={unread} />
              </UnreadBadgeCenter>
            )}
          </Box>
        </NavItemContent>
      </NavButton>
    </NavItem>
  );
}
