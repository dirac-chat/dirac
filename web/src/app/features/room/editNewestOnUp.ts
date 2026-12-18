import { useCallback } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { Editor } from 'slate';
import { EventItem, TimelineItem } from '../../../backend/protocol.gen';
import { isEmptyEditor } from '../../components/editor';
import { useKeyDown } from '../../hooks/useKeyDown';
import { editableActiveElement } from '../../utils/dom';
import { newestEditable } from './message/messageEdit';

/**
 * The up arrow in the room's empty composer (`editor`) edits the newest
 * message the user can edit among `items()`.
 */
export const useEditNewestOnUp = (
  editor: Editor,
  items: () => readonly TimelineItem[],
  onEdit: (item: EventItem) => void
) =>
  useKeyDown(
    window,
    useCallback(
      (evt: KeyboardEvent) => {
        if (
          isKeyHotkey('arrowup', evt) &&
          editableActiveElement() &&
          document.activeElement?.getAttribute('data-editable-name') === 'RoomInput' &&
          isEmptyEditor(editor)
        ) {
          const editable = newestEditable(items());
          if (!editable) return;
          onEdit(editable);
          evt.preventDefault();
        }
      },
      [editor, items, onEdit]
    )
  );
