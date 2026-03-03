import { useState, useEffect, useCallback } from 'react';
import { getMessageIndexClient } from './MessageIndexClient';
import type { RoomIndexStatus } from './types';

export function useRoomIndexStatus(roomId: string): {
  status: RoomIndexStatus | null;
  loading: boolean;
  refresh: () => void;
} {
  const [status, setStatus] = useState<RoomIndexStatus | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    setLoading(true);
    const client = getMessageIndexClient();
    if (!client.isInitialized()) {
      setLoading(false);
      return;
    }
    client
      .getRoomStatus(roomId)
      .then((s) => {
        setStatus(s);
        setLoading(false);
      })
      .catch(() => {
        setLoading(false);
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
