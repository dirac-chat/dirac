import React, { useEffect, useState } from 'react';
import { Avatar, Box, Icon, IconButton, Icons, Text, as } from 'folds';
import classNames from 'classnames';
import { TypingIndicator } from '../../components/typing-indicator';
import * as css from './RoomViewTyping.css';
import { UserAvatar } from '../../components/user-avatar';
import { useAccount } from '../../../backend/hooks';
import { useTypingUsers } from '../../hooks/useTypingUsers';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';

const NOBODY: string[] = [];

export type RoomViewTypingProps = {
  roomId: string;
};
export const RoomViewTyping = as<'div', RoomViewTypingProps>(
  ({ className, roomId, ...props }, ref) => {
    const account = useAccount();
    const mediaUrl = useMediaUrl();
    const typing = useTypingUsers(roomId);
    // Re-renders when a typing user's member entry arrives or changes.
    const memberOf = useMembersOf(roomId, typing);
    // Some homeservers never time a typing notice out, so the user can
    // dismiss the ones shown now. A notice that arrives later shows again.
    const [dropped, setDropped] = useState<string[]>(NOBODY);

    const typingUsers = typing
      .filter((userId) => userId !== account && !dropped.includes(userId))
      .map((userId) => {
        const member = memberOf(userId);
        return {
          userId,
          name: memberName(member, userId),
          avatarUrl: mediaUrl(member?.avatarUrl, 48),
        };
      })
      .reverse();

    // A user who stopped typing is no longer dropped.
    useEffect(() => {
      setDropped((current) => {
        const next = current.filter((userId) => typing.includes(userId));
        return next.length === current.length ? current : next;
      });
    }, [typing]);

    if (typingUsers.length === 0) {
      return null;
    }

    const typingNames = typingUsers.map((u) => u.name);

    const handleDropAll = () => {
      setDropped(typing);
    };

    return (
      <div style={{ position: 'relative' }}>
        <Box
          className={classNames(css.RoomViewTyping, className)}
          alignItems="Center"
          gap="400"
          {...props}
          ref={ref}
        >
          <TypingIndicator />
          <Box shrink="No" gap="0" style={{ marginRight: '-4px' }}>
            {typingUsers.slice(0, 3).map((u) => (
              <Avatar key={u.userId} size="200" radii="Pill" style={{ marginRight: '-4px' }}>
                <UserAvatar
                  userId={u.userId}
                  src={u.avatarUrl}
                  alt={u.name}
                  renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                />
              </Avatar>
            ))}
          </Box>
          <Text className={css.TypingText} size="T300" truncate>
            {typingNames.length === 1 && (
              <>
                <b>{typingNames[0]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' is typing...'}
                </Text>
              </>
            )}
            {typingNames.length === 2 && (
              <>
                <b>{typingNames[0]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' and '}
                </Text>
                <b>{typingNames[1]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' are typing...'}
                </Text>
              </>
            )}
            {typingNames.length === 3 && (
              <>
                <b>{typingNames[0]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {', '}
                </Text>
                <b>{typingNames[1]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' and '}
                </Text>
                <b>{typingNames[2]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' are typing...'}
                </Text>
              </>
            )}
            {typingNames.length > 3 && (
              <>
                <b>{typingNames[0]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {', '}
                </Text>
                <b>{typingNames[1]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {', '}
                </Text>
                <b>{typingNames[2]}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' and '}
                </Text>
                <b>{typingNames.length - 3} others</b>
                <Text as="span" size="Inherit" priority="300">
                  {' are typing...'}
                </Text>
              </>
            )}
          </Text>
          <IconButton title="Drop Typing Status" size="300" radii="Pill" onClick={handleDropAll}>
            <Icon size="50" src={Icons.Cross} />
          </IconButton>
        </Box>
      </div>
    );
  }
);
