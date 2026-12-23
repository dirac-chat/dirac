import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor, Node, Transforms } from 'slate';
import { caretAt, editorWith, line, outline } from '../../../../tests/support/slateEditor';
import { BlockType, MarkType } from './types';
import {
  createCommandElement,
  createEmoticonElement,
  createLinkElement,
  createMentionElement,
  getBeginCommand,
  getPointUntilChar,
  getPrevWorldRange,
  headingLevel,
  isAnyMarkActive,
  isBlockActive,
  isEmptyEditor,
  isMarkActive,
  moveCursor,
  removeAllMark,
  replaceWithElement,
  resetEditor,
  resetEditorHistory,
  toggleBlock,
  toggleMark,
} from './utils';

const MARKS = Object.values(MarkType);

const selectAll = (editor: Editor) =>
  Transforms.select(editor, { anchor: Editor.start(editor, []), focus: Editor.end(editor, []) });

/** The text before the caret that a suggestion would replace. */
const wordBefore = (editor: Editor) => {
  const range = getPrevWorldRange(editor);
  return range && Editor.string(editor, range);
};

test('a format is put on what is typed next, and taken off again', () => {
  MARKS.forEach((mark) => {
    const editor = editorWith(line('Hello'));
    assert.equal(isMarkActive(editor, mark), false);
    toggleMark(editor, mark);
    assert.equal(isMarkActive(editor, mark), true);
    editor.insertText('!');
    assert.deepEqual(editor.children, [line('Hello', { text: '!', [mark]: true })]);
    toggleMark(editor, mark);
    assert.equal(isMarkActive(editor, mark), false);
    editor.insertText('?');
    assert.deepEqual(editor.children, [line('Hello', { text: '!', [mark]: true }, '?')]);
  });
});

test('a format is put on the selected words only', () => {
  const editor = editorWith(line('one two'));
  Transforms.select(editor, {
    anchor: { path: [0, 0], offset: 4 },
    focus: { path: [0, 0], offset: 7 },
  });
  toggleMark(editor, MarkType.Bold);
  toggleMark(editor, MarkType.Italic);
  assert.deepEqual(editor.children, [line('one ', { text: 'two', bold: true, italic: true })]);
  toggleMark(editor, MarkType.Bold);
  assert.deepEqual(editor.children, [line('one ', { text: 'two', italic: true })]);
});

test('whether any format is on, and taking all of them off', () => {
  const editor = editorWith(line('Hello'));
  assert.ok(!isAnyMarkActive(editor));
  MARKS.forEach((mark) => toggleMark(editor, mark));
  assert.ok(isAnyMarkActive(editor));
  removeAllMark(editor);
  assert.ok(!isAnyMarkActive(editor));
  MARKS.forEach((mark) => assert.equal(isMarkActive(editor, mark), false));

  const formatted = editorWith(line({ text: 'Hello', bold: true, spoiler: true }));
  selectAll(formatted);
  removeAllMark(formatted);
  assert.deepEqual(formatted.children, [line('Hello')]);
});

test('without a selection no format and no block is on', () => {
  const editor = editorWith(line({ text: 'Hello', bold: true }));
  editor.selection = null;
  assert.equal(isMarkActive(editor, MarkType.Bold), false);
  assert.ok(!isAnyMarkActive(editor));
  assert.equal(isBlockActive(editor, BlockType.Paragraph), false);
  assert.equal(headingLevel(editor), undefined);
});

test('a line becomes a list, a quote, a code block or a heading, and a line again', () => {
  const kinds: [BlockType, string][] = [
    [BlockType.OrderedList, 'list-item in ordered-list: words'],
    [BlockType.UnorderedList, 'list-item in unordered-list: words'],
    [BlockType.BlockQuote, 'quote-line in block-quote: words'],
    [BlockType.CodeBlock, 'code-line in code-block: words'],
    [BlockType.Heading, 'heading 1: words'],
  ];
  kinds.forEach(([format, shown]) => {
    const editor = editorWith(line('words'));
    assert.equal(isBlockActive(editor, format), false);
    assert.equal(isBlockActive(editor, BlockType.Paragraph), true);
    toggleBlock(editor, format);
    assert.deepEqual(outline(editor), [shown]);
    assert.equal(isBlockActive(editor, format), true);
    assert.equal(isBlockActive(editor, BlockType.Paragraph), false);
    toggleBlock(editor, format);
    assert.deepEqual(outline(editor), ['paragraph: words']);
  });
});

