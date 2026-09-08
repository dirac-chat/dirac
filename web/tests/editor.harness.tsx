import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Editor, Node, Transforms } from 'slate';
import { EDITOR_TO_PENDING_SELECTION, IS_ANDROID } from 'slate-dom';
import { ReactEditor } from 'slate-react';
import { CustomEditor, useEditor } from '../src/app/components/editor/Editor';
import { BlockType } from '../src/app/components/editor/types';
import { createMentionElement, moveCursor } from '../src/app/components/editor/utils';

function Harness() {
  const editor = useEditor();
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
    };
    Object.assign(window, { editorTests: api });
  }, [editor]);

  return (
    <CustomEditor
      editor={editor}
      placeholder="Write a message"
      onKeyDown={() => {
        (window as unknown as { editorTests: { keyDown: () => void } }).editorTests.keyDown();
      }}
    />
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing test root');
createRoot(root).render(<Harness />);
