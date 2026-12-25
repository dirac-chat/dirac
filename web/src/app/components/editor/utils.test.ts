import test from 'node:test';
import assert from 'node:assert/strict';
import { Descendant, Editor, Node, Transforms } from 'slate';
import { caretAt, editorWith, line, outline } from '../../../../tests/support/slateEditor';
import { BlockType, MarkType } from './types';
import {
  createCommandElement,
  createEmoticonElement,
  createMentionElement,
  getBeginCommand,
  getPrevWorldRange,
  isEmptyEditor,
  moveCursor,
  replaceWithElement,
  resetEditor,
  resetEditorHistory,
} from './utils';

const selectAll = (editor: Editor) =>
  Transforms.select(editor, { anchor: Editor.start(editor, []), focus: Editor.end(editor, []) });

/** The text before the caret that a suggestion would replace. */
const wordBefore = (editor: Editor) => {
  const range = getPrevWorldRange(editor);
  return range && Editor.string(editor, range);
};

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
    assert.deepEqual(Editor.marks(editor), {});
    const start = { path: [0, 0], offset: 0 };
    assert.deepEqual(editor.selection, { anchor: start, focus: start });
  });
});

test('emptying an editor that is empty changes nothing, so nobody sees a change', () => {
  const editor = editorWith();
  editor.addMark(MarkType.Bold, true);
  const { children } = editor;
  resetEditor(editor);
  assert.equal(editor.children, children);
  assert.deepEqual(Editor.marks(editor), {});
  assert.deepEqual(editor.history.undos, []);
  // An empty heading, or a format that waits in the empty line, is something.
  const others: Descendant[] = [
    { type: BlockType.Heading, level: 2, children: [{ text: '' }] },
    line({ text: '', bold: true }),
  ];
  others.forEach((node) => {
    const other = editorWith(node);
    resetEditor(other);
    assert.deepEqual(other.children, [line('')]);
  });
});

test('emptying the editor keeps the line the caret is in, wherever it is', () => {
  const list: Descendant = {
    type: BlockType.UnorderedList,
    children: ['a', 'b', 'c'].map((text) => ({ type: BlockType.ListItem, children: [{ text }] })),
  };
  const mention = createMentionElement('@ada:example.org', '@Ada', false);
  const places: [Descendant[], number[]][] = [
    [
      [line('one'), line('two'), line('three')],
      [1, 0],
    ],
    [
      [line('one'), list, line('two')],
      [1, 1, 0],
    ],
    [
      [line('a ', { text: 'b', bold: true }, ' c'), line('two')],
      [0, 1],
    ],
    [
      [line('a ', mention, ' c'), line('two')],
      [0, 1, 0],
    ],
    [[{ type: BlockType.Heading, level: 2, children: [{ text: 'Title' }] }], [0, 0]],
  ];
  places.forEach(([nodes, caret]) => {
    const editor = editorWith(...nodes);
    Transforms.select(editor, { path: caret, offset: 0 });
    const before = editor.children;
    const kept = Editor.pathRef(editor, caret.slice(0, nodes[caret[0]] === list ? 2 : 1));
    resetEditor(editor);
    assert.deepEqual(kept.unref(), [0]);
    assert.deepEqual(editor.children, [line('')]);
    editor.undo();
    assert.deepEqual(editor.children, before);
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

test('what a mention, an emoji and a command are made of', () => {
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

test('what is written on a piece stands beside it, in the format switched on there', () => {
  const emoji = createEmoticonElement('🙂', 'smile');
  const command = createCommandElement('me');
  const written: [ReturnType<typeof line>, ReturnType<typeof line>][] = [
    [line('a', emoji, 'b'), line('a', { text: 'so', bold: true }, emoji, 'b')],
    [line('', command, ' b'), line('', command, { text: 'so', bold: true }, ' b')],
  ];
  written.forEach(([before, after]) => {
    const editor = editorWith(before);
    Transforms.select(editor, { path: [0, 1, 0], offset: 0 });
    editor.addMark(MarkType.Bold, true);
    editor.insertText('so');
    assert.deepEqual(editor.children, [after]);
    // A place given by code is taken as it is, and the caret stays on the piece.
    const other = editorWith(before);
    Transforms.select(other, { path: [0, 1, 0], offset: 0 });
    other.insertText('x', { at: { path: [0, 2], offset: 0 } });
    assert.equal(Editor.string(other, [0, 2])[0], 'x');
    assert.deepEqual(other.selection?.anchor, { path: [0, 1, 0], offset: 0 });
  });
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

test('the word before the caret is the same one through many formats, and none on a piece', () => {
  const bold = { text: '', bold: true };
  assert.equal(
    wordBefore(editorWith(line('Hi ', { ...bold, text: '@' }, 'a', { ...bold, text: 'da' }))),
    '@ada'
  );
  assert.equal(wordBefore(editorWith(line('Hi @a', { ...bold, text: 'da ' }))), undefined);
  assert.equal(wordBefore(editorWith(line('Hi ', { ...bold, text: 'b @a' }, 'da'))), '@ada');
  // The caret at the seam of two formats, on either side of it.
  const seam = editorWith(line('Hi @a', { ...bold, text: 'da' }));
  caretAt(seam, [0, 1], 0);
  assert.equal(wordBefore(seam), '@a');
  caretAt(seam, [0, 0], 3);
  assert.equal(wordBefore(seam), undefined);
  const piece = editorWith(line('Hi', createEmoticonElement('🙂', 'smile'), 'x'));
  caretAt(piece, [0, 1, 0], 0);
  assert.equal(getPrevWorldRange(piece), undefined);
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

test('the editor is empty with one line that holds nothing', () => {
  assert.equal(isEmptyEditor(editorWith()), true);
  assert.equal(isEmptyEditor(editorWith(line(' '))), false);
  assert.equal(isEmptyEditor(editorWith(line(''), line(''))), false);
  assert.equal(isEmptyEditor(editorWith(line(createEmoticonElement('🙂', 'smile')))), false);
  // An empty heading counts as empty, an empty list or quote does not.
  const empty = [{ text: '' }];
  const heading = editorWith({ type: BlockType.Heading, level: 1, children: empty });
  assert.equal(isEmptyEditor(heading), true);
  const blocks: Descendant[] = [
    { type: BlockType.UnorderedList, children: [{ type: BlockType.ListItem, children: empty }] },
    { type: BlockType.BlockQuote, children: [{ type: BlockType.QuoteLine, children: empty }] },
    { type: BlockType.CodeBlock, children: [{ type: BlockType.CodeLine, children: empty }] },
  ];
  blocks.forEach((block) => assert.equal(isEmptyEditor(editorWith(block)), false));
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
  const heading = editorWith({
    type: BlockType.Heading,
    level: 1,
    children: [{ text: '' }, me, { text: ' waves' }],
  });
  assert.equal(getBeginCommand(heading), undefined);
});