test('one kind of block is taken straight to another', () => {
  const editor = editorWith(line('words'));
  toggleBlock(editor, BlockType.OrderedList);
  toggleBlock(editor, BlockType.UnorderedList);
  assert.deepEqual(outline(editor), ['list-item in unordered-list: words']);
  toggleBlock(editor, BlockType.CodeBlock);
  assert.deepEqual(outline(editor), ['code-line in code-block: words']);
  toggleBlock(editor, BlockType.Heading, { level: 2 });
  assert.deepEqual(outline(editor), ['heading 2: words']);
  toggleBlock(editor, BlockType.BlockQuote);
  assert.deepEqual(outline(editor), ['quote-line in block-quote: words']);
  toggleBlock(editor, BlockType.Paragraph);
  assert.deepEqual(outline(editor), ['paragraph: words']);
});

test('a heading knows its level, and asking for a heading again ends it whatever the level', () => {
  ([1, 2, 3] as const).forEach((level) => {
    const editor = editorWith(line('words'));
    assert.equal(headingLevel(editor), undefined);
    toggleBlock(editor, BlockType.Heading, { level });
    assert.equal(headingLevel(editor), level);
  });
  const editor = editorWith(line('words'));
  toggleBlock(editor, BlockType.Heading, { level: 1 });
  toggleBlock(editor, BlockType.Heading, { level: 3 });
  assert.deepEqual(outline(editor), ['paragraph: words']);
});

test('only the line that a selection ends in changes, and the caret goes to its end', () => {
  const editor = editorWith(line('one'), line('two'), line('three'));
  selectAll(editor);
  toggleBlock(editor, BlockType.BlockQuote);
  assert.deepEqual(outline(editor), [
    'paragraph: one',
    'paragraph: two',
    'quote-line in block-quote: three',
  ]);
  const end = { path: [2, 0, 0], offset: 5 };
  assert.deepEqual(editor.selection, { anchor: end, focus: end });
});

test('a line taken out of the middle of a list leaves a list on each side', () => {
  const editor = editorWith({
    type: BlockType.UnorderedList,
    children: ['one', 'two', 'three'].map((text) => ({
      type: BlockType.ListItem,
      children: [{ text }],
    })),
  });
  caretAt(editor, [0, 1, 0], 1);
  toggleBlock(editor, BlockType.UnorderedList);
  assert.deepEqual(outline(editor), [
    'list-item in unordered-list: one',
    'paragraph: two',
    'list-item in unordered-list: three',
  ]);
  assert.equal(editor.children.length, 3);
});

test('emptying the editor leaves one plain empty line, whatever it held', () => {
  const holding = [
    editorWith(),
    editorWith(line('one'), line({ text: 'two', bold: true }), line('three')),
    editorWith({
      type: BlockType.CodeBlock,
      children: ['a', 'b'].map((text) => ({ type: BlockType.CodeLine, children: [{ text }] })),
    }),
    editorWith({ type: BlockType.Heading, level: 2, children: [{ text: 'Title' }] }),
    editorWith(line(createMentionElement('@ada:example.org', '@Ada', false))),
  ];
  holding.forEach((editor) => {
    resetEditor(editor);
    assert.deepEqual(outline(editor), ['paragraph: ']);
    assert.ok(isEmptyEditor(editor));
    assert.ok(!isAnyMarkActive(editor));
    const start = { path: [0, 0], offset: 0 };
    assert.deepEqual(editor.selection, { anchor: start, focus: start });
  });
});

