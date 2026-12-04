import { useEffect } from 'react';
import { useStore } from 'jotai';
import { useAccount } from '../../../../backend/hooks';
import { movesToRestore } from '../../../state/room/movedTexts';
import { stageShareToRoom } from '../../share/stageShare';

/** Accounts whose moved texts this page has put back. */
const restored = new Set<string>();

/**
 * Puts the text of each held message moved to an encrypted room back in that
 * room's composer when the page starts again, until the text has left it
 * (see `movedTexts`).
 */
export function RestoreMovedTexts() {
  const account = useAccount();
  const store = useStore();
  useEffect(() => {
    if (restored.has(account)) return;
    restored.add(account);
    movesToRestore(account).forEach((move) => {
      stageShareToRoom(store, move.to, { files: [], text: move.text }).catch(() => {});
    });
  }, [account, store]);
  return null;
}
