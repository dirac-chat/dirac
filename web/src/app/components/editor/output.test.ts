import test from 'node:test';
import assert from 'node:assert/strict';
import { Descendant } from 'slate';
import { line } from '../../../../tests/support/slateEditor';
import { BlockType } from './types';
import {
  collectMentions,
  customHtmlEqualsPlainText,
  toMatrixCustomHTML,
  toPlainText,
  trimCommand,
  trimCustomHtml,
} from './output';
import { createCommandElement, createEmoticonElement, createMentionElement } from './utils';

const AS_SENT = { allowTextFormatting: true };
const WITH_MARKDOWN = {
  allowTextFormatting: true,
  allowInlineMarkdown: true,
  allowBlockMarkdown: true,
};
const html = (...nodes: Descendant[]) => toMatrixCustomHTML(nodes, AS_SENT);
const plain = (...nodes: Descendant[]) => toPlainText(nodes, false);

const item = (type: BlockType.ListItem | BlockType.QuoteLine | BlockType.CodeLine, text: string) =>
  ({ type, children: [{ text }] } as Descendant);
const lines = (
  type:
    | BlockType.OrderedList
    | BlockType.UnorderedList
    | BlockType.BlockQuote
    | BlockType.CodeBlock,
  child: BlockType.ListItem | BlockType.QuoteLine | BlockType.CodeLine,
  ...texts: string[]
) => ({ type, children: texts.map((text) => item(child, text)) } as Descendant);

const list = (type: BlockType.OrderedList | BlockType.UnorderedList) =>
  lines(type, BlockType.ListItem, 'one', 'two');
const quote = lines(BlockType.BlockQuote, BlockType.QuoteLine, 'one', 'two');
const code = lines(BlockType.CodeBlock, BlockType.CodeLine, '<a> & *b*', '  c');

test('lines are sent with a break after each', () => {
  assert.equal(html(line('one'), line(''), line('two')), 'one<br/><br/>two<br/>');
  assert.equal(plain(line('one'), line(''), line('two')), 'one\n\ntwo\n');
  assert.equal(html(), '');
  assert.equal(plain(), '');
});

test('what a person writes is never taken for HTML', () => {
  assert.equal(html(line(`<b>&"'`)), '&lt;b&gt;&amp;&quot;&#39;<br/>');
  assert.equal(plain(line('<b>&')), '<b>&\n');
});

test('each format has its tag, and several go within each other in one order', () => {
  const tagged: [string, string][] = [
    ['bold', '<strong>a</strong>'],
    ['italic', '<i>a</i>'],
    ['underline', '<u>a</u>'],
    ['strikeThrough', '<s>a</s>'],
    ['code', '<code>a</code>'],
    ['spoiler', '<span data-mx-spoiler>a</span>'],
  ];
  tagged.forEach(([mark, expected]) => {
    assert.equal(html(line({ text: 'a', [mark]: true })), `${expected}<br/>`);
  });
  assert.equal(
    html(
      line({
        text: 'a',
        spoiler: true,
        code: true,
        strikeThrough: true,
        underline: true,
        italic: true,
        bold: true,
      })
    ),
    '<span data-mx-spoiler><code><s><u><i><strong>a</strong></i></u></s></code></span><br/>'
  );
});

test('formats are left out when they are not allowed, and in the plain text', () => {
  const words = line('a ', { text: 'b', bold: true, spoiler: true });
  assert.equal(toMatrixCustomHTML([words], {}), 'a b<br/>');
  assert.equal(plain(words), 'a b\n');
});

test('the blocks as HTML and as plain text', () => {
  assert.equal(
    html(list(BlockType.OrderedList)),
    '<ol><li><p>one</p></li><li><p>two</p></li></ol>'
  );
  assert.equal(
    html(list(BlockType.UnorderedList)),
    '<ul><li><p>one</p></li><li><p>two</p></li></ul>'
  );
  assert.equal(plain(list(BlockType.OrderedList)), '- one\n- two\n\n');
  assert.equal(plain(list(BlockType.UnorderedList)), '- one\n- two\n\n');
  assert.equal(html(quote), '<blockquote>one<br/>two<br/></blockquote>');
  assert.equal(plain(quote), '| one\n| two\n\n');
  ([1, 2, 3] as const).forEach((level) => {
    const heading: Descendant = { type: BlockType.Heading, level, children: [{ text: 'T' }] };
    assert.equal(html(heading), `<h${level}>T</h${level}>`);
    assert.equal(plain(heading), 'T\n');
  });
});

