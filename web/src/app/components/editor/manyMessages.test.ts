// Messages of every kind, made by chance but the same ones each time: what was
// sent is read back to edit, and goes out as it was when nothing is changed.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Descendant } from 'slate';
import { editorWith } from '../../../../tests/support/slateEditor';
import { htmlToEditorInput } from './input';
import { toMatrixCustomHTML, toPlainText, trimCustomHtml } from './output';
import type { CustomElement, FormattedText, HeadingLevel } from './slate';
import { BlockType } from './types';
import { createCommandElement, createEmoticonElement, createMentionElement } from './utils';

type Inline = FormattedText | Extract<CustomElement, { type: BlockType.Mention }>;

const MESSAGES = 1000;

/** Numbers that look random and are the same in each run. */
const chance = (seed: number) => {
  let state = seed;
  const below = (end: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * end);
  };
  return {
    below,
    of: <T>(all: readonly T[]): T => all[below(all.length)],
    some: <T>(most: number, make: () => T): T[] => Array.from({ length: 1 + below(most) }, make),
  };
};
type Chance = ReturnType<typeof chance>;

const WORDS = (
  'one|two| |  |a_b_c|2 * 3|*|**|***|_|__|~~|~|"||"|`|``|```|\\|\\*|\\`|\\_|\\\\|<|>|&|&amp;|<b>|"|' +
  'it’s|\u05E9\u05DC\u05D5\u05DD|🎉|(|)|[|]|.|:|-|#|1.|a.|https://example.org/a_b_(c)|' +
  '[here](https://example.org/d_e_)|[Ada](https://matrix.to/#/@ada:example.org)|**bold**|*it*|' +
  '_it_|__under__|~~gone~~|`code *a*`|**a *b* c**|[ ](https://example.org)|\u00a0'
)
  .replace('"||"', '¦')
  .split('|')
  .map((word) => word.replace('¦', '||'))
  .concat('||hidden||');

const STARTS = (
  '||||* |- |- |# |### |> |> |>|1. |2. |10. |007. |999. |2026. |a. |i. |z. |C. |```|```js|```a.js|' +
  '\\* |\\# |\\> |\\```|\\\\- |*|#|  |-   '
).split('|');

const textOf = ({ of, below, some }: Chance): string =>
  below(12) === 0 ? '' : some(6, () => of(WORDS)).join(below(2) ? '' : ' ');

const FORMATS: Omit<FormattedText, 'text'>[] = [
  { bold: true },
  { italic: true, underline: true },
  { strikeThrough: true },
  { code: true },
  { code: true, bold: true },
  { spoiler: true },
  { spoiler: true, spoilerReason: 'the "end" > <that>' },
];

const lineOf = (by: Chance, start = ''): Inline[] => {
  const line: Inline[] = [{ text: start + textOf(by) }];
  if (by.below(3) > 0) return line;
  by.some(3, () => {
    const kind = by.below(6);
    if (kind === 0)
      line.push(createMentionElement('@ada:example.org', by.of(['@Ada', 'a_b_']), false));
    else if (kind === 1)
      line.push(
        createMentionElement('!hall:example.org', '#Hall *1*', false, '$event', ['example.org'])
      );
    else if (kind === 2) line.push(createEmoticonElement('mxc://example.org/abc', 'wave') as never);
    else line.push({ text: textOf(by), ...by.of(FORMATS) });
    line.push({ text: textOf(by) });
  });
  return line;
};

const messageOf = (by: Chance): Descendant[] =>
  by.some(5, (): Descendant => {
    const lines = (type: BlockType) => by.some(3, () => ({ type, children: lineOf(by) }));
    switch (by.below(16)) {
      case 0:
        return {
          type: BlockType.Heading,
          level: by.of<HeadingLevel>([1, 2, 3]),
          children: lineOf(by),
        } as Descendant;
      case 1:
        return { type: BlockType.BlockQuote, children: lines(BlockType.QuoteLine) } as Descendant;
      case 2:
        return { type: BlockType.OrderedList, children: lines(BlockType.ListItem) } as Descendant;
      case 3:
        return { type: BlockType.UnorderedList, children: lines(BlockType.ListItem) } as Descendant;
      case 4:
        return {
          type: BlockType.CodeBlock,
          children: by.some(4, () => ({
            type: BlockType.CodeLine,
            children: [{ text: textOf(by) }],
          })),
        } as Descendant;
      case 5:
        return {
          type: BlockType.Paragraph,
          children: [{ text: '' }, createCommandElement('me'), { text: textOf(by) }],
        } as Descendant;
      default:
        return { type: BlockType.Paragraph, children: lineOf(by, by.of(STARTS)) } as Descendant;
    }
  });

/** What a document goes out as. */
const sent = (document: Descendant[]) => {
  const { children } = editorWith(...document);
  const html = trimCustomHtml(
    toMatrixCustomHTML(children, {
      allowTextFormatting: true,
      allowBlockMarkdown: true,
      allowInlineMarkdown: true,
    })
  );
  return { html, plain: toPlainText(children, true).trim() };
};
/** The trim of a message takes the blank before its first ">", which is no quote then. */
const sameSign = (html: string): string => html.replace(/^(\\*)>/, '$1&gt;');
const again = (html: string) => sent(htmlToEditorInput(html, true));

