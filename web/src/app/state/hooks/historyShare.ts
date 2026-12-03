import { useCallback, useSyncExternalStore } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { HistoryShare } from '../../../backend/protocol.gen';
import {
  HistoryShareState,
  historyShareState,
  inviteSent,
  shareHistoryAgain,
  subscribeHistoryShare,
} from '../historyShare';

/** What became of the room's history keys for an invitee of the current account. */
export const useHistoryShare = (
  roomId: string,
  userId: string
): [HistoryShareState | undefined, () => void] => {
  const account = useAccount();
  const command = useCommand();
  const snapshot = useCallback(
    () => historyShareState(account, roomId, userId),
    [account, roomId, userId]
  );
  const state = useSyncExternalStore(subscribeHistoryShare, snapshot, snapshot);
  const tryAgain = useCallback(() => {
    shareHistoryAgain(account, roomId, userId, () =>
      command('room.shareHistory', { roomId, userId })
    );
  }, [account, command, roomId, userId]);
  return [state, tryAgain];
};

/** Records how an invite sent by the current account went. */
export const useInviteSent = () => {
  const account = useAccount();
  return useCallback(
    (roomId: string, userId: string, history: HistoryShare | undefined) =>
      inviteSent(account, roomId, userId, history),
    [account]
  );
};
