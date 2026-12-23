import { useCallback, DragEventHandler, RefObject, useState, useEffect, useRef } from 'react';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';

/** Takes the files that were dropped, and the names of the folders. */
type OnDrop = (files: File[], folders: string[]) => void;

const handDrop = (dataTransfer: DataTransfer, onDrop: OnDrop) => {
  const files = getDataTransferFiles(dataTransfer) ?? [];
  const folders = getDataTransferFolders(dataTransfer);
  if (files.length + folders.length > 0) onDrop(files, folders);
};

export const useFileDropHandler = (onDrop: OnDrop): DragEventHandler =>
  useCallback((evt) => handDrop(evt.dataTransfer, onDrop), [onDrop]);

const isFileDrag = (dataTransfer: DataTransfer | null | undefined): boolean =>
  !!dataTransfer && Array.from(dataTransfer.types).includes('Files');

/** Files dropped where nothing takes them are left alone: a browser would open one in place of the app. */
export const useRefuseStrayFiles = (): void => {
  useEffect(() => {
    const refuse = (evt: DragEvent) => {
      if (evt.defaultPrevented || !evt.dataTransfer || !isFileDrag(evt.dataTransfer)) return;
      evt.preventDefault();
      // eslint-disable-next-line no-param-reassign
      evt.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', refuse);
    window.addEventListener('drop', refuse);
    return () => {
      window.removeEventListener('dragover', refuse);
      window.removeEventListener('drop', refuse);
    };
  }, []);
};

export const useFileDropZone = (
  zoneRef: RefObject<HTMLElement | null>,
  onDrop: OnDrop
): boolean => {
  const dragCounterRef = useRef(0);
  const [active, setActive] = useState(false);

  const resetDropState = useCallback(() => {
    dragCounterRef.current = 0;
    setActive(false);
  }, []);

  useEffect(() => {
    const target = zoneRef.current;
    const handleDrop = (evt: DragEvent) => {
      evt.preventDefault();
      resetDropState();
      if (evt.dataTransfer) handDrop(evt.dataTransfer, onDrop);
    };

    const handleGlobalDragEnd = () => {
      resetDropState();
    };

    const handleGlobalDrop = () => {
      resetDropState();
    };

    const handleWindowBlur = () => {
      resetDropState();
    };

    const handleWindowDragLeave = (evt: DragEvent) => {
      // A drag leaving the browser window can skip target-level cleanup.
      const leftWindow =
        evt.clientX <= 0 ||
        evt.clientY <= 0 ||
        evt.clientX >= window.innerWidth ||
        evt.clientY >= window.innerHeight;
      if (leftWindow) resetDropState();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        resetDropState();
      }
    };

    target?.addEventListener('drop', handleDrop);
    window.addEventListener('dragend', handleGlobalDragEnd);
    window.addEventListener('drop', handleGlobalDrop);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('dragleave', handleWindowDragLeave);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      target?.removeEventListener('drop', handleDrop);
      window.removeEventListener('dragend', handleGlobalDragEnd);
      window.removeEventListener('drop', handleGlobalDrop);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('dragleave', handleWindowDragLeave);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [zoneRef, onDrop, resetDropState]);

  useEffect(() => {
    const target = zoneRef.current;
    const handleDragEnter = (evt: DragEvent) => {
      if (!isFileDrag(evt.dataTransfer)) return;
      dragCounterRef.current += 1;
      setActive(true);
    };
    const handleDragLeave = () => {
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setActive(false);
    };
    const handleDragOver = (evt: DragEvent) => {
      if (!isFileDrag(evt.dataTransfer)) return;
      evt.preventDefault();
    };

    target?.addEventListener('dragenter', handleDragEnter);
    target?.addEventListener('dragleave', handleDragLeave);
    target?.addEventListener('dragover', handleDragOver);
    return () => {
      target?.removeEventListener('dragenter', handleDragEnter);
      target?.removeEventListener('dragleave', handleDragLeave);
      target?.removeEventListener('dragover', handleDragOver);
    };
  }, [zoneRef]);

  return active;
};
