import { Editor, Node, Range, Text } from 'slate';
import { MarkType } from './types';

const FORMATS = Object.values(MarkType);

/** The formats of what is typed next, or of the start of the selected words. */
export const formatsOn = (editor: Editor): MarkType[] => {
  const on = Editor.marks(editor);
  return on ? FORMATS.filter((format) => on[format]) : [];
};

/** Switches a format of the selected words, or of what is typed next. */
export const switchFormat = (editor: Editor, format: MarkType): void => {
  if (formatsOn(editor).includes(format)) editor.removeMark(format);
  else editor.addMark(format, true);
};

/** Takes every format off the selected words, or off what is typed next. */
export const dropFormats = (editor: Editor): void => {
  const { selection } = editor;
  if (!selection) return;
  const found = new Set(formatsOn(editor));
  if (Range.isExpanded(selection)) {
    // Words further on can have others than the first ones.
    Array.from(
      Node.texts(editor, { from: Range.start(selection).path, to: Range.end(selection).path })
    )
      .map(([text]) => text)
      .filter(Text.isText)
      .forEach((text) => FORMATS.filter((format) => text[format]).forEach((one) => found.add(one)));
  }
  found.forEach((format) => editor.removeMark(format));
};
