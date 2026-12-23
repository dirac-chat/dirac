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

test('a numbered list goes on past nine, and edits back with its numbers', () => {
  const typed = Array.from({ length: 12 }, (_, index) => `${index + 1}. item`).join('\n');
  assert.equal(tags(sent(typed)), `<ol start="1">${'<li>item</li>'.repeat(12)}</ol>`);
  assert.equal(edited(sent(typed)), typed);
  lists([
    ['98. one\n99. two\n100. three', '<ol start="98"><li>one</li><li>two</li><li>three</li></ol>'],
  ]);
});

test('a year at the start of a line, or an escaped number, is text', () => {
  assert.equal(sent('2026. A good year'), '2026. A good year');
  assert.equal(sent('\\10. as it is'), '10. as it is');
  assert.equal(edited('10. as it is'), '10. as it is');
  assert.equal(
    sent(toPlainText(htmlToEditorInput('10. as it is', true), false).trimEnd()),
    '10. as it is'
  );
});

test('a long text full of marks is sent, and edits back as it was', () => {
  const typed = '| my_file | 2 * 3 |\n'.repeat(1500).trimEnd();
  const html = sent(typed);
  assert.equal(edited(html), typed);
  assert.equal(edited(html).split('\n').length, 1500);
});

test('signs in formatted words from another app, or from the toolbar, stay the signs they are', () => {
  const html =
    '<strong>snake_case_</strong> <i>2*3*4</i> <span data-mx-spoiler>a ~~b~~</span> ' +
    '<code>a\\*b_c_</code><blockquote><u>_x_</u><br/></blockquote>';
  const editor = htmlToEditorInput(html, true);
  assert.equal(
    trimCustomHtml(
      toMatrixCustomHTML(editor, {
        allowTextFormatting: true,
        allowBlockMarkdown: true,
        allowInlineMarkdown: true,
      })
    ),
    html.replace('</code>', '</code><br/>')
  );
  assert.equal(toPlainText(editor, true).split('\n')[0], 'snake_case_ 2*3*4 a ~~b~~ a\\*b_c_');
});

test('a spoiler from another app keeps its reason when it is edited', () => {
  const again = (html: string) =>
    trimCustomHtml(
      toMatrixCustomHTML(htmlToEditorInput(html, true), {
        allowTextFormatting: true,
        allowBlockMarkdown: true,
        allowInlineMarkdown: true,
      })
    );
  const reasoned = 'so <span data-mx-spoiler="the &quot;end&quot; &amp; more">he leaves</span>';
  assert.equal(again(reasoned), reasoned);
  const plain = '<span data-mx-spoiler>he leaves</span>';
  assert.equal(again(plain), plain);
});