test('emptying the editor can be undone until its history is dropped', () => {
  const editor = editorWith(line('Hello'));
  resetEditor(editor);
  editor.undo();
  assert.equal(Node.string(editor), 'Hello');
  resetEditor(editor);
  resetEditorHistory(editor);
  editor.undo();
  editor.redo();
  assert.equal(Node.string(editor), '');
  assert.deepEqual(editor.history, { undos: [], redos: [] });
});

test('what a mention, an emoji, a link and a command are made of', () => {
  assert.deepEqual(createMentionElement('@ada:example.org', '@Ada', true), {
    type: 'mention',
    id: '@ada:example.org',
    eventId: undefined,
    viaServers: undefined,
    highlight: true,
    name: '@Ada',
    children: [{ text: '' }],
  });
  const via = ['example.org', 'example.net'];
  const event = createMentionElement('!hall:example.org', '#Hall', false, '$event', via);
  assert.equal(event.eventId, '$event');
  assert.deepEqual(event.viaServers, via);
  assert.deepEqual(createEmoticonElement('mxc://example.org/wave', 'wave'), {
    type: 'emoticon',
    key: 'mxc://example.org/wave',
    shortcode: 'wave',
    children: [{ text: '' }],
  });
  assert.deepEqual(createCommandElement('me'), {
    type: 'command',
    command: 'me',
    children: [{ text: '' }],
  });
  assert.deepEqual(createLinkElement('https://example.org', 'here'), {
    type: 'link',
    href: 'https://example.org',
    children: [{ text: 'here' }],
  });
  const bold = [{ text: 'here', bold: true }];
  assert.deepEqual(createLinkElement('https://example.org', bold).children, bold);
  // Each is a piece of its own: an editor takes no node that another holds.
  assert.notEqual(createEmoticonElement('🙂', 'smile'), createEmoticonElement('🙂', 'smile'));
});

test('a completed word gives way to its mention, followed by a space', () => {
  const editor = editorWith(line('Hi @ad'));
  const range = getPrevWorldRange(editor);
  assert.ok(range);
  const mention = createMentionElement('@ada:example.org', '@Ada', false);
  replaceWithElement(editor, range, mention);
  moveCursor(editor, true);
  assert.deepEqual(editor.children, [line('Hi ', mention, ' ')]);
  const after = { path: [0, 2], offset: 1 };
  assert.deepEqual(editor.selection, { anchor: after, focus: after });
  editor.insertText('look');
  assert.deepEqual(editor.children, [line('Hi ', mention, ' look')]);
});

test('the caret steps over a piece without a space when none is asked for', () => {
  const editor = editorWith(line(''));
  const emoji = createEmoticonElement('🙂', 'smile');
  editor.insertNode(emoji);
  moveCursor(editor);
  assert.deepEqual(editor.children, [line('', emoji, '')]);
  const after = { path: [0, 2], offset: 0 };
  assert.deepEqual(editor.selection, { anchor: after, focus: after });
});

test('the word before the caret reaches back to a space or the start of its line', () => {
  assert.equal(wordBefore(editorWith(line('@ada'))), '@ada');
  assert.equal(wordBefore(editorWith(line('Hello :wa'))), ':wa');
  assert.equal(wordBefore(editorWith(line('Hello '))), undefined);
  assert.equal(wordBefore(editorWith(line(''))), undefined);
  // Only a space ends a word, not a tab or a hyphen.
  assert.equal(wordBefore(editorWith(line('a\tb-c'))), 'a\tb-c');
  // Letters after the caret do not belong to it.
  const inside = editorWith(line('Hello world'));
  caretAt(inside, [0, 0], 8);
  assert.equal(wordBefore(inside), 'wo');
});

test('on a later line, the word before the caret stops at the start of that line', () => {
  assert.equal(wordBefore(editorWith(line('one'), line('@ada'))), '@ada');
  assert.equal(wordBefore(editorWith(line('one'), line(''))), undefined);
  const quote = editorWith({
    type: BlockType.BlockQuote,
    children: ['one', ':wa'].map((text) => ({ type: BlockType.QuoteLine, children: [{ text }] })),
  });
  assert.equal(wordBefore(quote), ':wa');
});

