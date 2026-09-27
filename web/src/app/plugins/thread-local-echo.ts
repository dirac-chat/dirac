import {
  EventStatus,
  MatrixClient,
  MatrixEvent,
  RoomEvent,
  RoomEventHandlerMap,
  Thread,
  THREAD_RELATION_TYPE,
} from 'matrix-js-sdk';

/*
 * Local echo for thread replies.
 *
 * Under the default `PendingEventOrdering.Chronological`, `Room.addPendingEvent`
 * only offers a local echo to the room's own timeline sets, and those reject a
 * thread reply (`EventTimelineSet.canContain`). Nothing puts it in the thread's
 * timeline, so the thread view has nothing to render until the remote echo comes
 * back down /sync — a reply only appears after the whole send + sync round trip.
 *
 * The rest of the SDK's chronological path already expects the echo to be there:
 * `updatePendingEvent` remaps its id in the thread timeline on SENT,
 * `handleRemoteEcho` remaps it there instead of adding it again, and
 * `Thread.updatePendingReplyCount` counts pending replies from the thread's own
 * events. This fills in the one missing step: insert the echo when it is created.
 */

type ThreadInternals = { replyCount?: unknown };

// Echoes this module put into a thread timeline. Only these are double-counted
// by `Thread.length` (see `getThreadReplyCount`) and only these are ours to
// remove on cancel.
const insertedEchoes = new WeakSet<MatrixEvent>();

const cleanups = new WeakMap<MatrixClient, () => void>();

export function startThreadLocalEcho(mx: MatrixClient): () => void {
  const existing = cleanups.get(mx);
  if (existing) return existing;

  const handleLocalEchoUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
    mEvent,
    room,
    oldEventId
  ) => {
    const { threadRootId } = mEvent;
    if (!room || !threadRootId || !mEvent.isRelation(THREAD_RELATION_TYPE.name)) return;
    const thread = room.getThread(threadRootId);
    if (!thread) return;

    // `addPendingEvent` emits with no old id: the echo is being created. The
    // client re-emitter appends the source room to the arguments, so on this
    // listener that slot holds the Room rather than `undefined`.
    if (typeof oldEventId !== 'string') {
      if (mEvent.status !== EventStatus.SENDING && mEvent.status !== EventStatus.NOT_SENT) return;
      // A thread that has not fetched its first page yet resets its live
      // timeline when it does, which would drop the echo; the SDK then adds the
      // remote echo itself, as before.
      if (!thread.initialEventsFetched) return;
      const eventId = mEvent.getId();
      if (!eventId || thread.timelineSet.findEventById(eventId)) return;
      thread.timelineSet.addEventToTimeline(mEvent, thread.liveTimeline, {
        toStartOfTimeline: false,
        addToState: false,
      });
      insertedEchoes.add(mEvent);
      return;
    }

    if (mEvent.status === EventStatus.CANCELLED && insertedEchoes.has(mEvent)) {
      insertedEchoes.delete(mEvent);
      // `Room.removeEvent` only visits the room's own timeline sets. Remove it
      // from the timeline directly: `EventTimelineSet.removeEvent` would emit a
      // Timeline event that `Thread` counts as one more reply.
      thread.timelineSet.getTimelineForEvent(oldEventId)?.removeEvent(oldEventId);
      // The insertion was counted as a reply (`Thread.onTimelineEvent`); a
      // cancelled echo never gets a remote echo, so take it back.
      const internals = thread as unknown as ThreadInternals;
      if (typeof internals.replyCount === 'number' && internals.replyCount > 0) {
        internals.replyCount -= 1;
      }
    }
  };

  mx.on(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
  const cleanup = () => {
    mx.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    cleanups.delete(mx);
  };
  cleanups.set(mx, cleanup);
  return cleanup;
}

export const stopThreadLocalEcho = (mx: MatrixClient): void => cleanups.get(mx)?.();

/**
 * Reply count to show for a thread. While an inserted echo is pending,
 * `Thread.length` counts it twice: once as a reply (the insertion fired
 * `Thread.onTimelineEvent`) and once as a pending reply. Count it once, so the
 * number goes up by one on send and stays there when the remote echo lands.
 */
export const getThreadReplyCount = (thread: Thread): number => {
  const pendingInserted = thread.events.filter(
    (mEvent) => mEvent.status !== null && insertedEchoes.has(mEvent)
  ).length;
  return Math.max(0, thread.length - pendingInserted);
};
