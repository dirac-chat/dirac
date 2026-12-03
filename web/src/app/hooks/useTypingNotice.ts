import { useMemo } from 'react';
import { useCommand } from '../../backend/hooks';
import { typingNotifier } from './typingNotice';

type TypingNotice = (typing: boolean) => void;

// Typing notices are fire-and-forget, so the promise needs a terminal handler
// or every keystroke during an outage adds an unhandled rejection.
const logTypingError = (error: unknown) => {
  console.error('[useTypingNotice] Failed to send the typing notice:', error);
};

/**
 * Tells the room that the user is typing, renewed while they type, and that
 * they stopped.
 */
export const useTypingNotice = (roomId: string): TypingNotice => {
  const command = useCommand();
  return useMemo(
    () =>
      typingNotifier((typing) => {
        command('room.setTyping', { roomId, typing }).catch(logTypingError);
      }),
    [command, roomId]
  );
};
