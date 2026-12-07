import { useEffect } from 'react';
import { useStore } from 'jotai';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import { reconcileMoves } from '../../../state/room/movedTexts';
import { stageShareToRoom } from '../../share/stageShare';

/** Accounts whose moved texts this page has put back. */
const restored = new Set<string>();

/**
 * Puts the text of each held message an earlier version moved to an
 * encrypted room back in that room's composer when the page starts again,
 * until the text has left it, after cancelling a held message whose move was
 * cut off (see `movedTexts`).
 */
export function RestoreMovedTexts() {
  const account = useAccount();
  const store = useStore();
  const command = useCommand();
  useEffect(() => {
    if (restored.has(account)) return;
    restored.add(account);
    reconcileMoves(
      account,
      async (move) => {
        try {
          const { cancelled } = await command('timeline.cancel', {
            roomId: move.from,
            focus: { t: 'live' },
            showHidden: false,
            itemId: move.txnId ?? '',
          });
          return cancelled ? 'cancelled' : 'sending';
        } catch (error) {
          return error instanceof BackendError && error.code === 'not_found' ? 'gone' : 'unknown';
        }
      },
      (move) => stageShareToRoom(store, account, move.to, { files: [], text: move.text })
    ).catch(() => {});
  }, [account, store, command]);
  return null;
}