/**
 * The plain text without what its HTML does not say: how many blanks stand
 * after the sign of a block, and how the items after the first were numbered.
 */
const said = (plain: string): string =>
  plain.replace(
    /^(?:> *|(?:\d{1,3}|[A-Za-z])\.(?: +|$)|(#+|[-*])(?: +|$))/gm,
    (_, sign) => `${sign ?? ''} `
  );

/** Where two texts part, with what stands around it; undefined where they are the same. */
const parting = (one: string, other: string): string | undefined => {
  if (one === other) return undefined;
  let at = 0;
  while (one[at] === other[at]) at += 1;
  const from = Math.max(0, at - 60);
  return [one, other].map((text) => JSON.stringify(text.slice(from, at + 60))).join(' became ');
};

/** The first few of the messages that `differs` tells something about. */
const differing = (count: number, differs: (by: Chance) => string | undefined): string[] => {
  const found: string[] = [];
  for (let seed = 1; seed <= count && found.length < 5; seed += 1) {
    const difference = differs(chance(seed * 7919));
    if (difference) found.push(`${seed}: ${difference}`);
  }
  return found;
};

test('a message that is read back and sent unchanged stays the same, however often', () => {
  const found = differing(MESSAGES, (by) => {
    const first = sent(messageOf(by));
    if (!first.html) return undefined;
    let last = first;
    for (let time = 1; time <= 3; time += 1) {
      const next = again(last.html);
      const difference =
        parting(sameSign(first.html), sameSign(next.html)) ??
        (time === 1
          ? parting(said(first.plain), said(next.plain))
          : parting(last.plain, next.plain));
      if (difference) return difference;
      last = next;
    }
    return undefined;
  });
  assert.deepEqual(found, []);
});

const TAGS =
  'b i u s del code strong em span p p div blockquote ul ol li pre h1 h4 a sup table tr td details'.split(
    ' '
  );
const NOTES: Record<string, string[]> = {
  b: ['', '**'],
  strong: ['**', '__', ''],
  i: ['*', '_'],
  em: ['_', ''],
  u: ['__'],
  s: ['~~'],
  code: ['`', '``', '```', ''],
  blockquote: ['>', ''],
  ul: ['-', '*', ''],
  ol: ['1', '007', '998', 'c', 'i', '-', '1000', ''],
  pre: ['```', '````', ''],
  h1: ['#', '###', ''],
};
const ADDRESSES = [
  'https://example.org/a_b',
  'https://example.org/(((a)))',
  'mailto:a_b@example.org',
  'https://matrix.to/#/@ada:example.org',
  'https://matrix.to/#/%23hall:example.org?via=example.net',
];

/** HTML as any other app may write it. */
const foreignHtml = (by: Chance, depth = 0): string =>
  by
    .some(4, () => {
      const kind = by.below(10);
      if (kind === 0) return by.of(['<br>', '<br/>', '\n', '<hr>', '\n  ']);
      if (kind === 1) return '<img data-mx-emoticon src="mxc://example.org/abc" alt="wave">';
      if (kind < 6 || depth > 3) {
        return textOf(by).replace(/[&<>]/g, (sign) => `&#${sign.charCodeAt(0)};`);
      }
      const tag = by.of(TAGS);
      const notes = NOTES[tag];
      const note = notes && by.below(2) ? ` data-md="${by.of(notes)}"` : '';
      const address = tag === 'a' ? ` href="${by.of(ADDRESSES)}"` : '';
      const spoiler = tag === 'span' ? ' data-mx-spoiler="the end"' : '';
      return `<${tag}${note}${address}${spoiler}>${foreignHtml(by, depth + 1)}</${tag}>`;
    })
    .join('');

test('a message of another app changes once at the most', () => {
  const found = differing(MESSAGES, (by) => {
    const first = again(foreignHtml(by));
    const second = again(first.html);
    const third = again(second.html);
    return (
      parting(sameSign(first.html), sameSign(second.html)) ??
      parting(second.html, third.html) ??
      parting(second.plain, third.plain)
    );
  });
  assert.deepEqual(found, []);
});

test('a sign that begins a line gets one backslash, in a message with formats too', () => {
  const written: [string, string][] = [
    ['* a <b>b</b>', '\\* a '],
    ['``` a <b>b</b>', '\\``` a '],
    ['*** a <b>b</b>', '\\*\\*\\* a '],
    ['- * a <b>b</b>', '\\- \\* a '],
    ['1. a_b <b>b</b>', '\\1. a\\_b '],
  ];
  written.forEach(([html, words]) => {
    const [line] = htmlToEditorInput(html, true);
    assert.deepEqual('type' in line && line.children[0], { text: words });
    assert.equal(again(again(html).html).html, html.replace(/b>/g, 'strong>'));
  });
});
