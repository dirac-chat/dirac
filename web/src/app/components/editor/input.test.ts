import test from 'node:test';
import assert from 'node:assert/strict';
import { Descendant } from 'slate';
import { line } from '../../../../tests/support/slateEditor';
import { htmlToEditorInput, plainToEditorInput } from './input';
import { toMatrixCustomHTML, trimCustomHtml } from './output';
import { BlockType } from './types';
import { createEmoticonElement, createMentionElement } from './utils';

const block = (type: BlockType, child: BlockType, ...texts: string[]) =>
  ({
    type,
    children: texts.map((text) => ({ type: child, children: [{ text }] })),
  } as Descendant);

/** The words of each line read from `html`, with Markdown on. */
const typed = (html: string) =>
  htmlToEditorInput(html, true).map((node) => {
    assert.ok('type' in node && node.type === BlockType.Paragraph, 'a plain line');
    return node.children.map((child) => ('text' in child ? child.text : '')).join('');
  });

test('plain text becomes one line for each of its lines', () => {
  assert.deepEqual(plainToEditorInput('one\n\ntwo'), [line('one'), line(''), line('two')]);
  assert.deepEqual(plainToEditorInput(''), [line('')]);
  assert.deepEqual(plainToEditorInput('*a*'), [line('*a*')]);
});

test('with Markdown on, signs of the text are kept from being read as Markdown', () => {
  assert.deepEqual(plainToEditorInput('*a*\n# b', true), [line('\\*a\\*'), line('\\# b')]);
});

test('each format is read from its tags', () => {
  const tags: [string, string][] = [
    ['<b>a</b>', 'bold'],
    ['<strong>a</strong>', 'bold'],
    ['<i>a</i>', 'italic'],
    ['<em>a</em>', 'italic'],
    ['<u>a</u>', 'underline'],
    ['<s>a</s>', 'strikeThrough'],
    ['<del>a</del>', 'strikeThrough'],
    ['<code>a</code>', 'code'],
    ['<span data-mx-spoiler>a</span>', 'spoiler'],
  ];
  tags.forEach(([html, mark]) => {
    assert.deepEqual(htmlToEditorInput(html), [line({ text: 'a', [mark]: true })], html);
  });
  assert.deepEqual(htmlToEditorInput('<b>a<i>b</i></b>c'), [
    line({ text: 'a', bold: true }, { text: 'b', bold: true, italic: true }, 'c'),
  ]);
  assert.deepEqual(htmlToEditorInput('<code>a<b>b</b></code>'), [
    line({ text: 'a', code: true }, { text: 'b', code: true, bold: true }),
  ]);
  assert.deepEqual(htmlToEditorInput('<sup>a</sup>'), [line('a')]);
});

test('breaks and paragraphs make lines', () => {
  assert.deepEqual(htmlToEditorInput('one<br/>two'), [line('one', ''), line('two')]);
  assert.deepEqual(htmlToEditorInput('one<p>two</p>three'), [
    line('one'),
    line('two'),
    line('three'),
  ]);
  assert.deepEqual(htmlToEditorInput(''), []);
});

test('what another app wrote keeps its words apart, line by line', () => {
  const written: [string, string[]][] = [
    // Line breaks and indentation in the source are not the message's.
    ['<p>one</p>\n<p>two\nthree</p>\n', ['one', 'two three']],
    ['one\n  two <b>three</b>\n<i>four</i>', ['one two three four']],
    ['one<br />\ntwo', ['one', 'two']],
    ['<p>one<br>two</p>', ['one', 'two']],
    ['<div>one</div><div>two<div>three</div></div>four', ['one', 'two', 'three', 'four']],
    ['one<hr>two', ['one', 'two']],
    ['<details><summary>one</summary>two</details>', ['one', 'two']],
    [
      '<table>\n<tr>\n<th>a</th>\n<th>b</th></tr>\n<tr><td>c</td><td>d</td></tr></table>',
      ['a b', 'c d'],
    ],
    ['<code>one<br>two</code>', ['one', 'two']],
    // An empty line stays one, and so does a space that is there to be seen.
    ['one<br><br>two', ['one', '', 'two']],
    ['one<p>&nbsp;</p>two', ['one', '\u00a0', 'two']],
  ];
  written.forEach(([html, lines]) => assert.deepEqual(typed(html), lines, html));

  const list = block(BlockType.UnorderedList, BlockType.ListItem, 'one', 'two', 'three');
  [
    '<ul>\n  <li>one</li>\n  <li>two</li>\n  <li>three</li>\n</ul>',
    '<ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>',
    '<ul><li>\n<p>one</p>\n<p>two</p>\n</li>\n<li>three</li></ul>',
  ].forEach((html) => assert.deepEqual(htmlToEditorInput(html), [list], html));
  assert.deepEqual(
    htmlToEditorInput(
      '<blockquote>\n<p>one</p>\n<pre><code>two\n  three</code></pre></blockquote>'
    ),
    [block(BlockType.BlockQuote, BlockType.QuoteLine, 'one', 'two', '  three')]
  );
  assert.deepEqual(htmlToEditorInput('<div><h2>one<br>two</h2><ul><li>a</li></ul></div>'), [
    {
      type: BlockType.Heading,
      level: 2,
      children: ['one', '', ' ', 'two'].map((text) => ({ text })),
    },
    block(BlockType.UnorderedList, BlockType.ListItem, 'a'),
  ]);
  assert.deepEqual(htmlToEditorInput('<strike>a</strike>'), [
    line({ text: 'a', strikeThrough: true }),
  ]);
});

