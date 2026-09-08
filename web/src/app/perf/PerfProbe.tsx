import React, { Profiler, ProfilerOnRenderCallback, ReactNode, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { ClientEvent, EventStatus, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { outboxAtom } from '../state/outbox';
import { mDirectAtom } from '../state/mDirectList';
import { getMessageIndexClient } from '../features/message-index/MessageIndexClient';
import {
  perfCommit,
  perfEnabled,
  perfInstall,
  perfMark,
  perfMeasure,
  perfSetContext,
  SEND_SENT_MAX_AGE_MS,
} from './perf';

const onRender: ProfilerOnRenderCallback = (id, phase, actualDuration) => {
  perfCommit(id, phase, actualDuration);
};

/** Wraps children in a React Profiler only when the perf flag is on. */
export function PerfProfiler({ id, children }: { id: string; children: ReactNode }) {
  // eslint-disable-next-line react/jsx-no-useless-fragment
  if (!perfEnabled()) return <>{children}</>;
  return (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  );
}

function PerfProbeInner() {
  const mx = useMatrixClient();
  const location = useLocation();
  const selectedRoomId = useSelectedRoom();
  const outbox = useAtomValue(outboxAtom);
  const mDirects = useAtomValue(mDirectAtom);

  useEffect(() => {
    perfInstall();
    // Test hook: turn on continuous backfetching for a room without the UI.
    const api = (window as Window & { __diracPerf?: Record<string, unknown> }).__diracPerf;
    if (api) {
      api.enableBackfetch = async (roomId: string, enabled = true) => {
        const room = mx.getRoom(roomId);
        const events = room?.getLiveTimeline().getEvents();
        const latest = events?.[events.length - 1]?.getId();
        if (!room || !latest) return 'room or latest event missing';
        await getMessageIndexClient().setBackfetchEnabled(roomId, enabled, latest);
        return 'ok';
      };
    }
  }, [mx]);

  // Route change: mark the start of a room switch. RoomTimeline completes the
  // measure when its first items are on screen.
  useEffect(() => {
    if (selectedRoomId) {
      perfMark('nav');
    }
  }, [location.pathname, selectedRoomId]);

  useEffect(() => {
    const room = selectedRoomId ? mx.getRoom(selectedRoomId) : null;
    perfSetContext('room', selectedRoomId);
    perfSetContext('enc', room?.hasEncryptionStateEvent() ?? undefined);
    perfSetContext('direct', selectedRoomId ? mDirects.has(selectedRoomId) : undefined);
  }, [mx, selectedRoomId, mDirects]);

  useEffect(() => {
    perfSetContext('outbox', outbox.length);
  }, [outbox.length]);

  useEffect(() => {
    const myUserId = mx.getUserId();
    const handleSync = (state: string) => {
      perfSetContext('sync', state);
    };
    // Own local echo appearing in the timeline: end of the "submit → echo" measure.
    const handleTimeline = (mEvent: MatrixEvent, room: Room | undefined) => {
      if (!room || mEvent.getSender() !== myUserId) return;
      if (mEvent.status === EventStatus.SENDING || mEvent.status === EventStatus.QUEUED) {
        perfMeasure('send:echo-paint', 'send:submit', true);
        perfMark(`send:inflight:${mEvent.getTxnId() ?? ''}`);
      }
    };
    // Echo confirmed by the server: encryption + network time. A message can
    // sit in the offline outbox well past the default mark cap, so this
    // measure gets a longer allowance instead of the 60 s default.
    const handleLocalEcho = (mEvent: MatrixEvent) => {
      if (mEvent.getSender() !== myUserId) return;
      if (mEvent.status === EventStatus.SENT || mEvent.status === null) {
        perfMeasure('send:sent', `send:inflight:${mEvent.getTxnId() ?? ''}`, false, {
          maxAgeMs: SEND_SENT_MAX_AGE_MS,
        });
      }
    };
    mx.on(ClientEvent.Sync, handleSync);
    mx.on(RoomEvent.Timeline, handleTimeline);
    mx.on(RoomEvent.LocalEchoUpdated, handleLocalEcho);
    return () => {
      mx.removeListener(ClientEvent.Sync, handleSync);
      mx.removeListener(RoomEvent.Timeline, handleTimeline);
      mx.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEcho);
    };
  }, [mx]);

  return null;
}

/** Mount once inside the client tree. Renders nothing; no-op when disabled. */
export function PerfProbe() {
  if (!perfEnabled()) return null;
  return <PerfProbeInner />;
}
