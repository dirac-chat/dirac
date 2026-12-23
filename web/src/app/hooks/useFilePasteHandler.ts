import { useCallback, ClipboardEventHandler } from 'react';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';

export const useFilePasteHandler = (
  onPaste: (files: File[], folders: string[]) => void
): ClipboardEventHandler =>
  useCallback(
    (evt) => {
      const files = getDataTransferFiles(evt.clipboardData) ?? [];
      const folders = getDataTransferFolders(evt.clipboardData);
      if (files.length + folders.length > 0) onPaste(files, folders);
    },
    [onPaste]
  );
