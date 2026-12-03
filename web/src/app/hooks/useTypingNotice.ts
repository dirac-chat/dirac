import { useEffect, useMemo } from 'react';
import { useCommand } from '../../backend/hooks';
import { TypingNotifier, typingNotifier } from './typingNotice';

// Typing notices are fire-and-forget, so the promise needs a terminal handler
// or every keystroke during an outage adds an unhandled rejection.
const logTypingError = (error: unknown) => {
  console.error('[useTypingNotice] Failed to send the typing notice:', error);
};

/**
 * Tells the room that the user is typing, renewed while they type, and that
 * they stopped.
 */
export const useTypingNotice = (roomId: string): TypingNotifier => {
  const command = useCommand();
  const notice = useMemo(
    () =>
      typingNotifier((typing) => {
        command('room.setTyping', { roomId, typing }).catch(logTypingError);
      }),
    [command, roomId]
  );
  // Leaving the room stops the renewals; the backend ends the notice.
  useEffect(() => notice.dispose, [notice]);
  return notice;
};
