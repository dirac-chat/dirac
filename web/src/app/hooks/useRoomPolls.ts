import { useEffect } from 'react';
import {
  EventTimelineSetHandlerMap,
  EventType,
  MatrixEvent,
  Room,
  RoomEvent,
  isPollEvent,
} from 'matrix-js-sdk';
import { M_POLL_START } from 'matrix-js-sdk/lib/@types/polls';

/**
 * Events this hook has already handed to `room.processPollEvents`, so a
 * re-mount (every room switch) does not feed the whole live timeline back into
 * the SDK. Keyed by event object rather than id: the SDK keeps a single
 * `MatrixEvent` instance per event in a room, and a new client (re-login)
 * creates fresh instances, so entries can never go stale and nothing has to be
 * cleared on logout.
 */
const processedEvents = new WeakSet<MatrixEvent>();

/**
 * Feed poll events (start / response / end) into the room's native `Poll`
 * model so `room.polls` stays current and emits live updates while the room is
 * open.
 *
 * The SDK already processes poll events on pagination and jump-to-event, but
 * NOT on the live-sync path, so live votes and closures would otherwise never
 * reach an open poll. We process live events here, plus a one-time backfill of
 * the events already loaded when the room mounts.
 *
 * Important: `room.processPollEvent` is NOT idempotent for a poll *start* — it
 * always constructs a fresh `Poll` and overwrites `room.polls`, discarding any
 * fetched responses and listeners. So we never reprocess a start that is
 * already tracked. Poll-start redaction is handled by the SDK itself (it wires
 * a `BeforeRedaction` listener that deletes the poll from `room.polls`).
 */
const isTrackedPollStart = (room: Room, ev: MatrixEvent): boolean =>
  M_POLL_START.matches(ev.getType()) && room.polls.has(ev.getId() ?? '');

const processPollEventsSafely = (room: Room, events: MatrixEvent[]): void => {
  const toProcess = events.filter((ev) => {
    if (!ev.isEncrypted() && !isPollEvent(ev)) return false;
    // Don't clobber a Poll the room already tracks.
    if (isTrackedPollStart(room, ev)) return false;
    return true;
  });
  if (toProcess.length > 0) {
    toProcess.forEach((ev) => processedEvents.add(ev));
    room.processPollEvents(toProcess);
  }
};

/**
 * Mount-time backfill. `room.processPollEvents` awaits `decryptEventIfNeeded`
 * for every event whose wire type is `m.room.encrypted` — in an encrypted room
 * that is every message, already decrypted or not — so only hand it events
 * that can still matter: poll events (clear type), and events that are not
 * decrypted yet or failed to decrypt (they may turn out to be poll events).
 * Skip anything a previous mount already passed on, decryption failures
 * included: this hook never re-feeds a failure because the SDK owns the retry
 * (`processPollEvent` registers `once(Decrypted)` and re-processes the event
 * itself once it decrypts).
 */
const backfillPollEvents = (room: Room, events: MatrixEvent[]): void => {
  const candidates = events.filter((ev) => {
    if (processedEvents.has(ev)) return false;
    if (isPollEvent(ev)) return true;
    if (!ev.isEncrypted()) return false;
    return ev.getType() === EventType.RoomMessageEncrypted || ev.isDecryptionFailure();
  });
  processPollEventsSafely(room, candidates);
};

export const useRoomPolls = (room: Room): void => {
  useEffect(() => {
    // One-time backfill of polls already present in the loaded timeline. Events
    // fetched via pagination are processed by the SDK already; events that
    // arrived via live sync before mount are not, so this closes that gap.
    backfillPollEvents(room, room.getLiveTimeline().getEvents());

    const handleTimelineEvent: EventTimelineSetHandlerMap[RoomEvent.Timeline] = (
      mEvent,
      eventRoom,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (eventRoom?.roomId !== room.roomId || !data.liveEvent) return;
      processPollEventsSafely(room, [mEvent]);
    };

    room.on(RoomEvent.Timeline, handleTimelineEvent);
    return () => {
      room.removeListener(RoomEvent.Timeline, handleTimelineEvent);
    };
  }, [room]);
};
