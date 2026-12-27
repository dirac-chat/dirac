import { RefObject, useEffect, useEffectEvent, useState } from 'react';
import { getDataTransferFiles, getDataTransferFolders } from '../utils/dom';

/** Whether files are dragged, and not words, a link or a part of the app. */
const hasFiles = ({ dataTransfer }: DragEvent): boolean =>
  !!dataTransfer && Array.from(dataTransfer.types).includes('Files');

/** What the pointer says would become of the files. */
const showAs = (evt: DragEvent, effect: 'copy' | 'none'): void => {
  const { dataTransfer } = evt;
  if (dataTransfer) dataTransfer.dropEffect = effect;
};

/**
 * Takes the files that are dropped anywhere on an element, and says whether
 * some are being dragged over it.
 */
export const useFileDropZone = (
  zoneRef: RefObject<HTMLElement | null>,
  onDrop: (files: File[], folders: string[]) => void
): boolean => {
  const [isOver, setIsOver] = useState(false);
  const take = useEffectEvent(onDrop);

  useEffect(() => {
    const zone = zoneRef.current;
    if (!zone) return undefined;
    // Between two elements of the zone, the one that is entered says so before
    // the one that is left does.
    let entered: EventTarget | null = null;
    const end = () => {
      entered = null;
      setIsOver(false);
    };

    const handleEnter = (evt: DragEvent) => {
      if (!hasFiles(evt)) return;
      entered = evt.target;
      setIsOver(true);
    };
    const handleOver = (evt: DragEvent) => {
      if (!hasFiles(evt)) return;
      evt.preventDefault();
      showAs(evt, 'copy');
      entered ??= evt.target;
      setIsOver(true);
    };
    const handleLeave = (evt: DragEvent) => {
      if (evt.target === entered) end();
    };
    const handleDrop = (evt: DragEvent) => {
      end();
      if (!hasFiles(evt) || !evt.dataTransfer) return;
      evt.preventDefault();
      // The field under the pointer has no use for them.
      evt.stopPropagation();
      const { dataTransfer } = evt;
      take(getDataTransferFiles(dataTransfer) ?? [], getDataTransferFolders(dataTransfer));
    };
    /** An element that goes while it is dragged over never says that it was left. */
    const handleElsewhere = ({ target }: DragEvent) => {
      if (!(target instanceof Node) || !zone.contains(target)) end();
    };
    const handleHidden = () => {
      if (document.hidden) end();
    };

    zone.addEventListener('dragenter', handleEnter);
    zone.addEventListener('dragover', handleOver);
    zone.addEventListener('dragleave', handleLeave);
    zone.addEventListener('drop', handleDrop);
    window.addEventListener('dragenter', handleElsewhere);
    window.addEventListener('dragend', end);
    window.addEventListener('blur', end);
    document.addEventListener('visibilitychange', handleHidden);
    return () => {
      zone.removeEventListener('dragenter', handleEnter);
      zone.removeEventListener('dragover', handleOver);
      zone.removeEventListener('dragleave', handleLeave);
      zone.removeEventListener('drop', handleDrop);
      window.removeEventListener('dragenter', handleElsewhere);
      window.removeEventListener('dragend', end);
      window.removeEventListener('blur', end);
      document.removeEventListener('visibilitychange', handleHidden);
      setIsOver(false);
    };
  }, [zoneRef]);

  return isOver;
};

/**
 * Keeps the browser from opening files that are let go where nothing takes
 * them, and has the pointer say so. Once for the whole app.
 */
export const useRefuseStrayFiles = (): void => {
  useEffect(() => {
    const refuse = (evt: DragEvent) => {
      if (evt.defaultPrevented || !hasFiles(evt)) return;
      evt.preventDefault();
      showAs(evt, 'none');
    };
    window.addEventListener('dragover', refuse);
    window.addEventListener('drop', refuse);
    return () => {
      window.removeEventListener('dragover', refuse);
      window.removeEventListener('drop', refuse);
    };
  }, []);
};
