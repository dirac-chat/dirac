import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Icon, Icons, Spinner, Switch, Text, config } from 'folds';
import { useAccount, useCommand } from '../../../../backend/hooks';
import type { EventItem } from '../../../../backend/protocol.gen';
import { Announced } from '../../../components/Announced';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { useMember } from '../../../hooks/useMembers';
import { useNearViewport } from '../../../hooks/useNearViewport';
import { WithheldMention, useRoomMentions } from '../../../hooks/useRoomMentions';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { useSetting, useTimeZone } from '../../../state/hooks/settings';
import { RoomSettingsPage } from '../../../state/roomSettings';
import { settingsAtom } from '../../../state/settings';
import { timeDayMonYear, today, yesterday } from '../../../utils/time';
import { useRoomEventSummaryRenderer } from '../room-event-summary/RoomEventSummary';
import type { BesideListProps } from './BesideColumn';
import { BesideFrame } from './BesideFrame';
import { MessageRow, MessageRowProps } from './MessageRow';
import { Act, BlankRows } from './parts';
import { useOpenedRow } from './useOpenedRow';
import type { UnreadMentions } from './useUnreadMentions';
import * as css from './beside.css';

/** How many messages one press of "Search further back" looks through at most. */
const FURTHER = 2500;
/** How near the end of the list its next page is read, where that asks nobody. */
const NEXT_PAGE_NEAR = '400px 0px';
/** How far from sight a mention is read, about a screen each way. */
const NEAR = '800px 0px';

/** How long the place of a mention held back stays gray before the row says so. */
const WITHHELD_PATIENCE_MS = 5000;

type MentionRowProps = Omit<MessageRowProps, 'item' | 'rowRef'> & {
  readMention: (eventId: string) => Promise<EventItem | null>;
  /** The list goes for another one: it is not read again. */
  stale: boolean;
};

/** A mention as it reads now. While it is read again it shows what it said. */
function MentionRow({ eventId, readMention, stale, ...row }: MentionRowProps) {
  const [item, setItem] = useState<EventItem | null>();
  const [element, setElement] = useState<HTMLElement | null>(null);
  const near = useNearViewport(element, NEAR);
  useEffect(() => {
    if (!near || stale) return undefined;
    let here = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = () => setItem((shown) => shown ?? null);
    readMention(eventId).then(
      // One that mentions the user no more leaves the list.
      (read) => here && read && setItem(read),
      (error) => {
        if (!here) return;
        // Held back for now, it is read again by itself in a moment.
        if (error instanceof WithheldMention) timer = setTimeout(fail, WITHHELD_PATIENCE_MS);
        else fail();
      }
    );
    return () => {
      here = false;
      clearTimeout(timer);
    };
  }, [near, stale, readMention, eventId]);
  return <MessageRow {...row} eventId={eventId} item={item} rowRef={setElement} />;
}

/** What is said below the rows, with what to do about it. */
function Note({ words, children }: { words: string; children?: ReactNode }) {
  return (
    <div className={css.Note}>
      <Text as="span" size="T300" priority="300" className={css.NoteWords}>
        {words}
      </Text>
      {children}
    </div>
  );
}

type MentionsColumnProps = BesideListProps & { unread: UnreadMentions };