test('text that only looks like Markdown is escaped at the start of any line', () => {
  assert.deepEqual(typed('<p># one</p><p>two<br># three # four</p>'), [
    '\\# one',
    'two',
    '\\# three # four',
  ]);
});

test('blocks are read as blocks', () => {
  assert.deepEqual(htmlToEditorInput('<ol><li>one</li><li><p>two</p></li></ol>'), [
    block(BlockType.OrderedList, BlockType.ListItem, 'one', 'two'),
  ]);
  assert.deepEqual(htmlToEditorInput('<ul><li>one</li></ul>'), [
    block(BlockType.UnorderedList, BlockType.ListItem, 'one'),
  ]);
  assert.deepEqual(htmlToEditorInput('<blockquote><p>one</p><p>two</p></blockquote>'), [
    block(BlockType.BlockQuote, BlockType.QuoteLine, 'one', 'two'),
  ]);
  assert.deepEqual(htmlToEditorInput('<pre><code>one\n  two\n</code></pre>'), [
    block(BlockType.CodeBlock, BlockType.CodeLine, 'one', '  two'),
  ]);
});

test('a heading below the third level is one of the third', () => {
  [1, 2, 3, 4, 5, 6].forEach((level) => {
    assert.deepEqual(htmlToEditorInput(`<h${level}>T</h${level}>`), [
      { type: BlockType.Heading, level: Math.min(level, 3), children: [{ text: 'T' }] },
    ]);
  });
});

test('code keeps its indentation and the empty lines around it', () => {
  assert.deepEqual(htmlToEditorInput('<pre><code>\n  one\n    two\n\n</code></pre>'), [
    block(BlockType.CodeBlock, BlockType.CodeLine, '', '  one', '    two', ''),
  ]);
});

test('what was typed as Markdown comes back as it was typed', () => {
  assert.deepEqual(typed('<strong data-md="**">a</strong> b'), ['**a** b']);
  assert.deepEqual(typed('<h2 data-md="##">T</h2>'), ['## T']);
  assert.deepEqual(typed('<blockquote data-md="&gt;">one<br/>two</blockquote>'), [
    '> one',
    '> two',
  ]);
  assert.deepEqual(
    typed('<pre data-md="```"><code class="language-js">  one\ntwo\n</code></pre>'),
    ['```js', '  one', 'two', '```']
  );
  assert.deepEqual(
    typed('<pre data-md="```"><code class="language-js" data-label="a.js">x</code></pre>'),
    ['```a.js', 'x', '```']
  );
});

test('a list typed as Markdown keeps its sign, or its number and counts on', () => {
  const items = (count: number) => '<li>a</li>'.repeat(count);
  assert.deepEqual(typed(`<ul data-md="*">${items(2)}</ul>`), ['* a', '* a']);
  assert.deepEqual(typed(`<ul data-md="-">${items(1)}</ul>`), ['- a']);
  assert.deepEqual(typed(`<ul data-md="">${items(1)}</ul>`), ['- a']);
  assert.deepEqual(typed(`<ol data-md="1">${items(3)}</ol>`), ['1. a', '2. a', '3. a']);
  assert.deepEqual(typed(`<ol data-md="8">${items(3)}</ol>`), ['8. a', '9. a', '10. a']);
  assert.deepEqual(typed(`<ol data-md="a">${items(2)}</ol>`), ['a. a', 'b. a']);
});

test('a link to a person, a room or a message is a mention, never a marked one', () => {
  const read = (href: string, name = 'name') => htmlToEditorInput(`<a href="${href}">${name}</a>`);
  assert.deepEqual(read('https://matrix.to/#/@ada:example.org', 'Ada'), [
    line(createMentionElement('@ada:example.org', 'Ada', false)),
  ]);
  assert.deepEqual(read('https://matrix.to/#/%23hall:example.org?via=example.net', ''), [
    line(
      createMentionElement('#hall:example.org', '#hall:example.org', false, undefined, [
        'example.net',
      ])
    ),
  ]);
  assert.deepEqual(read('https://matrix.to/#/!hall:example.org/$event?via=example.org'), [
    line(createMentionElement('!hall:example.org', 'name', false, '$event', ['example.org'])),
  ]);
});

test('any other link is written out in brackets', () => {
  assert.deepEqual(typed('<a href="https://example.org/a">here</a>'), [
    '[here](https://example.org/a)',
  ]);
});

