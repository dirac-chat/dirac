import { useMemo, useRef } from 'react';
import { useCommand } from '../../backend/hooks';
import { TYPING_TIMEOUT_MS } from '../state/typingMembers';

type TypingNotice = (typing: boolean) => void;

// Typing notices are fire-and-forget, so the promise needs a terminal handler
// or every keystroke during an outage adds an unhandled rejection.
const logTypingError = (error: unknown) => {
  console.error('[useTypingNotice] Failed to send the typing notice:', error);
};

/**
 * Tells the room that the user is typing, at most once per timeout, and that
 * they stopped.
 */
export const useTypingNotice = (roomId: string): TypingNotice => {
  const command = useCommand();
  const sentTsRef = useRef<number>(0);

  return useMemo(() => {
    sentTsRef.current = 0;
    const send = (typing: boolean) =>
      command('room.setTyping', { roomId, typing }).catch(logTypingError);

    return (typing) => {
      if (typing) {
        if (Date.now() - sentTsRef.current < TYPING_TIMEOUT_MS) return;

        send(true);
        const sentTs = Date.now();
        sentTsRef.current = sentTs;

        // Servers do not always time the notice out; clear it here if nothing
        // else did.
        setTimeout(() => {
          if (sentTsRef.current === sentTs) {
            send(false);
            sentTsRef.current = 0;
          }
        }, TYPING_TIMEOUT_MS);
        return;
      }

      if (Date.now() - sentTsRef.current < TYPING_TIMEOUT_MS) send(false);
      sentTsRef.current = 0;
    };
  }, [command, roomId]);
};