test('the word before the caret goes on through a change of format', () => {
  assert.equal(wordBefore(editorWith(line('Hi @a', { text: 'da', bold: true }))), '@ada');
});

test('the word before the caret starts behind a piece that stands right before it', () => {
  const pieces = [
    () => createEmoticonElement('🙂', 'smile'),
    () => createMentionElement('@bo:example.org', '@Bo', false),
    () => createCommandElement('me'),
  ];
  pieces.forEach((piece) => {
    ['', 'Hi ', 'Hi'].forEach((before) => {
      const editor = editorWith(line(before, piece(), '@ada'));
      assert.equal(wordBefore(editor), '@ada');
      const caret = Editor.end(editor, []);
      assert.deepEqual(getPrevWorldRange(editor), {
        anchor: { path: [0, 2], offset: 0 },
        focus: caret,
      });
    });
    assert.equal(getPrevWorldRange(editorWith(line('Hi', piece()))), undefined);
  });
});

test('with words selected, or no caret, there is no word before the caret', () => {
  const editor = editorWith(line('Hello'));
  selectAll(editor);
  assert.equal(getPrevWorldRange(editor), undefined);
  Transforms.select(editor, {
    anchor: { path: [0, 0], offset: 2 },
    focus: { path: [0, 0], offset: 4 },
  });
  assert.equal(getPrevWorldRange(editor), undefined);
  editor.selection = null;
  assert.equal(getPrevWorldRange(editor), undefined);
});

test('looking back for a character stops after it, or where the line starts', () => {
  const editor = editorWith(line('one'), line('ab,cd'));
  const caret = Editor.end(editor, []);
  const back = (match: string) =>
    getPointUntilChar(editor, caret, { reverse: true, match: (char) => char === match });
  assert.deepEqual(back(','), { path: [1, 0], offset: 3 });
  assert.deepEqual(back('x'), { path: [1, 0], offset: 0 });
  assert.equal(back('d'), undefined);
});

test('the editor is empty with one line that holds nothing', () => {
  assert.equal(isEmptyEditor(editorWith()), true);
  assert.equal(isEmptyEditor(editorWith(line(' '))), false);
  assert.equal(isEmptyEditor(editorWith(line(''), line(''))), false);
  assert.equal(isEmptyEditor(editorWith(line(createEmoticonElement('🙂', 'smile')))), false);
  // An empty heading counts as empty, an empty list or quote does not.
  const heading = editorWith(line(''));
  toggleBlock(heading, BlockType.Heading);
  assert.equal(isEmptyEditor(heading), true);
  [BlockType.UnorderedList, BlockType.BlockQuote, BlockType.CodeBlock].forEach((format) => {
    const editor = editorWith(line(''));
    toggleBlock(editor, format);
    assert.equal(isEmptyEditor(editor), false, format);
  });
  const none = editorWith();
  none.children = [];
  assert.equal(isEmptyEditor(none), false);
});

test('a message runs a command only when it starts with it', () => {
  const me = createCommandElement('me');
  assert.equal(getBeginCommand(editorWith(line(me, ' waves'))), 'me');
  assert.equal(getBeginCommand(editorWith(line('  ', me, ' waves'))), 'me');
  assert.equal(getBeginCommand(editorWith(line('I ', me))), undefined);
  assert.equal(getBeginCommand(editorWith(line('/me waves'))), undefined);
  assert.equal(getBeginCommand(editorWith(line('one'), line(me))), undefined);
  assert.equal(getBeginCommand(editorWith(line(''))), undefined);
  // A second command is only words.
  assert.equal(getBeginCommand(editorWith(line(me, ' ', createCommandElement('shrug')))), 'me');
  const emoji = createEmoticonElement('🙂', 'smile');
  assert.equal(getBeginCommand(editorWith(line(emoji, me))), undefined);
  // Nor does one in a heading, a list or a quote run.
  const heading = editorWith(line(me, ' waves'));
  toggleBlock(heading, BlockType.Heading);
  assert.equal(getBeginCommand(heading), undefined);
});
