import React, { useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { useSelectedRoom } from '../hooks/router/useSelectedRoom';
import { useRooms } from '../hooks/useRooms';
import { useConnectionState } from '../state/hooks/connectionState';
import { outboxAtom } from '../state/outbox/outbox';
import type { SyncState } from '../../backend/protocol.gen';
import { isPerfFlagEnabled } from './PerfProbe';

/** As the records and the runner (`web/perf`) call the states of the sync. */
const SYNC: Record<SyncState, string> = {
  running: 'SYNCING',
  offline: 'RECONNECTING',
  idle: 'STOPPED',
};

function Session() {
  const roomId = useSelectedRoom();
  const room = useRooms().get(roomId ?? '');
  const { syncState } = useConnectionState();
  const outbox = useAtomValue(outboxAtom).length;

  useEffect(() => {
    import('./perf').then(({ perfInstall }) => {
      if (!('__diracPerf' in window)) perfInstall();
    });
  }, []);

  const encrypted = room?.encrypted;
  const direct = room?.isDirect;
  useEffect(() => {
    import('./perf').then(({ perfSetContext }) => {
      perfSetContext('room', roomId);
      perfSetContext('enc', encrypted);
      perfSetContext('direct', direct);
      perfSetContext('sync', syncState ? SYNC[syncState] : undefined);
      perfSetContext('outbox', outbox);
    });
  }, [roomId, encrypted, direct, syncState, outbox]);
  return null;
}

/** Runs the performance probe while its flag is on, and tells it what the client shows. */
export function PerfSession() {
  return isPerfFlagEnabled() ? <Session /> : null;
}
