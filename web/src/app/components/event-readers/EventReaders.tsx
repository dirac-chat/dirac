import React from 'react';
import classNames from 'classnames';
import {
  Avatar,
  Box,
  Header,
  Icon,
  IconButton,
  Icons,
  MenuItem,
  Scroll,
  Text,
  as,
  config,
} from 'folds';
import * as css from './EventReaders.css';
import { UserAvatar } from '../user-avatar';
import { EventItem, Focus } from '../../../backend/protocol.gen';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useOpenUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { getMouseEventCords } from '../../utils/dom';
import { useEventReaders } from './readers';
import { useAccount } from '../../../backend/hooks';

export type EventReadersProps = {
  roomId: string;
  /** The event whose readers are shown, as it was when the list opened. */
  item: EventItem;
  /** The timeline the event was shown in. */
  focus: Focus;
  requestClose: () => void;
};
type ReaderListProps = { roomId: string; readerIds: string[]; failed: boolean };
function ReaderList({ roomId, readerIds, failed }: ReaderListProps) {
  const mediaUrl = useMediaUrl();
  const openProfile = useOpenUserRoomProfile();
  const spaceId = useSpaceIdOptionally();
  const memberOf = useMembersOf(roomId, readerIds);

  return (
    <Box className={css.Content} direction="Column">
      {failed && (
        <Text size="T300" priority="300">
          Could not find out who has read this message.
        </Text>
      )}
      {readerIds.map((readerId) => {
        const member = memberOf(readerId);
        const name = memberName(member, readerId);

        return (
          <MenuItem
            key={readerId}
            style={{ padding: `0 ${config.space.S200}` }}
            radii="400"
            onClick={(event) => {
              openProfile(
                roomId,
                spaceId ?? undefined,
                readerId,
                getMouseEventCords(event.nativeEvent),
                'Bottom'
              );
            }}
            before={
              <Avatar size="200">
                <UserAvatar
                  userId={readerId}
                  src={mediaUrl(member?.avatarUrl, 100)}
                  alt={name}
                  renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                />
              </Avatar>
            }
          >
            <Text size="T400" truncate>
              {name}
            </Text>
          </MenuItem>
        );
      })}
    </Box>
  );
}

/** The readers of a sent event, followed while the list is open. */
function FollowedReaders({
  roomId,
  eventId,
  focus,
}: {
  roomId: string;
  eventId: string;
  focus: Focus;
}) {
  const { userIds, failed } = useEventReaders(roomId, eventId, focus);
  return <ReaderList roomId={roomId} readerIds={userIds} failed={failed} />;
}

export const EventReaders = as<'div', EventReadersProps>(
  ({ className, roomId, item, focus, requestClose, ...props }, ref) => {
    const account = useAccount();

    return (
      <Box
        className={classNames(css.EventReaders, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        <Header className={css.Header} variant="Surface" size="600">
          <Box grow="Yes">
            <Text size="H3">Seen by</Text>
          </Box>
          <IconButton size="300" onClick={requestClose} aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box grow="Yes">
          <Scroll visibility="Hover" hideTrack size="300">
            {item.eventId ? (
              <FollowedReaders roomId={roomId} eventId={item.eventId} focus={focus} />
            ) : (
              // A message still being sent has been read by its sender only.
              <ReaderList roomId={roomId} readerIds={[account]} failed={false} />
            )}
          </Scroll>
        </Box>
      </Box>
    );
  }
);
