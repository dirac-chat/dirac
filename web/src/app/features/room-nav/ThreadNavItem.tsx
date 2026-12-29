import React from 'react';
import { Avatar, Box, Icon, Icons, Text, toRem } from 'folds';
import { NavButton, NavItem, NavItemContent } from '../../components/nav';
import { UnreadBadge, UnreadBadgeCenter, unreadWords } from '../../components/unread-badge';
import { UserAvatar } from '../../components/user-avatar';

type ThreadNavItemProps = {
  threadRootId?: string;
  title: string;
  preview: string;
  selected: boolean;
  unread?: { total: number; highlight: number };
  latestSenderId?: string;
  latestSenderName?: string;
  latestSenderAvatarSrc?: string;
  onClick: () => void;
};

export function ThreadNavItem({
  threadRootId,
  title,
  preview,
  selected,
  unread,
  latestSenderId,
  latestSenderName,
  latestSenderAvatarSrc,
  onClick,
}: ThreadNavItemProps) {
  const previewLineHeight = 1.2;
  const previewMaxHeight = toRem(28);

  return (
    <NavItem
      variant="Background"
      radii="400"
      highlight={unread !== undefined}
      aria-selected={selected}
      data-thread-id={threadRootId}
      title={title}
      style={{ minHeight: toRem(54) }}
    >
      <NavButton onClick={onClick}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
            <Avatar size="300" radii="Pill" aria-hidden>
              {latestSenderId ? (
                <UserAvatar
                  userId={latestSenderId}
                  src={latestSenderAvatarSrc}
                  alt={latestSenderName ?? latestSenderId}
                  renderFallback={() => <Icon size="100" src={Icons.User} filled />}
                />
              ) : (
                <Icon src={Icons.Thread} size="100" filled={selected} />
              )}
            </Avatar>
            <Box as="span" grow="Yes" direction="Column" gap="100" style={{ minWidth: 0 }}>
              <Box as="span" alignItems="Center" gap="100" style={{ minWidth: 0 }}>
                <Icon src={Icons.Thread} size="50" />
                <Text
                  as="span"
                  size="T300"
                  priority={unread ? '400' : '300'}
                  truncate
                  style={{ lineHeight: 1.2 }}
                >
                  {title}
                </Text>
              </Box>
              <Box
                as="span"
                style={{
                  minWidth: 0,
                  maxHeight: previewMaxHeight,
                  overflow: 'hidden',
                  minHeight: previewMaxHeight,
                }}
              >
                <Text
                  as="span"
                  size="T200"
                  priority="300"
                  style={{
                    lineHeight: previewLineHeight,
                    whiteSpace: 'normal',
                    overflowWrap: 'anywhere',
                    wordBreak: 'break-word',
                  }}
                >
                  {preview}
                </Text>
              </Box>
            </Box>
            {unread && (
              <UnreadBadgeCenter>
                <UnreadBadge
                  highlight={unread.highlight > 0}
                  count={unread.total}
                  label={unreadWords(unread)}
                />
              </UnreadBadgeCenter>
            )}
          </Box>
        </NavItemContent>
      </NavButton>
    </NavItem>
  );
}
