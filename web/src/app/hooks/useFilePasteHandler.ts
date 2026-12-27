import { ClipboardEventHandler, useCallback } from 'react';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';

/** Takes the files that are pasted. Words that come with them are left to the field. */
export const useFilePasteHandler = (
  onPaste: (files: File[], folders: string[]) => void
): ClipboardEventHandler =>
  useCallback(
    (evt) => {
      const { clipboardData } = evt;
      const files = getDataTransferFiles(clipboardData) ?? [];
      const folders = getDataTransferFolders(clipboardData);
      if (files.length === 0 && folders.length === 0) return;
      if (!clipboardData.getData('text/plain')) evt.preventDefault();
      onPaste(files, folders);
    },
    [onPaste]
  );
