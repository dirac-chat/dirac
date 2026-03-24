import { useState, useEffect, useCallback, useRef } from 'react';
import { getMessageIndexClient } from './MessageIndexClient';
import type { RoomIndexStatus } from './types';

export function useRoomIndexStatus(roomId: string): {
  status: RoomIndexStatus | null;
  loading: boolean;
  refresh: () => void;
} {
  const [status, setStatus] = useState<RoomIndexStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const hasLoadedRef = useRef(false);

  const refresh = useCallback(() => {
    if (!hasLoadedRef.current) {
      setLoading(true);
    }
    const client = getMessageIndexClient();
    if (!client.isInitialized()) {
      setLoading(false);
      hasLoadedRef.current = true;
      return;
    }
    client
      .getRoomStatus(roomId)
      .then((s) => {
        setStatus(s);
        setLoading(false);
        hasLoadedRef.current = true;
      })
      .catch(() => {
        setLoading(false);
        hasLoadedRef.current = true;
      });
  }, [roomId]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => {
      window.clearInterval(timer);
    };
  }, [refresh]);

  return { status, loading, refresh };
}
