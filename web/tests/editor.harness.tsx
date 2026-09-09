import React, { useEffect, useState } from 'react';
import { MenuItem, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { createRoot } from 'react-dom/client';
import { Editor, Node, Transforms } from 'slate';
import { EDITOR_TO_PENDING_SELECTION, IS_ANDROID } from 'slate-dom';
import { ReactEditor } from 'slate-react';
import { CustomEditor, useEditor } from '../src/app/components/editor/Editor';
import { BlockType } from '../src/app/components/editor/types';
import {
  createMentionElement,
  moveCursor,
  replaceWithElement,
} from '../src/app/components/editor/utils';
import { AutocompleteMenu } from '../src/app/components/editor/autocomplete/AutocompleteMenu';

function Harness() {
  const editor = useEditor();
  const [autocomplete, setAutocomplete] = useState(false);
  const [inlineEmojiOpen, setInlineEmojiOpen] = useState(false);
  const handleCloseAutocomplete = () => {
    setAutocomplete(false);
    ReactEditor.focus(editor);
  };
  useEffect(() => {
    let keyDowns = 0;
    const api = {
      android: IS_ANDROID,
      keyDown: () => {
        keyDowns += 1;
      },
      reset(text: string, offset = text.length) {
        Transforms.removeNodes(editor, { at: [0] });
        Transforms.insertNodes(
          editor,
          {
            type: BlockType.Paragraph,
            children: [{ text }],
          },
          { at: [0] }
        );
        Transforms.select(editor, { path: [0, 0], offset });
        keyDowns = 0;
      },
      snapshot: () => ({
        text: Node.string(editor),
        selection: editor.selection,
        marks: Editor.marks(editor),
        keyDowns,
      }),
      insertWithStaleSelection() {
        const start = Editor.start(editor, []);
        EDITOR_TO_PENDING_SELECTION.set(editor, { anchor: start, focus: start });
        editor.insertText('!');
        return EDITOR_TO_PENDING_SELECTION.has(editor);
      },
      insertEmoji() {
        editor.insertNode({
          type: BlockType.Emoticon,
          key: '🙂',
          shortcode: ':slightly_smiling_face:',
          children: [{ text: '' }],
        });
        moveCursor(editor);
      },
      insertMention() {
        editor.insertNode(createMentionElement('@alice:example.org', 'Alice', true));
        moveCursor(editor);
      },
      focus: () => ReactEditor.focus(editor),
      openAutocomplete: () => setAutocomplete(true),
      openInlineEmoji() {
        ReactEditor.blur(editor);
        setInlineEmojiOpen(true);
      },
      closeInlineEmoji: () => setInlineEmojiOpen(false),
    };
    Object.assign(window, { editorTests: api });
  }, [editor]);

  return (
    <div style={{ paddingTop: 200 }}>
      {autocomplete && (
        <AutocompleteMenu headerContent="Mentions" requestClose={handleCloseAutocomplete}>
          <MenuItem
            as="button"
            onClick={() => {
              replaceWithElement(
                editor,
                { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: 4 } },
                createMentionElement('@alice:example.org', '@Alice', false)
              );
              moveCursor(editor, true);
              handleCloseAutocomplete();
            }}
          >
            Alice
          </MenuItem>
        </AutocompleteMenu>
      )}
      <CustomEditor
        editor={editor}
        focusOnInlineVoidTap={!inlineEmojiOpen}
        placeholder="Write a message"
        onKeyDown={() => {
          (window as unknown as { editorTests: { keyDown: () => void } }).editorTests.keyDown();
        }}
      />
      {inlineEmojiOpen && <input aria-label="Search emoji" />}
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing test root');
document.body.classList.add(configClass, varsClass);
createRoot(root).render(<Harness />);
