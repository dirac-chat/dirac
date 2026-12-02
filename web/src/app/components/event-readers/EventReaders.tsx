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
import { useAccount, useStreamList } from '../../../backend/hooks';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useOpenUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { getMouseEventCords } from '../../utils/dom';
import { readersOf } from './readers';

export type EventReadersProps = {
  roomId: string;
  /** The event whose readers are shown, as it was when the list opened. */
  item: EventItem;
  /** The timeline the event was shown in. */
  focus: Focus;
  requestClose: () => void;
};
export const EventReaders = as<'div', EventReadersProps>(
  ({ className, roomId, item, focus, requestClose, ...props }, ref) => {
    const mediaUrl = useMediaUrl();
    const account = useAccount();
    const openProfile = useOpenUserRoomProfile();
    const spaceId = useSpaceIdOptionally();
    const [showHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
    // The same stream the timeline shows: whoever has read past the event
    // has seen it too.
    const items = useStreamList(
      'timeline',
      { roomId, focus, showHidden: showHiddenEvents },
      account
    );
    const readerIds = readersOf(items, item);
    const memberOf = useMembersOf(roomId, readerIds);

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
          <IconButton size="300" onClick={requestClose}>
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box grow="Yes">
          <Scroll visibility="Hover" hideTrack size="300">
            <Box className={css.Content} direction="Column">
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
          </Scroll>
        </Box>
      </Box>
    );
  }
);
