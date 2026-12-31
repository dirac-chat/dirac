import { ClipboardEventHandler, useCallback, useLayoutEffect, useRef } from 'react';
import { pastedFilesFrom } from '../host/ways';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';
import { pasteLimitNotice, readPastedFiles } from '../utils/pastedFiles';
import { usePushNotice } from './useNotice';

/**
 * Takes the files that are pasted, for the `place` that is open then. Words
 * that come with them are left to the field.
 */
export const useFilePasteHandler = (
  onPaste: (files: File[], folders: string[], place: string) => void,
  place: string
): ClipboardEventHandler => {
  const latest = useRef(onPaste);
  const pushNotice = usePushNotice();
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
        ({ files: given, refused, overLimit }) => {
          if (overLimit.length > 0) {
            // Several names take a while to read.
            pushNotice(pasteLimitNotice(overLimit), 'error', { stays: overLimit.length > 1 });
          }
          if (given.length === 0 && refused.length === 0) return;
          latest.current(given, refused, place);
        },
        (error) => {
          // eslint-disable-next-line no-console
          console.warn('[paste] the app could not say what was pasted', error);
        }
      );
    },
    [place, pushNotice]
  );
};
