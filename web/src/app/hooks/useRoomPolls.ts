import { useEffect } from 'react';
import {
  EventTimelineSetHandlerMap,
  MatrixEvent,
  Room,
  RoomEvent,
  isPollEvent,
} from 'matrix-js-sdk';
import { M_POLL_START } from 'matrix-js-sdk/lib/@types/polls';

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
const processPollEventsSafely = (room: Room, events: MatrixEvent[]): void => {
  const toProcess = events.filter((ev) => {
    if (!ev.isEncrypted() && !isPollEvent(ev)) return false;
    // Don't clobber a Poll the room already tracks.
    if (M_POLL_START.matches(ev.getType()) && room.polls.has(ev.getId() ?? '')) return false;
    return true;
  });
  if (toProcess.length > 0) {
    room.processPollEvents(toProcess);
  }
};

export const useRoomPolls = (room: Room): void => {
  useEffect(() => {
    // One-time backfill of polls already present in the loaded timeline. Events
    // fetched via pagination are processed by the SDK already; events that
    // arrived via live sync before mount are not, so this closes that gap.
    processPollEventsSafely(room, room.getLiveTimeline().getEvents());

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
