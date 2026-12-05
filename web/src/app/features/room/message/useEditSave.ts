import { useCallback, useEffect, useRef } from 'react';
import { useCommand } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import { EditParams } from '../../../../backend/protocol.gen';

/** Whether `error` says the save was stopped by `cancel`. */
export const isCancelledEdit = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'cancelled';

/**
 * Gives a save of a local echo an ID so Cancel can stop it while the backend
 * waits for the original send. Unmounting cancels that wait too.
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
    async (params: Omit<EditParams, 'editId'>, pendingEcho: boolean) => {
      if (!pendingEcho) return command('timeline.edit', params);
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
