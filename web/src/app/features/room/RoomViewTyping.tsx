import React from 'react';
import { Avatar, Box, Icon, IconButton, Icons, Text, as } from 'folds';
import classNames from 'classnames';
import { TypingIndicator } from '../../components/typing-indicator';
import * as css from './RoomViewTyping.css';
import { UserAvatar } from '../../components/user-avatar';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useTypingUsers } from '../../hooks/useTypingUsers';
import { memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { othersCount } from '../../utils/othersCount';

const logDropError = (error: unknown) => {
  console.error('[RoomViewTyping] Failed to drop the typing status:', error);
};

export type RoomViewTypingProps = {
  roomId: string;
};
export const RoomViewTyping = as<'div', RoomViewTypingProps>(
  ({ className, roomId, ...props }, ref) => {
    const account = useAccount();
    const mediaUrl = useMediaUrl();
    const command = useCommand();
    // In the backend's order, which lasts: nobody moves, newcomers come last.
    const typing = useTypingUsers(roomId).filter((userId) => userId !== account);
    // Re-renders when a typing user's member entry arrives or changes.
    const memberOf = useMembersOf(roomId, typing);

    const typingUsers = typing.map((userId) => {
      const member = memberOf(userId);
      return {
        userId,
        name: memberNameWithId(member, userId),
        avatarUrl: mediaUrl(member?.avatarUrl, 48),
      };
    });

    if (typingUsers.length === 0) {
      return null;
    }

    const typingNames = typingUsers.map((u) => u.name);

    // Some homeservers never time a typing notice out, so the user can
    // dismiss the ones shown now, in the room and the room list, for as long
    // as the homeserver goes on naming them.
    const handleDropAll = () => {
      command('room.dropTyping', { roomId }).catch(logDropError);
    };

    return (
      <div style={{ position: 'relative' }}>
        <Box
          className={classNames(css.RoomViewTyping, className)}
          data-testid="room-view-typing"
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
                <b>{othersCount(typingNames.length - 3)}</b>
                <Text as="span" size="Inherit" priority="300">
                  {' are typing...'}
                </Text>
              </>
            )}
          </Text>
          <IconButton
            title="Dismiss typing indicator"
            size="300"
            radii="Pill"
            onClick={handleDropAll}
          >
            <Icon size="50" src={Icons.Cross} />
          </IconButton>
        </Box>
      </div>
    );
  }
);