/** The messages of others in a room that mention the user, newest first. */
export function MentionsColumn({
  room,
  direct,
  openedAt,
  onOpen,
  unread,
  ...frame
}: MentionsColumnProps) {
  const { roomId, encrypted, latest } = room;
  const account = useAccount();
  const command = useCommand();
  const zone = useTimeZone();
  const [dateFormat] = useSetting(settingsAtom, 'dateFormatString');
  const [names, setNames] = useSetting(settingsAtom, 'recentMentionsIncludeNames');
  const me = useMember(roomId, account);
  const displayName = me ? me.displayName ?? '' : undefined;
  const {
    mentions: rows,
    stale,
    loading,
    loadingMore,
    hasMore,
    error,
    indexedResults,
    incomplete,
    fallbackActive,
    scannedMessageCount,
    decryptionFailures,
    oldestScannedTs,
    loadMore,
    autoScanning,
    startAutoScan,
    stopAutoScan,
    readMention,
    arrived,
    takeArrived,
  } = useRoomMentions(
    roomId,
    encrypted,
    names,
    displayName,
    // A message whose keys came late says something then.
    `${room.recencyTs} ${latest?.eventId} ${latest?.body.t}`
  );
  const renderer = useRoomEventSummaryRenderer(roomId, direct);
  // Marked in the text also where nothing notifies for them: they are why the
  // message is listed.
  const { data: ownNames } = useKeptRead({
    view: ['mention-names', account, roomId],
    revision: displayName,
    read: () => command('room.mentionNames', { roomId }),
    enabled: names,
  });
  const openRoomSettings = useOpenRoomSettings();
  const spaceId = useSpaceIdOptionally();
  const opened = useOpenedRow(openedAt);
  const scrollRef = useRef<HTMLDivElement>(null);

  // The index answers from this device: the list goes on as it is scrolled.
  const endRef = useRef<HTMLDivElement>(null);
  const goesOn = indexedResults && hasMore && !loading && !loadingMore && !error;
  useEffect(() => {
    const end = endRef.current;
    if (!end || !goesOn) return undefined;
    const near = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) loadMore();
      },
      { root: scrollRef.current, rootMargin: NEXT_PAGE_NEAR }
    );
    near.observe(end);
    return () => near.disconnect();
  }, [goesOn, loadMore]);

  const day = (ts: number) => {
    if (today(ts, zone)) return 'today';
    return yesterday(ts, zone) ? 'yesterday' : timeDayMonYear(ts, dateFormat, zone);
  };
  const none = rows.length === 0;
  const reached = () => {
    if (!hasMore) return none ? 'No mentions in this room' : 'Back to the start of the room';
    // The index says how far it got only at its end.
    if (indexedResults || oldestScannedTs === undefined) return '';
    return none ? `No mentions since ${day(oldestScannedTs)}` : `Back to ${day(oldestScannedTs)}`;
  };
  // Nothing is known of the room yet, also not from an earlier look.
  const blank = loading && none && scannedMessageCount === 0;
  const busy = loading || loadingMore || autoScanning;
  const settled = !loading && !stale;
  const failed = !!error && !busy;
  let act: { words: string; run: () => void } | undefined;
  if (autoScanning) act = { words: 'Stop', run: stopAutoScan };
  else if (failed) act = { words: 'Retry', run: () => loadMore() };
  else if (!busy && !indexedResults && hasMore) {
    act = { words: 'Search further back', run: () => startAutoScan(FURTHER) };
  }

  return (
    <BesideFrame
      {...frame}
      title="Recent Mentions"
      scrollRef={scrollRef}
      news={
        <span role="status">
          {arrived.length > 0 && (
            <button
              type="button"
              className={css.Came}
              aria-label={`${arrived.length} new ${arrived.length === 1 ? 'mention' : 'mentions'}`}
              onClick={() => {
                scrollRef.current?.scrollTo({ top: 0, behavior: 'instant' });
                takeArrived();
              }}
            >
              <Icon size="50" src={Icons.ChevronTop} />
              <Text as="span" size="T200" style={{ fontWeight: config.fontWeight.W600 }}>
                {arrived.length} new
              </Text>
            </button>
          )}
        </span>
      }
    >
      {/* eslint-disable-next-line jsx-a11y/label-has-associated-control */}
      <label className={css.Option}>
        <Text as="span" size="T300" className={css.OptionWords}>
          Also messages with my name
        </Text>
        <Switch variant="Primary" value={names} onChange={setNames} />
      </label>
      {blank && <BlankRows />}
      <div className={css.Rows} aria-busy={busy}>
        {rows.map(({ eventId }) => (
          <MentionRow
            key={eventId}
            eventId={eventId}
            readMention={readMention}
            stale={stale}
            renderer={renderer}
            names={names ? ownNames : undefined}
            current={eventId === opened}
            unread={unread.unread.has(eventId)}
            onOpen={(threadRootId) => {
              unread.seen(eventId);
              onOpen(eventId, threadRootId);
            }}
          />
        ))}
      </div>
      <div ref={endRef} className={css.Note}>
        {/* Said once it has ended, not at each step further back. */}
        <Announced aria-busy={busy || stale}>
          <Text
            as="span"
            size="T300"
            priority={failed ? undefined : '300'}
            className={css.NoteWords}
          >
            {failed && 'Older mentions could not be loaded.'}
            {!failed && !stale && !blank && reached()}
          </Text>
        </Announced>
        {busy && !blank && <Spinner size="200" variant="Secondary" />}
        {/* One button, so that the keyboard stays on it. */}
        {act && <Act onClick={act.run}>{act.words}</Act>}
      </div>
      {settled && !indexedResults && decryptionFailures > 0 && (
        <Note
          words={
            decryptionFailures === 1
              ? 'One message could not be decrypted. A mention in it is not listed.'
              : `${decryptionFailures} messages could not be decrypted. Mentions in them are not listed.`
          }
        />
      )}
      {settled && indexedResults && incomplete && !hasMore && (
        <Note words="Older messages are still being indexed." />
      )}
      {settled && fallbackActive && hasMore && (
        <Note words="With a search index, older mentions show at once.">
          <Act
            onClick={() =>
              openRoomSettings(roomId, spaceId ?? undefined, RoomSettingsPage.SearchIndexPage)
            }
          >
            Search index
          </Act>
        </Note>
      )}
    </BesideFrame>
  );
}
