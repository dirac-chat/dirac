import { useEffect, useEffectEvent } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import type { Editor } from 'slate';
import type { EventItem, TimelineItem } from '../../../backend/protocol.gen';
import { isBoxEmpty } from '../../components/editor';
import { belongsToComposing } from '../../utils/keyboard';
import { newestEditable } from './message/messageEdit';

/** The up arrow in the empty message box edits the newest message that can be edited. */
export const useEditNewestOnUp = (
  editor: Editor,
  items: () => readonly TimelineItem[],
  onEdit: (item: EventItem) => void
): void => {
  const handleKey = useEffectEvent((evt: KeyboardEvent) => {
    if (evt.defaultPrevented || belongsToComposing(evt) || !isKeyHotkey('arrowup', evt)) return;
    const field = document.activeElement?.closest('[data-editable-name="RoomInput"]');
    if (!field || !isBoxEmpty(editor)) return;
    const newest = newestEditable(items());
    if (!newest) return;
    evt.preventDefault();
    onEdit(newest);
  });

  useEffect(() => {
    const hear = (evt: KeyboardEvent) => handleKey(evt);
    window.addEventListener('keydown', hear);
    return () => window.removeEventListener('keydown', hear);
  }, []);
};