test('a format with no words in it is not sent', () => {
  const mention = createMentionElement('@ada:example.org', '@Ada', false);
  const nodes = [line({ text: '', bold: true }, mention, { text: '', spoiler: true, code: true })];
  const expected = '<a href="https://matrix.to/#/@ada:example.org">@Ada</a><br/>';
  assert.equal(html(...nodes), expected);
  assert.equal(toMatrixCustomHTML(nodes, WITH_MARKDOWN), expected);
});

test('Markdown is read on each side of a mention by itself', () => {
  const mention = createMentionElement('@a_b_c:example.org', '@*Ada*', false);
  const link = '<a href="https://matrix.to/#/@a_b_c:example.org">@*Ada*</a>';
  const words = ['**hi ', mention, ' there** *b*'];
  const expected = `**hi ${link} there** <i data-md="*">b</i>`;
  assert.equal(toMatrixCustomHTML([line(...words)], WITH_MARKDOWN), `${expected}<br/>`);
  const { children } = line(...words) as Extract<Descendant, { type: BlockType.Paragraph }>;
  const heading: Descendant = { type: BlockType.Heading, level: 1, children };
  assert.equal(toMatrixCustomHTML([heading], WITH_MARKDOWN), `<h1>${expected}</h1>`);
});

test('a piece that lacks a field, as an old draft may hold, is still sent', () => {
  const broken = (fields: object) => line({ ...fields, children: [{ text: '' }] } as never);
  assert.equal(html(broken({ type: BlockType.Emoticon })), '<br/>');
  assert.equal(plain(broken({ type: BlockType.Emoticon })), '\n');
  assert.equal(
    html(broken({ type: BlockType.Mention, id: '@ada:example.org' })),
    '<a href="https://matrix.to/#/@ada:example.org">@ada:example.org</a><br/>'
  );
});

test('code is sent as it is written, also with Markdown on', () => {
  const expected = '<pre><code>&lt;a&gt; &amp; *b*\n  c\n</code></pre>';
  assert.equal(html(code), expected);
  assert.equal(toMatrixCustomHTML([code], WITH_MARKDOWN), expected);
  assert.equal(plain(code), '<a> & *b*\n  c\n\n');
});

test('Markdown is read in lines and blocks, but not in words that have a format', () => {
  assert.equal(
    toMatrixCustomHTML([line('*a* ', { text: 'x *b* y', bold: true })], WITH_MARKDOWN),
    '<i data-md="*">a</i> <strong>x *b* y</strong><br/>'
  );
  const quoted = {
    type: BlockType.BlockQuote,
    children: [
      { type: BlockType.QuoteLine, children: [{ text: '*a* ' }, { text: 'x *b* y', bold: true }] },
    ],
  } as Descendant;
  assert.equal(
    toMatrixCustomHTML([quoted], WITH_MARKDOWN),
    '<blockquote><i data-md="*">a</i> <strong>x *b* y</strong><br/></blockquote>'
  );
  // The lines before and after a block are read apart.
  const around = toMatrixCustomHTML(
    [line('# Title'), list(BlockType.UnorderedList), line('*end*')],
    WITH_MARKDOWN
  );
  assert.equal(
    around,
    '<h1 data-md="#">Title</h1><ul><li><p>one</p></li><li><p>two</p></li></ul>' +
      '<i data-md="*">end</i><br/>'
  );
});

test('a mention links to the person, the room or the message, with its servers', () => {
  const user = createMentionElement('@ada:example.org', '@Ada <3', false);
  assert.equal(
    html(line(user)),
    '<a href="https://matrix.to/#/@ada:example.org">@Ada &lt;3</a><br/>'
  );
  assert.equal(plain(line('Hi ', user)), 'Hi @ada:example.org\n');
  const event = createMentionElement('!hall:example.org', '#Hall', false, '$event', [
    'example.org',
    'example.net',
  ]);
  assert.equal(
    html(line(event)),
    '<a href="https://matrix.to/#/!hall:example.org/$event?via=example.org&via=example.net">#Hall</a><br/>'
  );
  assert.equal(plain(line(event)), '!hall:example.org\n');
  assert.equal(
    html(line(createMentionElement('#hall:example.org', '#Hall', false, undefined, []))),
    '<a href="https://matrix.to/#/#hall:example.org">#Hall</a><br/>'
  );
});

