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
import { EventItem } from '../../../backend/protocol.gen';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';

export type EventReadersProps = {
  roomId: string;
  /** The event whose readers are shown, as it was when the list opened. */
  item: EventItem;
  requestClose: () => void;
};
export const EventReaders = as<'div', EventReadersProps>(
  ({ className, roomId, item, requestClose, ...props }, ref) => {
    const mediaUrl = useMediaUrl();
    const memberOf = useMembersOf(
      roomId,
      item.receipts.map((receipt) => receipt.userId)
    );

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
              {item.receipts.map(({ userId: readerId }) => {
                const member = memberOf(readerId);
                const name = memberName(member, readerId);

                return (
                  <MenuItem
                    key={readerId}
                    style={{ padding: `0 ${config.space.S200}` }}
                    radii="400"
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