test('a link that was typed stays one, and a link Markdown has no sign for is words', () => {
  assert.deepEqual(typed('<a data-md href="https://matrix.to/#/@ada:example.org">Ada</a>'), [
    '[Ada](https://matrix.to/#/@ada:example.org)',
  ]);
  assert.deepEqual(typed('<a href="mailto:a_b@example.org">mail</a>'), [
    '[mail](mailto:a\\_b@example.org)',
  ]);
});

test('a mention keeps the name it was written with, also the blanks in it', () => {
  const nameOf = (words: string) => {
    const [first] = htmlToEditorInput(
      `<a href="https://matrix.to/#/!hall:example.org">${words}</a>`
    );
    assert.ok('type' in first);
    const [mention] = first.children;
    return 'type' in mention && mention.type === BlockType.Mention && mention.name;
  };
  assert.equal(nameOf('@room '), '@room ');
  assert.equal(nameOf('@room'), '@room');
  assert.equal(nameOf('The\n  hall'), 'The hall');
  assert.equal(nameOf(' '), '!hall:example.org');
});

test('a link without an address leaves its words', () => {
  assert.deepEqual(typed('<a>here</a> and <a href="javascript:go()">there</a>'), [
    'here and there',
  ]);
});

test('a mention within code is its words, and a picture that is no emoji nothing', () => {
  const link = '<a href="https://matrix.to/#/@ada:example.org">Ada</a>';
  assert.deepEqual(htmlToEditorInput(`<code>${link}</code>`), [line({ text: 'Ada', code: true })]);
  assert.deepEqual(typed('a<img src="mxc://example.org/abc" alt="cat"/>b'), ['ab']);
});

test('code keeps the spoiler it stands in', () => {
  assert.deepEqual(htmlToEditorInput('<span data-mx-spoiler><code>a</code></span>'), [
    line({ text: 'a', spoiler: true, code: true }),
  ]);
});

test('a block with nothing in it has one empty line, and a rule none', () => {
  const empty: [string, Descendant[]][] = [
    ['<ul></ul>', [block(BlockType.UnorderedList, BlockType.ListItem, '')]],
    ['<ul><li></li></ul>', [block(BlockType.UnorderedList, BlockType.ListItem, '')]],
    ['<blockquote></blockquote>', [block(BlockType.BlockQuote, BlockType.QuoteLine, '')]],
    ['<pre></pre>', [block(BlockType.CodeBlock, BlockType.CodeLine, '')]],
    ['<h1></h1>', [{ type: BlockType.Heading, level: 1, children: [{ text: '' }] }]],
    ['<p></p>', [line('')]],
    ['<hr/>', []],
  ];
  empty.forEach(([html, nodes]) => assert.deepEqual(htmlToEditorInput(html), nodes, html));
  assert.deepEqual(typed('<blockquote data-md="&gt;"></blockquote>'), ['> ']);
  // The last line of a message is sent without a break, so one there is followed by another line.
  assert.deepEqual(typed('one<br>'), ['one', '']);
  assert.deepEqual(typed('one<br><br>'), ['one', '', '']);
  assert.deepEqual(typed('<p>one<br></p>'), ['one']);
});

test('signs that no format is typed with leave the format', () => {
  assert.deepEqual(htmlToEditorInput('<strong data-md="<img>">a</strong>'), [
    line({ text: 'a', bold: true }),
  ]);
  assert.deepEqual(htmlToEditorInput('<ol data-md="x) "><li>a</li></ol>'), [
    block(BlockType.OrderedList, BlockType.ListItem, 'a'),
  ]);
});

test('typed code that begins a line stays code', () => {
  assert.deepEqual(typed('<code data-md="```">npm test</code>'), ['```npm test```']);
});

test('an emoji’s picture is an emoji, one without a name too', () => {
  assert.deepEqual(
    htmlToEditorInput('<img data-mx-emoticon src="mxc://example.org/abc" alt="wave"/>'),
    [line(createEmoticonElement('mxc://example.org/abc', 'wave'))]
  );
  assert.deepEqual(htmlToEditorInput('<img data-mx-emoticon src="mxc://example.org/abc"/>'), [
    line(createEmoticonElement('mxc://example.org/abc', 'Unknown Emoji')),
  ]);
});

test('scripts and what stands in them never reach the editor', () => {
  assert.deepEqual(htmlToEditorInput('one<script>two()</script>'), [line('one')]);
});

test('what the toolbar makes is sent and read back as it was', () => {
  const written: Descendant[] = [
    line('one ', { text: 'two', bold: true }, ' ', { text: 'three', spoiler: true, italic: true }),
    { type: BlockType.Heading, level: 2, children: [{ text: 'Title' }] },
    block(BlockType.UnorderedList, BlockType.ListItem, 'a', 'b'),
    block(BlockType.CodeBlock, BlockType.CodeLine, 'if a', '  b'),
    line('Hi ', createMentionElement('@ada:example.org', '@Ada', false), ' there'),
  ];
  const sent = (nodes: Descendant[]) =>
    trimCustomHtml(toMatrixCustomHTML(nodes, { allowTextFormatting: true }));
  assert.equal(sent(htmlToEditorInput(sent(written))), sent(written));
});
