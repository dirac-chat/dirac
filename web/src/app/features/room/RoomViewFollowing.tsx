import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Box,
  Icon,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
  as,
  config,
} from 'folds';
import { Room, Thread } from 'matrix-js-sdk';
import classNames from 'classnames';
import FocusTrap from 'focus-trap-react';

import { getMemberDisplayName } from '../../utils/room';
import { getMxIdLocalPart } from '../../utils/matrix';
import * as css from './RoomViewFollowing.css';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useRoomLatestRenderedEvent } from '../../hooks/useRoomLatestRenderedEvent';
import { useRoomEventReaders } from '../../hooks/useRoomEventReaders';
import { EventReaders } from '../../components/event-readers';
import { stopPropagation } from '../../utils/keyboard';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { UserAvatar } from '../../components/user-avatar';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';

const FOLLOWING_AVATAR_LIMIT = 16;

type FollowingReader = {
  readerId: string;
  name: string;
  avatarUrl?: string;
};

const isSameReaderOrder = (a: string[], b: string[]) =>
  a.length === b.length && a.every((readerId, index) => readerId === b[index]);

export function RoomViewFollowingPlaceholder() {
  return <div className={css.RoomViewFollowingPlaceholder} />;
}

export type RoomViewFollowingProps = {
  room: Room;
  thread?: Thread | null;
};
export const RoomViewFollowing = as<'div', RoomViewFollowingProps>(
  ({ className, room, thread, ...props }, ref) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
    const [followingConversationAvatarStack] = useSetting(
      settingsAtom,
      'followingConversationAvatarStack'
    );
    const [open, setOpen] = useState(false);
    const latestEvent = useRoomLatestRenderedEvent(room, thread);
    const eventId = latestEvent?.getId();
    const latestEventReaders = useRoomEventReaders(room, latestEvent?.getId(), thread);
    const readers: FollowingReader[] = latestEventReaders
      .filter((readerId) => readerId !== mx.getUserId())
      .map((readerId) => {
        const avatarMxcUrl = room.getMember(readerId)?.getMxcAvatarUrl();
        const avatarUrl = avatarMxcUrl
          ? mx.mxcUrlToHttp(avatarMxcUrl, 32, 32, 'crop', undefined, false, useAuthentication) ??
            undefined
          : undefined;
        return {
          readerId,
          name: getMemberDisplayName(room, readerId) ?? getMxIdLocalPart(readerId) ?? readerId,
          avatarUrl,
        };
      });
    const names = readers.map((reader) => reader.name);
    const incomingReaderOrder = readers.map((reader) => reader.readerId).reverse();
    const previousEventIdRef = useRef<string | undefined>(eventId);
    const [stableReaderOrder, setStableReaderOrder] = useState<string[]>(incomingReaderOrder);

    useEffect(() => {
      setStableReaderOrder((prev) => {
        if (!eventId) {
          previousEventIdRef.current = undefined;
          return prev.length === 0 ? prev : [];
        }

        if (previousEventIdRef.current !== eventId) {
          previousEventIdRef.current = eventId;
          return isSameReaderOrder(prev, incomingReaderOrder) ? prev : incomingReaderOrder;
        }

        const incomingSet = new Set(incomingReaderOrder);
        const kept = prev.filter((readerId) => incomingSet.has(readerId));
        const keptSet = new Set(kept);
        const added = incomingReaderOrder.filter((readerId) => !keptSet.has(readerId));
        const next = [...added, ...kept];

        return isSameReaderOrder(prev, next) ? prev : next;
      });
    }, [eventId, incomingReaderOrder]);

    const orderedReaderIds =
      previousEventIdRef.current !== eventId ? incomingReaderOrder : stableReaderOrder;
    const readersMap = useMemo(
      () => new Map(readers.map((reader) => [reader.readerId, reader] as const)),
      [readers]
    );
    const avatarReaders = orderedReaderIds
      .map((readerId) => readersMap.get(readerId))
      .filter((reader): reader is FollowingReader => !!reader)
      .slice(0, FOLLOWING_AVATAR_LIMIT);


    return (
      <>
        {eventId && (
          <Overlay open={open} backdrop={<OverlayBackdrop />}>
            <OverlayCenter>
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setOpen(false),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Modal variant="Surface" size="300">
                  <EventReaders
                    room={room}
                    thread={thread}
                    eventId={eventId}
                    requestClose={() => setOpen(false)}
                  />
                </Modal>
              </FocusTrap>
            </OverlayCenter>
          </Overlay>
        )}
        <Box
          as={names.length > 0 ? 'button' : 'div'}
          onClick={names.length > 0 ? () => setOpen(true) : undefined}
          className={classNames(
            css.RoomViewFollowing({
              clickable: names.length > 0,
              avatarStack: followingConversationAvatarStack,
            }),
            className
          )}
          alignItems="Center"
          justifyContent={followingConversationAvatarStack ? 'Center' : 'End'}
          gap={followingConversationAvatarStack ? '0' : '200'}
          title={names.length > 0 ? 'Show read receipts' : undefined}
          aria-label={
            names.length > 0
              ? 'Show users following the conversation'
              : undefined
          }
          {...props}
          ref={ref}
        >
          {names.length > 0 && (
            followingConversationAvatarStack ? (
              <Box className={css.ReadersAvatarStack} alignItems="Center">
                {avatarReaders.map((reader, index) => (
                  <Avatar
                    key={reader.readerId}
                    className={css.ReaderAvatar}
                    size="200"
                    radii="Pill"
                    style={{ zIndex: avatarReaders.length - index }}
                    title={reader.name}
                  >
                    <UserAvatar
                      userId={reader.readerId}
                      src={reader.avatarUrl}
                      alt={reader.name}
                      renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                    />
                  </Avatar>
                ))}
              </Box>
            ) : (
              <>
                <Icon style={{ opacity: config.opacity.P300 }} size="100" src={Icons.CheckTwice} />
                <Text size="T300" truncate>
                  {names.length === 1 && (
                    <>
                      <b>{names[0]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' is following the conversation.'}
                      </Text>
                    </>
                  )}
                  {names.length === 2 && (
                    <>
                      <b>{names[0]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' and '}
                      </Text>
                      <b>{names[1]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' are following the conversation.'}
                      </Text>
                    </>
                  )}
                  {names.length === 3 && (
                    <>
                      <b>{names[0]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {', '}
                      </Text>
                      <b>{names[1]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' and '}
                      </Text>
                      <b>{names[2]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' are following the conversation.'}
                      </Text>
                    </>
                  )}
                  {names.length > 3 && (
                    <>
                      <b>{names[0]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {', '}
                      </Text>
                      <b>{names[1]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {', '}
                      </Text>
                      <b>{names[2]}</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' and '}
                      </Text>
                      <b>{names.length - 3} others</b>
                      <Text as="span" size="Inherit" priority="300">
                        {' are following the conversation.'}
                      </Text>
                    </>
                  )}
                </Text>
              </>
            )
          )}
        </Box>
      </>
    );
  }
);
