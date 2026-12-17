import React, { useEffect, useState } from 'react';
import { Avatar, Box, Icon, IconButton, Icons, Text, as } from 'folds';
import classNames from 'classnames';
import { TypingIndicator } from '../../components/typing-indicator';
import * as css from './RoomViewTyping.css';
import { UserAvatar } from '../../components/user-avatar';
import { useAccount } from '../../../backend/hooks';
import { useRoomTyping } from '../../hooks/useTypingUsers';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { Dropped, dropAll, followDropped, typingLine } from '../../hooks/typingDropped';

const NOBODY_DROPPED: Dropped = new Map();

export type RoomViewTypingProps = {
  roomId: string;
};
export const RoomViewTyping = as<'div', RoomViewTypingProps>(
  ({ className, roomId, ...props }, ref) => {
    const account = useAccount();
    const mediaUrl = useMediaUrl();
    const shown = useRoomTyping(roomId);
    // Some homeservers never time a typing notice out, so the user can
    // dismiss the ones shown now. Someone the homeserver names anew shows
    // again.
    const [dropped, setDropped] = useState<Dropped>(NOBODY_DROPPED);
    const typing = typingLine(shown, dropped).filter((userId) => userId !== account);
    // Re-renders when a typing user's member entry arrives or changes.
    const memberOf = useMembersOf(roomId, typing);

    const typingUsers = typing
      .map((userId) => {
        const member = memberOf(userId);
        return {
          userId,
          name: memberName(member, userId),
          avatarUrl: mediaUrl(member?.avatarUrl, 48),
        };
      })
      .reverse();

    useEffect(() => {
      setDropped((current) => followDropped(current, shown));
    }, [shown]);

    if (typingUsers.length === 0) {
      return null;
    }

    const typingNames = typingUsers.map((u) => u.name);

    const handleDropAll = () => {
      setDropped(dropAll(shown));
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
