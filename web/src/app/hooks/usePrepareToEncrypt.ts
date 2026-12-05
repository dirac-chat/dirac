import { useMemo } from 'react';
import { useCommand } from '../../backend/hooks';

/**
 * Gets an encrypted room ready for the message the user is writing: the
 * backend learns the members' devices and gives them the room's key ahead of
 * time, as v1.9.3 did when its composer got the focus. In a room with many
 * devices that takes seconds, which would otherwise hold the first message
 * back. Asks once per room view, and again after a failure or when the
 * backend says it was too soon (before the first sync).
 */
export const usePrepareToEncrypt = (roomId: string): (() => void) => {
  const command = useCommand();

  return useMemo(() => {
    let state: 'idle' | 'asking' | 'done' = 'idle';
    return () => {
      if (state !== 'idle') return;
      state = 'asking';
      command('room.prepareToEncrypt', { roomId }).then(
        (prepared) => {
          state = prepared ? 'done' : 'idle';
        },
        (error: unknown) => {
          state = 'idle';
          console.error('[usePrepareToEncrypt] Failed to get the room ready to encrypt:', error);
        }
      );
    };
  }, [command, roomId]);
};
