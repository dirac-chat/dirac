import { useCallback, useSyncExternalStore } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { HistoryShare } from '../../../backend/protocol.gen';
import {
  HistoryShareState,
  historyShareState,
  sendInvite,
  shareHistoryAgain,
  subscribeHistoryShare,
} from '../historyShare';

/** What became of the room's history keys for an invitee of the current account. */
export const useHistoryShare = (
  roomId: string,
  userId: string
): [HistoryShareState | undefined, (shown?: HistoryShare) => void] => {
  const account = useAccount();
  const command = useCommand();
  const snapshot = useCallback(
    () => historyShareState(account, roomId, userId),
    [account, roomId, userId]
  );
  const state = useSyncExternalStore(subscribeHistoryShare, snapshot, snapshot);
  const tryAgain = useCallback(
    (shown?: HistoryShare) => {
      shareHistoryAgain(
        account,
        roomId,
        userId,
        () => command('room.shareHistory', { roomId, userId }),
        shown
      );
    },
    [account, command, roomId, userId]
  );
  return [state, tryAgain];
};

/** Sends an invite as the current account and records what became of the keys. */
export const useSendInvite = () => {
  const account = useAccount();
  return useCallback(
    (roomId: string, userId: string, invite: () => Promise<HistoryShare | undefined>) =>
      sendInvite(account, roomId, userId, invite),
    [account]
  );
};
