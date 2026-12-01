import { useCallback, DragEventHandler, RefObject, useState, useEffect, useRef } from 'react';
import { getDataTransferFiles } from '../utils/dom';

export const useFileDropHandler = (onDrop: (file: File[]) => void): DragEventHandler =>
  useCallback(
    (evt) => {
      const files = getDataTransferFiles(evt.dataTransfer);
      if (files) onDrop(files);
    },
    [onDrop]
  );

export const useFileDropZone = (
  zoneRef: RefObject<HTMLElement | null>,
  onDrop: (file: File[]) => void
): boolean => {
  const dragCounterRef = useRef(0);
  const [active, setActive] = useState(false);

  const isFileDrag = useCallback((dataTransfer: DataTransfer | null | undefined): boolean => {
    if (!dataTransfer) return false;
    return Array.from(dataTransfer.types).includes('Files');
  }, []);

  const resetDropState = useCallback(() => {
    dragCounterRef.current = 0;
    setActive(false);
  }, []);

  useEffect(() => {
    const target = zoneRef.current;
    const handleDrop = (evt: DragEvent) => {
      evt.preventDefault();
      resetDropState();
      if (!evt.dataTransfer) return;
      const files = getDataTransferFiles(evt.dataTransfer);
      if (files) onDrop(files);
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
  }, [zoneRef, isFileDrag]);

  return active;
};
