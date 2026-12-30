import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useConnectionState } from '../../../state/hooks/connectionState';
import { isConnected } from '../../../state/connectionState';
import { Focus, RoomDetails, RoomSummary, TimelineItem } from '../../../../backend/protocol.gen';
import { useStreamStatus, useStreamValue } from '../../../../backend/hooks';
import {
  DividerBoundary,
  RoomVisit,
  dividerAfter,
  dividerAtMarker,
  dividerKey,
  openingDivider,
  owedDivider,
  isKeyOf,
} from '../timelineRows';

/**
 * How long a room that opens waits, at most, for a sync on its way to count
 * its unread messages, when the count it has is only provisional: opening a
 * room stays immediate. Past it the room shows, and its "New Messages" line
 * is added once counted, without moving what is on screen.
 */
const OPENING_COUNT_WAIT_MS = 300;

type Props = {
  account: string;
  room: RoomSummary;
  details: RoomDetails;
  focus: Focus;
  visit: RoomVisit;
  items: ReadonlyArray<TimelineItem>;
  status: ReturnType<typeof useStreamStatus>;
};

/** The "New Messages" line of a visit, and the count of the room it is decided on. */
export const useNewMessagesLine = (props: Props) => {
  const { account, room, details, focus, visit, items, status } = props;
  // The "New Messages" line of the room's timeline is taken once in each
  // visit, from where the read marker is when the room first shows (as
  // v1.9.3 took it): the marker then moves with every message read, the
  // line does not. A visit that opens read has no line, and messages that
  // come while the user is looking get none.
  const mainTimeline = focus.t === 'live';
  const [visitDivider, setVisitDivider] = useState<DividerBoundary | null | undefined>(
    () => visit.divider
  );
  const opensUnread = room.unread.dot || room.unread.messages > 0 || room.unread.markedUnread;
  const { fullyReadEventId: openingReadId } = details;
  const markerPending = mainTimeline && details.fullyReadPending === true;
  const markerPendingRef = useRef(markerPending);
  markerPendingRef.current = markerPending;
  // The line is decided on the room's count. A count still provisional (the
  // room's record from the last run, or what the SDK counted before) can say
  // nothing where there is something: while a sync is on its way to count
  // it, the line waits for that. Offline, or with the sync failing, the
  // count this device has is the one there is.
  const countSettled = !room.unread.provisional;
  const syncCounting = isConnected(useConnectionState());
  // Whether a sync of this run has been answered: such a stream sends its first
  // value then (`null` for no such event). The sync's state cannot say so: it
  // is running before the first answer, and for a while through refusals.
  const synced =
    useStreamValue('accountData', { type: 'm.direct', afterSync: true }, account) !== undefined;
  // The count holds back the line and the first read of the room only once,
  // and for `COUNT_WAIT_MS` at most from there: it turns provisional again
  // whenever the homeserver counts something this device does not know of, and
  // can stay so, and a room in front of the user is read all the same. Before
  // that the count is the last run's, and nothing is read on its say.
  const [counted, setCounted] = useState(countSettled);
  useEffect(() => {
    if (countSettled) setCounted(true);
  }, [countSettled]);
  const countKnown = countSettled || counted || !syncCounting;
  const opening = useMemo((): DividerBoundary | null | undefined => {
    if (!mainTimeline || visitDivider !== undefined || status !== 'ready') return undefined;
    if (!countKnown) return undefined;
    return openingDivider(items, opensUnread, openingReadId, markerPending);
  }, [
    mainTimeline,
    visitDivider,
    status,
    items,
    opensUnread,
    openingReadId,
    countKnown,
    markerPending,
  ]);
  // Once taken, the visit's line holds, `null` (no line) as well. Until then
  // there is none.
  const visitOrOpening = visitDivider !== undefined ? visitDivider : opening;
  const rowDivider = mainTimeline ? visitOrOpening ?? null : undefined;
  // While a sync is about to count the room, the room is not placed or shown
  // (the previous view stays), for `OPENING_COUNT_WAIT_MS` at most.
  const deciding =
    mainTimeline &&
    status === 'ready' &&
    visitDivider === undefined &&
    opening === undefined &&
    !countKnown;
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    if (!deciding || waitedOut) return undefined;
    const timer = window.setTimeout(() => setWaitedOut(true), OPENING_COUNT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [deciding, waitedOut]);
  const holdOpening = deciding && !waitedOut;
  useLayoutEffect(() => {
    if (visitDivider !== undefined || opening === undefined) return;
    // eslint-disable-next-line no-param-reassign
    visit.divider = opening;
    if (!countSettled) {
      const events = items.filter((entry) => entry.kind === 'event');
      const newest = events[events.length - 1];
      // eslint-disable-next-line no-param-reassign
      visit.provisionalOpening = {
        untilId: newest && dividerKey(newest),
        readId: openingReadId,
      };
    }
    setVisitDivider(opening);
  }, [visit, visitDivider, opening, countSettled, items, openingReadId]);
  // Opened without a line on a count still provisional (offline, say): once
  // the count is made, after a reconnect too, and says the room had unread
  // messages, the line goes above the first of them, without moving what is
  // on screen. Not above messages that came while the user looked.
  useLayoutEffect(() => {
    const owed = visit.provisionalOpening;
    if (!mainTimeline || !owed || !countSettled || visitDivider === undefined) return;
    // eslint-disable-next-line no-param-reassign
    visit.provisionalOpening = undefined;
    if (visitDivider !== null) return;
    const line = owedDivider(items, opensUnread, owed.readId ?? openingReadId, owed.untilId);
    if (!line) return;
    // eslint-disable-next-line no-param-reassign
    visit.divider = line;
    setVisitDivider(line);
  }, [visit, mainTimeline, countSettled, visitDivider, items, opensUnread, openingReadId]);
  // The read marker further back comes with older messages: the line stays
  // where it showed then.
  useLayoutEffect(() => {
    if (!visitDivider || visitDivider.beforeId !== undefined) return;
    const atMarker = visitDivider.readId
      ? dividerAfter(items, visitDivider.readId)
      : dividerAtMarker(items);
    if (!atMarker) return;
    const index = (key?: string) => items.findIndex((entry) => isKeyOf(entry, key));
    const until = index(visitDivider.untilId);
    if (until < 0 || index(atMarker.beforeId) > until) return;
    const next = { beforeId: atMarker.beforeId, untilId: visitDivider.untilId };
    // eslint-disable-next-line no-param-reassign
    visit.divider = next;
    setVisitDivider(next);
  }, [visit, visitDivider, items]);

  return {
    mainTimeline,
    visitDivider,
    setVisitDivider,
    rowDivider,
    markerPending,
    markerPendingRef,
    syncCounting,
    synced,
    counted,
    setCounted,
    holdOpening,
  };
};
