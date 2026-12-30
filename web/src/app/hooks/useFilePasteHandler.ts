import { ClipboardEventHandler, useCallback, useLayoutEffect, useRef } from 'react';
import { pastedFilesFrom } from '../host/ways';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';
import { readPastedFiles } from '../utils/pastedFiles';

/**
 * Takes the files that are pasted, for the `place` that is open then. Words
 * that come with them are left to the field.
 */
export const useFilePasteHandler = (
  onPaste: (files: File[], folders: string[], place: string) => void,
  place: string
): ClipboardEventHandler => {
  const latest = useRef(onPaste);
  useLayoutEffect(() => {
    latest.current = onPaste;
  });
  return useCallback(
    (evt) => {
      const { clipboardData } = evt;
      const files = getDataTransferFiles(clipboardData) ?? [];
      const folders = getDataTransferFolders(clipboardData);
      if (files.length > 0 || folders.length > 0) {
        if (!clipboardData.getData('text/plain')) evt.preventDefault();
        latest.current(files, folders, place);
        return;
      }
      if (pastedFilesFrom() === 'event') return;
      // The event says nothing of a picture, so the app is asked after every
      // paste; the field has the words meanwhile.
      readPastedFiles().then(
        (pasted) => {
          if (pasted.files.length === 0 && pasted.refused.length === 0) return;
          latest.current(pasted.files, pasted.refused, place);
        },
        (error) => {
          // eslint-disable-next-line no-console
          console.warn('[paste] the app could not say what was pasted', error);
        }
      );
    },
    [place]
  );
};