test('an emoji is itself, or its picture with its shortcode', () => {
  assert.equal(html(line(createEmoticonElement('🙂', 'smile'))), '🙂<br/>');
  assert.equal(plain(line(createEmoticonElement('🙂', 'smile'))), '🙂\n');
  const custom = createEmoticonElement('mxc://example.org/abc', 'wa"ve');
  assert.equal(
    html(line(custom)),
    '<img data-mx-emoticon src="mxc://example.org/abc" alt="wa&quot;ve" title="wa&quot;ve" height="32" /><br/>'
  );
  assert.equal(plain(line(custom)), ':wa"ve:\n');
});

test('an address that is no picture’s is sent as words, not as a picture', () => {
  [
    'mxc://example.org/a b',
    'mxc://example.org/a"onerror="x',
    'mxc://example.org',
    'https://x.org/a',
  ].forEach((key) => {
    const sent = html(line(createEmoticonElement(key, 'x')));
    assert.ok(!sent.includes('<'.concat('img')), sent);
  });
  ['mxc://example.org:8448/a_b-c', 'mxc://[::1]:80/abc'].forEach((key) => {
    assert.ok(html(line(createEmoticonElement(key, 'x'))).startsWith('<img data-mx-emoticon '));
  });
});

test('a command is its name after a slash', () => {
  assert.equal(html(line('', createCommandElement('me'), ' waves')), '/me waves<br/>');
  assert.equal(plain(line('', createCommandElement('me'), ' waves')), '/me waves\n');
});

test('with Markdown on, the plain text drops the backslashes that keep signs as signs', () => {
  assert.equal(toPlainText([line('\\*a\\*')], true), '*a*\n');
  assert.equal(toPlainText([line('\\# a')], true), '# a\n');
  assert.equal(toPlainText([line('\\*a\\*')], false), '\\*a\\*\n');
  assert.equal(toPlainText([line('*a*')], true), '*a*\n');
});

test('whether the HTML says no more than the plain text', () => {
  assert.equal(customHtmlEqualsPlainText('one<br/>&lt;two', 'one\n<two'), true);
  assert.equal(customHtmlEqualsPlainText('<strong>one</strong>', 'one'), false);
  assert.equal(customHtmlEqualsPlainText('', ''), true);
});

test('one last break and the space around the HTML are trimmed', () => {
  assert.equal(trimCustomHtml(' one<br/>two<br/>'), 'one<br/>two');
  assert.equal(trimCustomHtml('one<br/><br/>'), 'one<br/>');
  assert.equal(trimCustomHtml('one'), 'one');
  assert.equal(trimCustomHtml(''), '');
});

test('a command’s name is cut from the start of the text, with the space around it', () => {
  assert.equal(trimCommand('me', '/me waves'), 'waves');
  assert.equal(trimCommand('me', '  /me   waves /me'), 'waves /me');
  assert.equal(trimCommand('me', '/me\nwaves'), '\nwaves');
  assert.equal(trimCommand('me', '/me'), '');
  assert.equal(trimCommand('me', 'I /me'), 'I /me');
  assert.equal(trimCommand('me', '/shrug'), '/shrug');
  assert.equal(trimCommand('a.b', '/axb c'), '/axb c');
});

test('who a draft mentions: people once, oneself never, the room by its name', () => {
  const me = '@me:example.org';
  const ada = '@ada:example.org';
  const mention = (id: string, name: string) => createMentionElement(id, name, false);
  const children: Descendant[] = [
    line(mention(ada, '@Ada'), ' ', mention(ada, '@Ada'), ' ', mention(me, '@Me')),
    line(mention('#hall:example.org', '#Hall'), ' @bo:example.org'),
    {
      type: BlockType.BlockQuote,
      children: [{ type: BlockType.QuoteLine, children: [mention('@bo:example.org', '@Bo')] }],
    },
  ];
  assert.deepEqual(collectMentions(me, { children }), {
    room: false,
    users: new Set([ada, '@bo:example.org']),
  });
  assert.deepEqual(collectMentions(null, { children }).users.has(me), true);
  const everyone = [line(mention('!hall:example.org', '@room'))];
  assert.deepEqual(collectMentions(me, { children: everyone }), { room: true, users: new Set() });
  // Someone who is named so is still one person.
  assert.deepEqual(collectMentions(me, { children: [line(mention(ada, '@room'))] }), {
    room: false,
    users: new Set([ada]),
  });
  assert.deepEqual(collectMentions(me, { children: [line(mention(me, '@room'))] }), {
    room: false,
    users: new Set(),
  });
  assert.deepEqual(collectMentions(me, { children: [] }), { room: false, users: new Set() });
});
