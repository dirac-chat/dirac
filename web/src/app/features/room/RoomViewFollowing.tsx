import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Box, Icon, Icons, Text, as, config } from 'folds';
import classNames from 'classnames';

import * as css from './RoomViewFollowing.css';
import { EventReaders } from '../../components/event-readers';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { UserAvatar } from '../../components/user-avatar';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { EventItem, Focus } from '../../../backend/protocol.gen';
import { useAccount, useStreamList } from '../../../backend/hooks';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';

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
  roomId: string;
  focus: Focus;
};
export const RoomViewFollowing = as<'div', RoomViewFollowingProps>(
  ({ className, roomId, focus, ...props }, ref) => {
    const account = useAccount();
    const mediaUrl = useMediaUrl();
    const [followingConversationAvatarStack] = useSetting(
      settingsAtom,
      'followingConversationAvatarStack'
    );
    const [showHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
    const [open, setOpen] = useState(false);
    // The same stream the timeline shows, so nothing is loaded twice.
    const items = useStreamList(
      'timeline',
      { roomId, focus, showHidden: showHiddenEvents },
      account
    );
    const latestEvent = useMemo(() => {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const entry = items[index];
        if (entry.kind === 'event' && entry.eventId) return entry as EventItem;
      }
      return undefined;
    }, [items]);
    const eventId = latestEvent?.eventId;
    const readerIds = (latestEvent?.receipts ?? [])
      .map((receipt) => receipt.userId)
      .filter((userId) => userId !== account);
    // Re-renders when a reader's member entry arrives or changes: the
    // timeline is often there before the member list.
    const memberOf = useMembersOf(roomId, readerIds);
    const readers: FollowingReader[] = readerIds.map((readerId) => {
      const member = memberOf(readerId);
      return {
        readerId,
        name: memberName(member, readerId),
        avatarUrl: mediaUrl(member?.avatarUrl, 32),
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
        {latestEvent && open && (
          <DrawerOrModal open requestClose={() => setOpen(false)} scope="following-read-receipts">
            <EventReaders
              roomId={roomId}
              focus={focus}
              item={latestEvent}
              requestClose={() => setOpen(false)}
            />
          </DrawerOrModal>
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
          aria-label={names.length > 0 ? 'Show users following the conversation' : undefined}
          {...props}
          ref={ref}
        >
          {names.length > 0 &&
            (followingConversationAvatarStack ? (
              <Box className={css.ReadersAvatarStack} alignItems="Center">
                {avatarReaders.map((reader, index) => (
                  <Avatar
                    key={reader.readerId}
                    className={css.ReaderAvatar}
                    size="200"
                    radii="Pill"
                    style={{ zIndex: avatarReaders.length - index }}
                    title={reader.name}
                    data-user-id={reader.readerId}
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
            ))}
        </Box>
      </>
    );
  }
);
