import { useCallback, useEffect, useRef } from 'react';
import { useCommand } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import { EditParams } from '../../../../backend/protocol.gen';

/** Whether `error` says the save was stopped by `cancel`. */
export const isCancelledEdit = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'cancelled';

/**
 * Saves edits of a message, each under an ID of its own: `cancel` asks the
 * backend to stop the save on its way, so it is not sent later, once its
 * message is (a save waits for the message's event ID, and for this run's
 * first sync). Unmounting cancels it too. The inline editor and the touch
 * composer save through this, alike.
 */
export const useEditSave = () => {
  const command = useCommand();
  const pending = useRef<string>(undefined);

  const cancel = useCallback(() => {
    const editId = pending.current;
    if (!editId) return;
    pending.current = undefined;
    command('timeline.cancelEdit', { editId }).catch((error) => {
      console.error('[useEditSave] Failed to cancel edit:', error);
    });
  }, [command]);
  useEffect(() => cancel, [cancel]);

  const save = useCallback(
    async (params: Omit<EditParams, 'editId'>) => {
      const editId = crypto.randomUUID();
      pending.current = editId;
      try {
        return await command('timeline.edit', { ...params, editId });
      } finally {
        if (pending.current === editId) pending.current = undefined;
      }
    },
    [command]
  );

  return { save, cancel };
};
