import { MatrixClient } from 'matrix-js-sdk';
import { getDefaultStore } from 'jotai';
import { useMemo, useRef } from 'react';
import { TYPING_TIMEOUT_MS } from '../state/typingMembers';
import { connectedAtom } from '../state/connectionState';

type TypingStatusUpdater = (typing: boolean) => void;

// Typing notifications are fire-and-forget, so the promise needs a terminal
// handler or every keystroke during an outage adds an unhandled rejection.
const logTypingError = (error: unknown) => {
  console.error('[useTypingStatusUpdater] Failed to send typing status:', error);
};

// Read the connection gate from the store at dispatch time rather than through
// a hook: this updater is memoized on (mx, roomId) and is captured by the
// composer's keyup handlers, so re-creating it on every connection flip would
// churn those callbacks for no benefit.
const connected = (): boolean => getDefaultStore().get(connectedAtom);

const sendTyping = (mx: MatrixClient, roomId: string, typing: boolean): void => {
  // While disconnected, skip the dispatch entirely — including the "stopped
  // typing" one: peers age a stale indicator out after TYPING_TIMEOUT_MS on
  // their own, so there is nothing to clean up.
  if (!connected()) return;
  mx.sendTyping(roomId, typing, TYPING_TIMEOUT_MS).catch(logTypingError);
};

export const useTypingStatusUpdater = (mx: MatrixClient, roomId: string): TypingStatusUpdater => {
  const statusSentTsRef = useRef<number>(0);

  const sendTypingStatus: TypingStatusUpdater = useMemo(() => {
    statusSentTsRef.current = 0;
    return (typing) => {
      if (typing) {
        if (Date.now() - statusSentTsRef.current < TYPING_TIMEOUT_MS) {
          return;
        }
        // Bail before touching the bookkeeping: recording a send that never
        // left would suppress the real one once the connection is back.
        if (!connected()) return;

        sendTyping(mx, roomId, true);
        const sentTs = Date.now();
        statusSentTsRef.current = sentTs;

        // Don't believe server will timeout typing status;
        // Clear typing status after timeout if already not;
        setTimeout(() => {
          if (statusSentTsRef.current === sentTs) {
            sendTyping(mx, roomId, false);
            statusSentTsRef.current = 0;
          }
        }, TYPING_TIMEOUT_MS);
        return;
      }

      if (Date.now() - statusSentTsRef.current < TYPING_TIMEOUT_MS) {
        sendTyping(mx, roomId, false);
      }
      statusSentTsRef.current = 0;
    };
  }, [mx, roomId]);

  return sendTypingStatus;
};
