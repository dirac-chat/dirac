import assert from 'node:assert/strict';
import test from 'node:test';
import type { Descendant } from 'slate';
import { htmlToEditorInput } from './input';
import { toMatrixCustomHTML, toPlainText, trimCustomHtml } from './output';
import { BlockType } from './types';

/** The formatted body a typed text goes out with, as the composer makes it. */
const sent = (text: string): string => {
  const typed: Descendant[] = text
    .split('\n')
    .map((line) => ({ type: BlockType.Paragraph, children: [{ text: line }] }));
  return trimCustomHtml(
    toMatrixCustomHTML(typed, {
      allowTextFormatting: true,
      allowBlockMarkdown: true,
      allowInlineMarkdown: true,
    })
  );
};
/** The text to edit that a formatted body gives. */
const edited = (html: string): string => toPlainText(htmlToEditorInput(html, true), true).trimEnd();
/** The tags of a formatted body, without the composer's own notes. */
const tags = (html: string): string => html.replace(/ data-md="[^"]*"|<\/?p>/g, '');

const lists = (cases: [string, string][]) =>
  cases.forEach(([text, html]) => {
    assert.equal(tags(sent(text)), html);
    assert.equal(edited(sent(text)), text);
  });

test('a list typed with - or * is bulleted, and edits back to its marker', () => {
  lists([
    ['- one\n- two', '<ul><li>one</li><li>two</li></ul>'],
    ['* one\n* two', '<ul><li>one</li><li>two</li></ul>'],
    ['- one\n* two', '<ul><li>one</li></ul><ul><li>two</li></ul>'],
    ['- one\n1. two', '<ul><li>one</li></ul><ol start="1"><li>two</li></ol>'],
  ]);
});

test('a list sent as a numbered one before edits back to what was typed', () => {
  assert.equal(
    edited('<ol data-md="-"><li><p>one</p></li><li><p>two</p></li></ol>'),
    '- one\n- two'
  );
});

test('a list typed with letters goes on from its first', () => {
  lists([
    ['a. one\nb. two', '<ol type="a"><li>one</li><li>two</li></ol>'],
    ['C. one\nD. two', '<ol start="3" type="A"><li>one</li><li>two</li></ol>'],
    ['i. one', '<ol type="i"><li>one</li></ol>'],
  ]);
});
