import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icons, Spinner, Text } from 'folds';
import { Act } from '../../../components/act';
import { Announced } from '../../../components/Announced';
import { useAccount, useStreamItemsByKey } from '../../../../backend/hooks';
import { useAlive } from '../../../hooks/useAlive';
import { useMarkAsRead } from '../../../hooks/useMarkAsRead';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { RoomMessages } from './RoomMessages';
import { HeaderButton, InboxPage, Notice, Nothing, WaitingRows } from './parts';
import { useHeldRows } from './useHeldRows';
import { useNotificationRows } from './useNotificationRows';
import * as css from './inbox.css';

/** The part of the address that asks for mentions alone. */
const ONLY = 'only';
const ONLY_MENTIONS = 'highlight';

const NONE: ReadonlySet<string> = new Set();
const withAll = (set: ReadonlySet<string>, more: readonly string[]) => new Set([...set, ...more]);
const without = (set: ReadonlySet<string>, less: readonly string[]) =>
  new Set([...set].filter((one) => !less.includes(one)));

/** Marks rooms as read, and knows which are at it and which could not be. */
const useMarking = (after: () => Promise<void>) => {
  const markAsRead = useMarkAsRead();
  const alive = useAlive();
  const [marking, setMarking] = useState(NONE);
  const [unmarked, setUnmarked] = useState(NONE);
  const mark = useCallback(
    async (roomIds: string[]) => {
      setMarking((rooms) => withAll(rooms, roomIds));
      setUnmarked((rooms) => without(rooms, roomIds));
      const failed = await markAsRead(roomIds, { keepMarkedUnread: true });
      if (!alive()) return;
      setMarking((rooms) => without(rooms, roomIds));
      setUnmarked((rooms) => withAll(rooms, failed));
      if (failed.length < roomIds.length) await after();
    },
    [markAsRead, alive, after]
  );
  return { marking, unmarked, mark };
};

/** The messages the account was notified about and has not read, room by room. */
export function Notifications() {
  const account = useAccount();
  const { navigateRoom } = useRoomNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const mentions = searchParams.get(ONLY) === ONLY_MENTIONS;
  const list = useNotificationRows(mentions);
  const { groups, more, readMore } = list;
  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  useHeldRows(scrollRef, `${account} ${mentions}`);

  const { marking, unmarked, mark } = useMarking(list.readAgain);
  const [markingAll, setMarkingAll] = useState(false);
  const roomIds = groups.map(({ roomId }) => roomId);
  const unread = useStreamItemsByKey('rooms', {}, account, roomIds).flatMap((room) =>
    room?.unread.activity ? [room.roomId] : []
  );
  const markAll = async () => {
    setMarkingAll(true);
    await mark(unread.filter((roomId) => !marking.has(roomId)));
    setMarkingAll(false);
  };
  const markOne = useCallback((roomId: string) => mark([roomId]), [mark]);

  const open = useCallback(
    (roomId: string, eventId: string, threadRootId?: string) =>
      navigateRoom(roomId, eventId, undefined, threadRootId),
    [navigateRoom]
  );

  const show = (which: 'all' | 'mentions') =>
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        if (which === 'mentions') next.set(ONLY, ONLY_MENTIONS);
        else next.delete(ONLY);
        return next;
      },
      { replace: true }
    );

  // The next page is read a screen before the end of what is here.
  const reading = list.readingMore;
  useEffect(() => {
    const end = endRef.current;
    if (!end || !more || reading) return undefined;
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) readMore();
      },
      { root: scrollRef.current, rootMargin: '100% 0px' }
    );
    seen.observe(end);
    return () => seen.disconnect();
  }, [more, reading, readMore]);

  return (
    <InboxPage
      title="Notifications"
      icon={Icons.Bell}
      testId="inbox-notifications"
      scrollRef={scrollRef}
      action={
        <HeaderButton
          icon={Icons.Reload}
          label="Refresh"
          busy={list.refreshing}
          onClick={list.refresh}
        />
      }
    >
      <div className={css.Tools}>
        <div className={css.Which} role="group" aria-label="Which messages">
          {(['all', 'mentions'] as const).map((which) => (
            <button
              key={which}
              type="button"
              className={css.WhichOne}
              aria-pressed={mentions === (which === 'mentions')}
              onClick={() => show(which)}
            >
              <Text as="span" size="T300">
                {which === 'all' ? 'All' : 'Mentions'}
              </Text>
            </button>
          ))}
        </div>
        <Act
          icon={Icons.CheckTwice}
          busy={markingAll}
          disabled={unread.length === 0}
          onClick={markAll}
        >
          Mark all as read
        </Act>
      </div>
      {list.unsupported && <Notice>Your homeserver does not keep a list of notifications.</Notice>}
      {list.problem !== undefined && (
        <Notice problem onRetry={list.tryAgain}>
          Notifications could not be loaded. {list.problem}
        </Notice>
      )}
      {list.what === 'waiting' && (
        <WaitingRows label="Loading notifications" testId="notifications-loading" />
      )}
      <Announced>
        {list.what === 'none' && (
          <Nothing>{mentions ? 'No new mentions' : 'No new notifications'}</Nothing>
        )}
      </Announced>
      <div className={css.Messages}>
        {groups.map(({ roomId, rows }) => (
          <RoomMessages
            key={roomId}
            roomId={roomId}
            rows={rows}
            marking={marking.has(roomId)}
            unmarked={unmarked.has(roomId)}
            onMarkRead={markOne}
            onOpen={open}
          />
        ))}
      </div>
      {list.moreProblem !== undefined && (
        <Notice problem onRetry={readMore}>
          Notifications could not be loaded. {list.moreProblem}
        </Notice>
      )}
      <div ref={endRef} className={css.End}>
        {reading && <Spinner size="300" variant="Secondary" />}
      </div>
    </InboxPage>
  );
}
