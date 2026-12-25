import test from 'node:test';
import assert from 'node:assert/strict';
import type { KeyboardEvent } from 'react';
import { Descendant, Editor } from 'slate';
import { caretAt, editorWith, line, outline } from '../../../../tests/support/slateEditor';
import { toggleKeyboardShortcut } from './keyboard';
import { BlockType, MarkType } from './types';
import { createEmoticonElement } from './utils';

/**
 * A press such as `Ctrl+Shift+b`, of the key at the place `code` where that
 * matters; says whether it was kept from the browser too.
 */
const press = (editor: Editor, keys: string, code?: string) => {
  const parts = keys.split('+');
  const key = parts.pop() ?? '';
  let prevented = false;
  const event = {
    key,
    code,
    ctrlKey: parts.includes('Ctrl'),
    shiftKey: parts.includes('Shift'),
    altKey: parts.includes('Alt'),
    metaKey: parts.includes('Meta'),
    preventDefault: () => {
      prevented = true;
    },
  };
  const taken = toggleKeyboardShortcut(editor, event as unknown as KeyboardEvent<Element>);
  return { taken, prevented };
};

const marksOf = (editor: Editor) =>
  Object.values(MarkType).filter((mark) => Editor.marks(editor)?.[mark]);

const block = (
  type: BlockType.BlockQuote | BlockType.CodeBlock | BlockType.UnorderedList,
  ...lines: string[]
): Descendant => {
  const child = {
    [BlockType.BlockQuote]: BlockType.QuoteLine,
    [BlockType.CodeBlock]: BlockType.CodeLine,
    [BlockType.UnorderedList]: BlockType.ListItem,
  }[type];
  return {
    type,
    children: lines.map((text) => ({ type: child, children: [{ text }] })),
  } as Descendant;
};

const BLOCKS = {
  '7': 'list-item in ordered-list: words',
  '8': 'list-item in unordered-list: words',
  "'": 'quote-line in block-quote: words',
  ';': 'code-line in code-block: words',
};

test('the keys of the formats', () => {
  const keys: Record<string, MarkType> = {
    b: MarkType.Bold,
    i: MarkType.Italic,
    u: MarkType.Underline,
    s: MarkType.StrikeThrough,
    '[': MarkType.Code,
    h: MarkType.Spoiler,
  };
  Object.entries(keys).forEach(([key, mark]) => {
    const editor = editorWith(line('Hello'));
    assert.deepEqual(press(editor, `Ctrl+${key}`), { taken: true, prevented: true });
    assert.deepEqual(marksOf(editor), [mark]);
    press(editor, `Ctrl+${key}`);
    assert.deepEqual(marksOf(editor), []);
  });
});

test('the keys of the blocks', () => {
  Object.entries(BLOCKS).forEach(([key, shown]) => {
    const editor = editorWith(line('words'));
    assert.deepEqual(press(editor, `Ctrl+${key}`), { taken: true, prevented: true });
    assert.deepEqual(outline(editor), [shown]);
    press(editor, `Ctrl+${key}`);
    assert.deepEqual(outline(editor), ['paragraph: words']);
  });
  [1, 2, 3].forEach((level) => {
    const editor = editorWith(line('words'));
    assert.equal(press(editor, `Ctrl+${level}`).taken, true);
    assert.deepEqual(outline(editor), [`heading ${level}: words`]);
    press(editor, `Ctrl+${level}`);
    assert.deepEqual(outline(editor), ['paragraph: words']);
  });
});

test('one kind of block is taken straight to another', () => {
  const editor = editorWith(line('words'));
  ['7', '8', ';', "'"].forEach((key) => {
    press(editor, `Ctrl+${key}`);
    assert.deepEqual(outline(editor), [BLOCKS[key as keyof typeof BLOCKS]]);
    press(editor, 'Ctrl+2');
    assert.deepEqual(outline(editor), ['heading 2: words']);
  });
  // Another level ends a heading too.
  press(editor, 'Ctrl+3');
  assert.deepEqual(outline(editor), ['paragraph: words']);
  assert.deepEqual(editor.children, [line('words')]);
});

test('only the line that a selection ends in changes, and the caret goes to its end', () => {
  const [start, end] = [
    { path: [0, 0], offset: 1 },
    { path: [2, 0], offset: 4 },
  ];
  // Whichever way it was selected.
  [
    [start, end],
    [end, start],
  ].forEach(([anchor, focus]) => {
    const editor = editorWith(line('one'), line('two'), line('three'));
    editor.selection = { anchor, focus };
    press(editor, "Ctrl+'");
    assert.deepEqual(outline(editor), [
      'paragraph: one',
      'paragraph: two',
      'quote-line in block-quote: three',
    ]);
    const caret = { path: [2, 0, 0], offset: 4 };
    assert.deepEqual(editor.selection, { anchor: caret, focus: caret });
  });
});

