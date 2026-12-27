import { KeyboardEvent, useCallback } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import type { Editor } from 'slate';
import { toggleKeyboardShortcut } from '../../../components/editor';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { useSetting } from '../../../state/preferences';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';

type BoxKeysOptions = {
  editor: Editor;
  onSubmit: () => void;
  onCloseSuggestions: () => void;
  /** Absent while no message is being edited. */
  onCancelEdit: (() => void) | undefined;
  /** Absent while none is answered. */
  onCancelReply: (() => void) | undefined;
};

/** What the keys do in the message box, beyond writing. */
export const useBoxKeys = ({
  editor,
  onSubmit,
  onCloseSuggestions,
  onCancelEdit,
  onCancelReply,
}: BoxKeysOptions) => {
  const [enterForNewline] = useSetting('enterForNewline');
  const isComposing = useComposingCheck();

  /** Does the innermost thing there is to end, and says whether there was one. */
  const stepBack = useCallback(
    (evt: KeyboardEvent): boolean => {
      if (document.querySelector('[data-autocomplete-menu]')) {
        onCloseSuggestions();
        return true;
      }
      if (onCancelEdit) {
        onCancelEdit();
        return true;
      }
      if (toggleKeyboardShortcut(editor, evt)) return true;
      if (!onCancelReply) return false;
      onCancelReply();
      return true;
    },
    [editor, onCloseSuggestions, onCancelEdit, onCancelReply]
  );

  return useCallback(
    (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        if (escapeTaken(evt.nativeEvent)) {
          evt.preventDefault();
          return;
        }
        // Held, it does no more than the first press did.
        if (!evt.repeat && !stepBack(evt)) return;
        takeEscape(evt.nativeEvent);
        evt.preventDefault();
        return;
      }
      const isEnter = isKeyHotkey('enter', evt);
      if (isKeyHotkey('mod+enter', evt) || (isEnter && !enterForNewline)) {
        if (isComposing(evt)) return;
        evt.preventDefault();
        if (!evt.repeat) onSubmit();
      } else if (isEnter || isKeyHotkey('shift+enter', evt)) {
        evt.preventDefault();
        editor.insertBreak();
      }
    },
    [editor, stepBack, enterForNewline, isComposing, onSubmit]
  );
};
