import React, { forwardRef, MouseEventHandler, useCallback, useMemo } from 'react';
import {
  Avatar,
  Box,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Menu,
  Scroll,
  Spinner,
  Text,
  toRem,
} from 'folds';
import * as css from './RoomPinMenu.css';
import { SequenceCard } from '../../../components/sequence-card';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { useAccount, useCommand, useStreamList, useStreamStatus } from '../../../../backend/hooks';
import { EventItem, Focus } from '../../../../backend/protocol.gen';
import { memberName, useMemberLookup } from '../../../hooks/useMembers';
import { UserAvatar } from '../../../components/user-avatar';
import { getEventDisplayBody } from '../../../utils/room';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { timeDayMonYear, timeHourMinute } from '../../../utils/time';
import { BreakWord, LineClamp3 } from '../../../styles/Text.css';

const PINNED: Focus = { t: 'pinned' };

/** What a pinned event says, in a line or three. */
const pinnedText = (item: EventItem): string => {
  const { body } = item;
  if (body.t === 'message' || body.t === 'sticker' || body.t === 'poll') {
    const content = body.content as Record<string, unknown> | null;
    return (content && getEventDisplayBody(body.eventType, content)) || 'A message';
  }
  if (body.t === 'redacted') return 'This message has been deleted';
  if (body.t === 'utd') return 'This message could not be decrypted';
  return 'An event';
};

type PinnedMessageActionProps = {
  onUnpin: () => Promise<unknown>;
};
function PinnedMessageAction({ onUnpin }: PinnedMessageActionProps) {
  const [unpinState, unpin] = useAsyncCallback(onUnpin);

  const handleUnpinClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    evt.stopPropagation();
    unpin().catch(() => undefined);
  };

  return (
    <IconButton
      variant="Secondary"
      size="300"
      radii="Pill"
      onClick={unpinState.status === AsyncStatus.Loading ? undefined : handleUnpinClick}
      aria-disabled={unpinState.status === AsyncStatus.Loading}
      aria-label="Unpin"
    >
      {unpinState.status === AsyncStatus.Loading ? (
        <Spinner size="100" />
      ) : (
        <Icon src={Icons.Cross} size="100" />
      )}
    </IconButton>
  );
}

type RoomPinMenuProps = {
  roomId: string;
  /** The pinned events, the one pinned first first. */
  pinnedEventIds: string[];
  canPinEvent: boolean;
  /** Shows a pinned event where it stands in the room. */
  onOpen: (eventId: string) => void;
  requestClose: () => void;
};

export const RoomPinMenu = forwardRef<HTMLDivElement, RoomPinMenuProps>(
  ({ roomId, pinnedEventIds, canPinEvent, onOpen, requestClose }, ref) => {
    const account = useAccount();
    const command = useCommand();
    const memberOf = useMemberLookup(roomId);
    const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
    const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');

    // The backend loads the pinned events themselves, wherever in the room's
    // history they are.
    const params = useMemo(() => ({ roomId, focus: PINNED, showHidden: false }), [roomId]);
    const items = useStreamList('timeline', params, account);
    const status = useStreamStatus('timeline', params, account);
    const byEventId = useMemo(() => {
      const events = new Map<string, EventItem>();
      items.forEach((item) => {
        if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
      });
      return events;
    }, [items]);
    // The latest pin comes first.
    const newestFirst = useMemo(() => Array.from(pinnedEventIds).reverse(), [pinnedEventIds]);

    const unpin = useCallback(
      (eventId: string) =>
        command('room.setState', {
          roomId,
          type: 'm.room.pinned_events',
          stateKey: '',
          content: { pinned: pinnedEventIds.filter((id) => id !== eventId) },
        }),
      [command, roomId, pinnedEventIds]
    );

    const handleOpen = (eventId: string) => {
      onOpen(eventId);
      requestClose();
    };

    return (
      <Menu ref={ref} className={css.PinMenu} data-testid="pin-menu">
        <Box grow="Yes" direction="Column">
          <Header className={css.PinMenuHeader} size="500">
            <Box grow="Yes">
              <Text size="H5">Pinned Messages</Text>
            </Box>
            <Box shrink="No">
              <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} size="400" />
              </IconButton>
            </Box>
          </Header>
          <Box grow="Yes">
            <Scroll size="300" hideTrack visibility="Hover">
              <Box className={css.PinMenuContent} direction="Column" gap="200">
                {newestFirst.map((eventId) => {
                  const item = byEventId.get(eventId);
                  return (
                    <SequenceCard
                      key={eventId}
                      style={{ padding: config.space.S400, borderRadius: config.radii.R300 }}
                      variant="SurfaceVariant"
                      gap="200"
                      alignItems="Start"
                      data-event-id={eventId}
                    >
                      <Box
                        as="button"
                        type="button"
                        grow="Yes"
                        direction="Column"
                        gap="200"
                        style={{ minWidth: 0, textAlign: 'left' }}
                        onClick={() => handleOpen(eventId)}
                      >
                        {item ? (
                          <>
                            <Box gap="200" alignItems="Center">
                              <Avatar size="200">
                                <UserAvatar
                                  userId={item.sender}
                                  src={
                                    memberOf(item.sender)?.avatarUrl ??
                                    item.senderProfile?.avatarUrl
                                  }
                                  alt={item.sender}
                                  renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                                />
                              </Avatar>
                              <Box grow="Yes" style={{ minWidth: 0 }}>
                                <Text as="span" size="T300" truncate>
                                  <b>
                                    {memberName(
                                      memberOf(item.sender) ?? item.senderProfile,
                                      item.sender
                                    )}
                                  </b>
                                </Text>
                              </Box>
                              <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
                                {`${timeDayMonYear(item.ts, dateFormatString)} ${timeHourMinute(
                                  item.ts,
                                  hour24Clock
                                )}`}
                              </Text>
                            </Box>
                            <Text as="span" size="T300" className={`${BreakWord} ${LineClamp3}`}>
                              {pinnedText(item)}
                            </Text>
                          </>
                        ) : (
                          <Text as="span" size="T300" priority="300">
                            {status === 'ready' ? 'This message is not available' : 'Loading...'}
                          </Text>
                        )}
                      </Box>
                      {canPinEvent && <PinnedMessageAction onUnpin={() => unpin(eventId)} />}
                    </SequenceCard>
                  );
                })}
                {newestFirst.length === 0 && (
                  <Box
                    className={ContainerColor({ variant: 'SurfaceVariant' })}
                    style={{
                      marginBottom: config.space.S200,
                      padding: `${config.space.S700} ${config.space.S400} ${toRem(60)}`,
                      borderRadius: config.radii.R300,
                    }}
                    grow="Yes"
                    direction="Column"
                    gap="400"
                    justifyContent="Center"
                    alignItems="Center"
                  >
                    <Icon src={Icons.Pin} size="600" />
                    <Box
                      style={{ maxWidth: toRem(300) }}
                      direction="Column"
                      gap="200"
                      alignItems="Center"
                    >
                      <Text size="H4" align="Center">
                        No Pinned Messages
                      </Text>
                      <Text size="T400" align="Center">
                        Users with sufficient power level can pin a messages from its context menu.
                      </Text>
                    </Box>
                  </Box>
                )}
                <div style={{ height: config.space.S100, flexShrink: 0 }} />
              </Box>
            </Scroll>
          </Box>
        </Box>
      </Menu>
    );
  }
);