test('a line taken out of the middle of a block leaves a block on each side', () => {
  const editor = editorWith(block(BlockType.UnorderedList, 'one', 'two', 'three'));
  caretAt(editor, [0, 1, 0], 1);
  press(editor, 'Ctrl+8');
  assert.deepEqual(outline(editor), [
    'list-item in unordered-list: one',
    'paragraph: two',
    'list-item in unordered-list: three',
  ]);
  assert.equal(editor.children.length, 3);
});

test('the formats of selected words go together, also where the first word has none', () => {
  const words = () => line('a', { text: 'b', bold: true }, { text: 'c', italic: true, code: true });
  const editor = editorWith(words());
  editor.selection = { anchor: { path: [0, 1], offset: 0 }, focus: Editor.end(editor, []) };
  assert.equal(press(editor, 'Ctrl+e').taken, true);
  assert.deepEqual(editor.children, [line('abc')]);
  editor.undo();
  assert.deepEqual(editor.children, [words()]);
});

test('where a layout has no such letter or sign, the place of the key counts', () => {
  const formats: [string, string, MarkType][] = [
    ['и', 'KeyB', MarkType.Bold],
    ['ш', 'KeyI', MarkType.Italic],
    ['υ', 'KeyU', MarkType.Underline],
    ['ы', 'KeyS', MarkType.StrikeThrough],
    ['х', 'BracketLeft', MarkType.Code],
    ['ü', 'BracketLeft', MarkType.Code],
    ['Dead', 'BracketLeft', MarkType.Code],
    ['р', 'KeyH', MarkType.Spoiler],
  ];
  formats.forEach(([key, code, mark]) => {
    const editor = editorWith(line('Hello'));
    assert.deepEqual(press(editor, `Ctrl+${key}`, code), { taken: true, prevented: true }, key);
    assert.deepEqual(marksOf(editor), [mark]);
    assert.equal(press(editor, 'Ctrl+у', 'KeyE').taken, true);
    assert.deepEqual(marksOf(editor), []);
  });
  const blocks: [string, string, string][] = [
    ['è', 'Digit7', BLOCKS['7']],
    ['_', 'Digit8', BLOCKS['8']],
    ['ä', 'Quote', BLOCKS["'"]],
    ['ж', 'Semicolon', BLOCKS[';']],
    ['"', 'Digit3', 'heading 3: words'],
  ];
  blocks.forEach(([key, code, shown]) => {
    const editor = editorWith(line('words'));
    assert.equal(press(editor, `Ctrl+${key}`, code).taken, true, key);
    assert.deepEqual(outline(editor), [shown]);
  });
});

test('a Latin letter counts wherever it is, and what else means something stays so', () => {
  const editor = editorWith(line('Hello'));
  // On Dvorak: copy, cut and the smaller page are where B, I and the quote are elsewhere.
  [
    ['x', 'KeyB'],
    ['c', 'KeyI'],
    ['-', 'Quote'],
    ['m', 'Semicolon'],
    ['9', 'Digit7'],
  ].forEach(([key, code]) => {
    assert.deepEqual(press(editor, `Ctrl+${key}`, code), { taken: false, prevented: false }, key);
  });
  assert.equal(press(editor, 'Ctrl+b', 'KeyN').taken, true);
  assert.deepEqual(marksOf(editor), [MarkType.Bold]);
  // Without Ctrl, the place is nothing.
  assert.equal(press(editor, 'и', 'KeyB').taken, false);
});

test('a key without Ctrl, or with one modifier more, is left alone', () => {
  const editor = editorWith(line('Hello'));
  ['b', 'Shift+b', 'Alt+b', 'Meta+b', 'Ctrl+Shift+b', 'Ctrl+Alt+b', 'Ctrl+Meta+b'].forEach(
    (keys) => {
      assert.deepEqual(press(editor, keys), { taken: false, prevented: false }, keys);
    }
  );
  ['Ctrl+4', 'Ctrl+9', 'Ctrl+Shift+7', 'Ctrl+a', 'Enter', 'Tab', 'ArrowUp', 'x'].forEach((keys) => {
    assert.deepEqual(press(editor, keys), { taken: false, prevented: false }, keys);
  });
  assert.deepEqual(outline(editor), ['paragraph: Hello']);
  assert.deepEqual(marksOf(editor), []);
});

test('in a code block the keys of the formats do nothing', () => {
  const editor = editorWith(block(BlockType.CodeBlock, 'let a'));
  ['b', 'i', 'u', 's', '[', 'h'].forEach((key) => {
    assert.deepEqual(press(editor, `Ctrl+${key}`), {
      taken: false,
      prevented: false,
    });
  });
  assert.deepEqual(marksOf(editor), []);
  assert.equal(press(editor, 'Ctrl+8').taken, true);
  assert.deepEqual(outline(editor), ['list-item in unordered-list: let a']);
});

