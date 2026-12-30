import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text } from 'folds';
import { useAccount, useCommand, useStreamList, useStreamStatus } from '../../../../backend/hooks';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import { Announced } from '../../../components/Announced';
import { useNearViewport } from '../../../hooks/useNearViewport';
import { usePushNotice } from '../../../hooks/useNotice';
import { useMeantPress } from '../../../hooks/useMeantPress';
import { failureText } from '../../../utils/failureText';
import { wasCancelled } from '../../../utils/quietRetry';
import { useRoomEventSummaryRenderer } from '../room-event-summary/RoomEventSummary';
import type { BesideListProps } from './BesideColumn';
import { BesideFrame } from './BesideFrame';
import { MessageRow, MessageRowProps } from './MessageRow';
import { Act } from './parts';
import { PinnedReader, pinnedReader } from './pinnedReads';
import { useOpenedRow } from './useOpenedRow';
import * as css from './beside.css';

const PINNED: Focus = { t: 'pinned' };
/** How far from sight a row is read, about a screen each way. */
const NEAR = '800px 0px';

type PinnedRowProps = Omit<MessageRowProps, 'item' | 'rowRef'> & {
  /** The message in the timeline of the pins. */
  item: EventItem | undefined;
  /** That timeline does not have it: it is read alone. */
  missing: boolean;
  reader: PinnedReader<EventItem>;
};

function PinnedRow({ eventId, item, missing, reader, ...row }: PinnedRowProps) {
  // What was shown stays while the timeline of the pins is read again.
  const [last, setLast] = useState(item);
  if (item && item !== last) setLast(item);
  const [alone, setAlone] = useState<EventItem | null>();
  const [element, setElement] = useState<HTMLElement | null>(null);
  const wanted = useNearViewport(element, NEAR) && missing && !item && !last && !alone;
  useEffect(() => {
    if (!wanted) return undefined;
    let here = true;
    const { result, cancel } = reader.read(eventId);
    result.then(
      (read) => here && setAlone(read),
      () => here && setAlone(null)
    );
    return () => {
      here = false;
      cancel();
    };
  }, [wanted, reader, eventId]);
  return <MessageRow {...row} eventId={eventId} item={item ?? last ?? alone} rowRef={setElement} />;
}

type PinsColumnProps = BesideListProps & {
  /** The one pinned last is the last. */
  pinnedEventIds: readonly string[];
  /** Whether the room has said what is pinned in it. */
  known: boolean;
  canPin: boolean;
};

/** How long after a refusal the list may still come without the message. */
const LATE_LIST_MS = 5_000;

/** A message the homeserver did not unpin. */
interface Refused {
  told: string;
  /** When it was refused. */
  at: number;
  back: boolean;
}

/** The pinned messages of a room, the one pinned last first. */
export function PinsColumn({
  room,
  direct,
  openedAt,
  onOpen,
  pinnedEventIds,
  known,
  canPin,
  ...frame
}: PinsColumnProps) {
  const { roomId } = room;
  const account = useAccount();
  const command = useCommand();
  const renderer = useRoomEventSummaryRenderer(roomId, direct);
  const scrollRef = useRef<HTMLDivElement>(null);
  const opened = useOpenedRow(openedAt);

  const timeline = useMemo(() => ({ roomId, focus: PINNED, showHidden: false }), [roomId]);
  const items = useStreamList('timeline', timeline, account);
  const status = useStreamStatus('timeline', timeline, account);
  const byId = useMemo(() => {
    const events = new Map<string, EventItem>();
    items.forEach((item) => {
      if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
    });
    return events;
  }, [items]);
  const reader = useMemo(
    () => pinnedReader((eventId) => command('event.item', { roomId, eventId })),
    [command, roomId]
  );
  useEffect(() => () => reader.close(), [reader]);

  const pushNotice = usePushNotice();
  const { away } = frame;
  const seen = useRef(false);
  useLayoutEffect(() => {
    seen.current = !away;
    return () => {
      seen.current = false;
    };
  }, [away]);
  // One unpinned is gone at once. Those the homeserver refused, with what is
  // told of it, and whether they are back in the list already.
  const [refused, setRefused] = useState<ReadonlyMap<string, Refused>>(new Map());
  const unpin = (eventIds: readonly string[]) => {
    setRefused((now) => new Map([...now].filter(([id]) => !eventIds.includes(id))));
    eventIds.forEach((eventId) =>
      command('room.setPinned', { roomId, eventId, pinned: false }).catch((error) => {
        if (wasCancelled(error)) return;
        // Told once: here, or in the room where the list is out of sight.
        const told = failureText('The message was not unpinned', error);
        if (seen.current) {
          setRefused((now) => new Map([...now, [eventId, { told, at: Date.now(), back: false }]]));
        } else pushNotice(told, 'error');
      })
    );
  };
  // One that was back and is gone again is unpinned after all. Not one that
  // goes right after the refusal: that is still the list of before it, which
  // came later than the refusal did, and the message comes back at once. One
  // that comes back later was pinned anew.
  const moved = [...refused].filter(([id, { back }]) => back !== pinnedEventIds.includes(id));
  if (moved.length > 0) {
    const now = new Map(refused);
    moved.forEach(([id, one]) => {
      if (Date.now() - one.at > LATE_LIST_MS) now.delete(id);
      else now.set(id, { ...one, back: !one.back });
    });
    setRefused(now);
  }
  const told = [...refused].filter(([, { back }]) => back);

  const rows = [...pinnedEventIds].reverse();
  // The next one takes the place of one that is unpinned.
  const onlyMeant = useMeantPress(rows);
  return (
    <BesideFrame {...frame} title="Pinned Messages" scrollRef={scrollRef}>
      <div className={told.length > 0 ? `${css.Note} ${css.NoteAbove}` : undefined}>
        <Announced>
          {told.length > 0 && (
            <Text as="span" size="T300" className={css.NoteWords}>
              {told[told.length - 1][1].told}
            </Text>
          )}
        </Announced>
        {told.length > 0 && <Act onClick={() => unpin(told.map(([id]) => id))}>Retry</Act>}
      </div>
      <div className={css.Rows} onClickCapture={onlyMeant}>
        {rows.map((eventId) => (
          <PinnedRow
            key={eventId}
            eventId={eventId}
            item={byId.get(eventId)}
            missing={status !== 'loading' && !byId.has(eventId)}
            reader={reader}
            renderer={renderer}
            current={eventId === opened}
            onUnpin={canPin ? () => unpin([eventId]) : undefined}
            onOpen={(threadRootId) => onOpen(eventId, threadRootId)}
          />
        ))}
      </div>
      {known && rows.length === 0 && (
        <div className={css.None}>
          <Text size="T300" align="Center">
            No pinned messages
          </Text>
          {canPin && (
            <Text size="T300" priority="300" align="Center">
              Pin a message from its menu.
            </Text>
          )}
        </div>
      )}
    </BesideFrame>
  );
}