test('Escape and Ctrl+E take the formats off first, then leave the block', () => {
  ['Escape', 'Ctrl+e'].forEach((keys) => {
    const editor = editorWith(block(BlockType.BlockQuote, 'words'));
    press(editor, 'Ctrl+b');
    press(editor, 'Ctrl+h');
    assert.equal(press(editor, keys).taken, true);
    assert.deepEqual(marksOf(editor), []);
    assert.deepEqual(outline(editor), ['quote-line in block-quote: words']);
    assert.equal(press(editor, keys).taken, true);
    assert.deepEqual(outline(editor), ['paragraph: words']);
    assert.equal(press(editor, keys).taken, false);
    assert.deepEqual(outline(editor), ['paragraph: words']);
    // Without a caret there is nothing to leave, and the press is not used up.
    const untouched = editorWith(block(BlockType.BlockQuote, 'words'));
    untouched.selection = null;
    assert.equal(press(untouched, keys).taken, false);
    assert.deepEqual(outline(untouched), ['quote-line in block-quote: words']);
  });
});

test('Backspace within a line, or with words selected, is the editor’s own', () => {
  const editor = editorWith(block(BlockType.BlockQuote, 'words'));
  assert.equal(press(editor, 'Backspace').taken, false);
  editor.selection = { anchor: { path: [0, 0, 0], offset: 0 }, focus: Editor.end(editor, []) };
  assert.equal(press(editor, 'Backspace').taken, false);
  caretAt(editor, [0, 0, 0], 0);
  assert.equal(press(editor, 'Ctrl+Backspace').taken, false);
  editor.selection = null;
  assert.equal(press(editor, 'Backspace').taken, false);
  assert.deepEqual(outline(editor), ['quote-line in block-quote: words']);
});

test('Backspace at the start of a heading makes it a line', () => {
  const editor = editorWith({ type: BlockType.Heading, level: 2, children: [{ text: 'Title' }] });
  caretAt(editor, [0, 0], 0);
  assert.equal(press(editor, 'Backspace').taken, true);
  assert.deepEqual(outline(editor), ['paragraph: Title']);
});

test('Backspace at the start of the first or last line of a block takes that line out', () => {
  [BlockType.BlockQuote, BlockType.CodeBlock, BlockType.UnorderedList].forEach((type) => {
    const kind = outline(editorWith(block(type as BlockType.BlockQuote, '')))[0].slice(0, -2);
    const at = (index: number) => {
      const editor = editorWith(block(type as BlockType.BlockQuote, 'one', 'two', 'three'));
      caretAt(editor, [0, index, 0], 0);
      assert.equal(press(editor, 'Backspace').taken, true);
      return outline(editor);
    };
    assert.deepEqual(at(0), ['paragraph: one', `${kind}: two`, `${kind}: three`]);
    assert.deepEqual(at(2), [`${kind}: one`, `${kind}: two`, 'paragraph: three']);
  });
});

test('Backspace at the start of a line joins it to the line above', () => {
  const lines = editorWith(line('one'), line('two'));
  caretAt(lines, [1, 0], 0);
  assert.equal(press(lines, 'Backspace').taken, true);
  assert.deepEqual(outline(lines), ['paragraph: onetwo']);
});

test('Backspace joins lines whatever kind they are, and loses no word', () => {
  const heading: Descendant = { type: BlockType.Heading, level: 1, children: [{ text: 'one' }] };
  [BlockType.BlockQuote, BlockType.CodeBlock, BlockType.UnorderedList].forEach((type) => {
    const kind = type as BlockType.BlockQuote;
    const [first] = outline(editorWith(block(kind, 'one')));
    const middle = editorWith(block(kind, 'one', 'two', 'three'));
    caretAt(middle, [0, 1, 0], 0);
    assert.equal(press(middle, 'Backspace').taken, true);
    assert.deepEqual(outline(middle), [`${first}two`, first.replace('one', 'three')]);
    const after = editorWith(block(kind, 'one'), line('two'));
    caretAt(after, [1, 0], 0);
    assert.equal(press(after, 'Backspace').taken, true);
    assert.deepEqual(outline(after), [`${first}two`]);
  });
  const after = editorWith(heading, line('two'));
  caretAt(after, [1, 0], 0);
  assert.equal(press(after, 'Backspace').taken, true);
  assert.deepEqual(outline(after), ['heading 1: onetwo']);
});

test('Backspace in an empty editor changes nothing', () => {
  const editor = editorWith();
  assert.equal(press(editor, 'Backspace').taken, true);
  assert.deepEqual(outline(editor), ['paragraph: ']);
});

test('Backspace right after a piece in a line deletes what is before the caret', () => {
  const smile = () => createEmoticonElement('🙂', 'smile');
  const editor = editorWith(line('Hi ', smile()));
  assert.equal(press(editor, 'Backspace').taken, true);
  assert.deepEqual(editor.children, [line('Hi ')]);
  // The line stays the kind it is, also when the piece is all there is in it.
  ['1', "'", '8'].forEach((key) => {
    ['Hi ', ''].forEach((before) => {
      const other = editorWith(line(before, smile()));
      press(other, `Ctrl+${key}`);
      const [kind] = outline(other);
      assert.equal(press(other, 'Backspace').taken, true);
      assert.deepEqual(outline(other), [kind]);
      assert.ok(!JSON.stringify(other.children).includes('smile'), kind);
    });
  });
});
