import assert from 'node:assert/strict';
import test from 'node:test';
import {
  escapeMarkdownBlockSequences,
  escapeMarkdownInlineSequences,
  parseBlockMD,
  parseInlineMD,
  unescapeMarkdownBlockSequences,
  unescapeMarkdownInlineSequences,
} from '.';

/** The HTML as it reads: without the notes on how it was typed. */
const plain = (html: string): string =>
  html
    .replace(/ data-md(="[^"]*")?/g, '')
    .replace(/<(\/?)strong>/g, '<$1b>')
    .replace(/<br\/><\/blockquote>/g, '</blockquote>')
    .replace(/<li><p>(.*?)<\/p><\/li>/g, '<li>$1</li>');
const inline = (text: string) => plain(parseInlineMD(text));
const block = (text: string) => plain(parseBlockMD(text, parseInlineMD));

const all = (read: (text: string) => string, cases: [string, string][]) =>
  cases.forEach(([text, html]) => assert.equal(read(text), html, text));
const asItIs = (read: (text: string) => string, texts: string[]) =>
  texts.forEach((text) => assert.equal(read(text), text));

test('each pair of marks makes its formatting', () => {
  all(inline, [
    ['**bold**', '<b>bold</b>'],
    ['*one*', '<i>one</i>'],
    ['_two_', '<i>two</i>'],
    ['__under__', '<u>under</u>'],
    ['~~gone~~', '<s>gone</s>'],
    ['`code`', '<code>code</code>'],
    ['||hidden||', '<span data-mx-spoiler>hidden</span>'],
    ['[a link](https://example.org/)', '<a href="https://example.org/">a link</a>'],
    ['so **much** and *more*', 'so <b>much</b> and <i>more</i>'],
  ]);
});

test('a mark alone, or with nothing between two, is text', () => {
  asItIs(inline, ['', 'a * b', '2 * 3', '**', '~~', '||', '`', '[a]', '[a](b)', 'a_b']);
  asItIs(inline, ['~one~', '|one|', '[a](ftp://example.org)', '[](https://example.org)']);
});

test('a row of signs, or one with a space beside it, is text', () => {
  asItIs(inline, ['Name: ____', '***** five', '~~~~~', '||||||', '*** ___', '__________']);
  asItIs(inline, ['2 * 3 * 4', 'a _ b _ c', '*a * b', '* a* b', '* * *', '_ _']);
  all(inline, [
    ['2 * 3 * 4 is *not* 2 * 5', '2 * 3 * 4 is <i>not</i> 2 * 5'],
    ['____ **a** ____', '____ <b>a</b> ____'],
    // A secret is one also with room around it.
    ['|| a ||', '<span data-mx-spoiler> a </span>'],
  ]);
});

test('formatting stands within other formatting', () => {
  all(inline, [
    ['*a **b** c*', '<i>a <b>b</b> c</i>'],
    ['*a **b***', '<i>a <b>b</b></i>'],
    ['_a __b__ c_', '<i>a <u>b</u> c</i>'],
    ['**a _b_ c**', '<b>a <i>b</i> c</b>'],
    ['***both***', '<b><i>both</i></b>'],
    ['||~~a~~ *b*||', '<span data-mx-spoiler><s>a</s> <i>b</i></span>'],
    ['[**a**](https://example.org)', '<a href="https://example.org"><b>a</b></a>'],
    ['__**a**__ **b**', '<u><b>a</b></u> <b>b</b>'],
  ]);
});

test('two signs make their format also with a space beside them, one does not', () => {
  all(inline, [
    ['** a **', '<b> a </b>'],
    ['~~a ~~ and __ b__', '<s>a </s> and <u> b</u>'],
    ['if (a || b || c)', 'if (a <span data-mx-spoiler> b </span> c)'],
  ]);
  asItIs(inline, ['* a*', '*a *', '_ a_', '_a _', '**a', 'a**', '**', '** **'.slice(0, 4)]);
});

test('of an uneven row of signs the last ones make the format', () => {
  all(inline, [
    ['***a**', '<b>*a</b>'],
    ['**a***', '<b>a*</b>'],
    ['*a**', '<i>a*</i>'],
    ['**a*', '*<i>a</i>'],
    ['__a_', '_<i>a</i>'],
    ['~~~a~~~', '<s>~a~</s>'],
    ['****a****', '<b><b>a</b></b>'],
    ['*a**b*', '<i>a*</i>b*'],
    ['||||a||||', '<span data-mx-spoiler><span data-mx-spoiler>a</span></span>'],
  ]);
});

test('what begins first goes before what begins within it', () => {
  all(inline, [
    ['*a _b* c_', '<i>a _b</i> c_'],
    ['**a ~~b** c~~', '<b>a ~~b</b> c~~'],
    ['*a* b *c', '<i>a</i> b *c'],
    ['a *b* c * d', 'a <i>b</i> c * d'],
  ]);
});

test('nothing is formatted in code or in an address', () => {
  all(inline, [
    ['`**a** _b_`', '<code>**a** _b_</code>'],
    ['`a` *b* `c`', '<code>a</code> <i>b</i> <code>c</code>'],
    ['*see* https://example.org/a_b_c', '<i>see</i> https://example.org/a_b_c'],
  ]);
  // An address is one with a scheme that opens; code before it is no part of it.
  all(inline, [
    ['foo://a*b*', 'foo://a<i>b</i>'],
    ['www.example.org/*a*', 'www.example.org/<i>a</i>'],
    ['`https://a`*b*', '<code>https://a</code><i>b</i>'],
    ['mxc://a_b_c', 'mxc://a_b_c'],
  ]);
  asItIs(inline, ['https://example.org/*a*_b_', 'ftp://example.org/__a__', 'http://a.org/~~b~~c']);
});

test('a link takes the brackets in its address along', () => {
  all(inline, [
    ['([a](https://example.org/b_(c)))', '(<a href="https://example.org/b_(c)">a</a>)'],
    ['[a](https://example.org/(b(c)d)) e)', '<a href="https://example.org/(b(c)d)">a</a> e)'],
    ['[a](https://example.org) (b)', '<a href="https://example.org">a</a> (b)'],
  ]);
  // The words begin at the first bracket, and the address with a small letter.
  all(inline, [
    ['[1] and [a](https://example.org)', '<a href="https://example.org">1] and [a</a>'],
    ['[ ](https://example.org)', '<a href="https://example.org"> </a>'],
    ['[a](https://b.example)*c*', '<a href="https://b.example">a</a><i>c</i>'],
  ]);
  asItIs(inline, ['[a](https://example.org b)', '[a](https://example.org/(b)']);
  asItIs(inline, ['[a](HTTPS://example.org)', '[a](https://example.org/(b(c(d))))']);
});

test('code stands within other formatting', () => {
  all(inline, [
    ['||the key is `a*b`||', '<span data-mx-spoiler>the key is <code>a*b</code></span>'],
    ['**run `npm test`** now', '<b>run <code>npm test</code></b> now'],
    ['~~`a` or `b`~~', '<s><code>a</code> or <code>b</code></s>'],
    ['[`a`](https://example.org)', '<a href="https://example.org"><code>a</code></a>'],
    ['`**` or **b `**`**', '<code>**</code> or <b>b <code>**</code></b>'],
  ]);
});

test('code between several backticks holds fewer', () => {
  all(inline, [
    ['``a`b``', '<code>a`b</code>'],
    ['```npm test```', '<code>npm test</code>'],
    ['`a``b` c', '<code>a``b</code> c'],
  ]);
  asItIs(inline, ['```', '```js', 'a ``b` c']);
  assert.equal(block('```npm```\nnow\n```'), '<code>npm</code><br/>now<br/>```');
});

test('underscores within a word are part of it', () => {
  asItIs(inline, [
    'my_file_name.txt',
    'snake_case_ and',
    'a _snake_case',
    'a__b__c',
    'año_nuevo_es',
    'x1_2_3',
    '語_語_語',
  ]);
  all(inline, [
    ['_my_file_ is it', '<i>my_file</i> is it'],
    ['(_a_), "_b_"!', '(<i>a</i>), "<i>b</i>"!'],
    ['__a_b__ and _c_', '<u>a_b</u> and <i>c</i>'],
    ['*_a_*', '<i><i>a</i></i>'],
  ]);
});

test('a backslash before a mark makes it text', () => {
  all(inline, [
    ['\\*a\\*', '*a*'],
    ['\\_a\\_ \\~~ \\|| \\`', '_a_ ~~ || `'],
    ['**a\\*b**', '<b>a*b</b>'],
    ['a \\ b \\n', 'a \\ b \\n'],
    // One backslash is for one sign, and the one before it stays.
    ['\\**a**', '*<i>a*</i>'],
    ['\\\\*a*', '\\*a*'],
    ['\\~\\~a', '~~a'],
    ['**a\\**', '*<i>a*</i>'],
    ['\\[a](https://example.org)', '\\<a href="https://example.org">a</a>'],
  ]);
  assert.equal(escapeMarkdownInlineSequences('a_b 2 * 3 |'), 'a\\_b 2 \\* 3 \\|');
  assert.equal(
    escapeMarkdownInlineSequences('_https://example.org/a_b_ c_'),
    '\\_https://example.org/a_b_ c\\_'
  );
});

test('a line that starts with a sign makes a block', () => {
  all(block, [
    ['# One', '<h1>One</h1>'],
    ['###### Six', '<h6>Six</h6>'],
    ['## **a** b', '<h2><b>a</b> b</h2>'],
    ['> one\n> _two_', '<blockquote>one<br/><i>two</i></blockquote>'],
    ['>one', '<blockquote>one</blockquote>'],
    ['- one\n- two', '<ul><li>one</li><li>two</li></ul>'],
    ['1. one\n2. two', '<ol start="1"><li>one</li><li>two</li></ol>'],
    ['```\na\n```', '<pre><code>a\n</code></pre>'],
  ]);
  asItIs(block, ['#One', '####### Seven', 'a > b', '-one', '*one', '1.one', '1) one', '- ', '#']);
  asItIs(block, ['-. one', '1 one', 'a one', '```', '```js']);
  // Neither is code that is left open, or that holds no line.
  all(block, [
    ['```js\na', '```js<br/>a'],
    ['```\n```', '```<br/>```'],
    // Nor what begins with more than a word.
    ['```js \na\n```', '```js <br/>a<br/>```'],
  ]);
  // The first line of code may look like its end, and spaces may stand behind that.
  assert.equal(block('```\n```\n```  \na'), '<pre><code>```\n</code></pre>a');
  // Any number of spaces stands between a sign and its words.
  all(block, [
    ['#   One', '<h1>One</h1>'],
    ['>   one', '<blockquote>one</blockquote>'],
    ['-   one', '<ul><li>one</li></ul>'],
    ['-  ', '<ul><li></li></ul>'],
  ]);
});

test('a list goes on with any number or letter, but not with another sign', () => {
  all(block, [
    ['1. one\na. two\n7. three', '<ol start="1"><li>one</li><li>two</li><li>three</li></ol>'],
    ['b. one\nC. two', '<ol start="2" type="a"><li>one</li><li>two</li></ol>'],
    ['01. one', '<ol start="01"><li>one</li></ol>'],
    ['- one\n* two', '<ul><li>one</li></ul><ul><li>two</li></ul>'],
  ]);
});

test('what was typed is noted as it was typed', () => {
  assert.equal(parseBlockMD('> a', parseInlineMD), '<blockquote data-md=">">a<br/></blockquote>');
  assert.equal(
    parseBlockMD('## ``a``', parseInlineMD),
    '<h2 data-md="##"><code data-md="``">a</code></h2>'
  );
});

test('code names its language, or a file and so its language', () => {
  all(block, [
    ['```a.\nb\n```', '<pre><code data-label="a.">b\n</code></pre>'],
    ['```js\na < b\n```', '<pre><code class="language-js">a < b\n</code></pre>'],
    ['```main.rs\na\n```', '<pre><code class="language-rs" data-label="main.rs">a\n</code></pre>'],
    ['```\n# a\n> b\n\n**c**\n```', '<pre><code># a\n> b\n\n**c**\n</code></pre>'],
    ['```\na\n```\nb', '<pre><code>a\n</code></pre>b'],
  ]);
});

test('lines before and after a block stay lines', () => {
  all(block, [
    ['one\ntwo', 'one<br/>two'],
    ['one\n\ntwo', 'one<br/><br/>two'],
    ['a\n# b\nc', 'a<br/><h1>b</h1>c'],
    ['a\n> b\nc', 'a<br/><blockquote>b</blockquote>c'],
    ['> a\n\n> b', '<blockquote>a</blockquote><br/><blockquote>b</blockquote>'],
    ['> a\n- b\n# c', '<blockquote>a</blockquote><ul><li>b</li></ul><h1>c</h1>'],
  ]);
});

test('a backslash before the sign of a line makes it text', () => {
  all(block, [
    ['\\# a', '# a'],
    ['\\> a', '> a'],
    ['\\- a\n\\* b\n\\1. c', '- a<br/>* b<br/>1. c'],
    ['\\```', '```'],
    ['\\\\# a', '\\# a'],
  ]);
});

test('a text with thousands of marks or blocks is read whole', () => {
  const many = (text: string) => text.repeat(5000);
  assert.equal(inline(many('*a* ')), many('<i>a</i> '));
  assert.equal(block(many('# a\n')), many('<h1>a</h1>'));
  assert.equal(unescapeMarkdownInlineSequences(many('a\\_')), many('a_'));
});

test('formatting around an address ends with it', () => {
  all(inline, [
    ['**https://example.org**', '<b>https://example.org</b>'],
    ['_https://example.org/a_b_!', '<i>https://example.org/a_b</i>!'],
    ['||https://example.org/a||, b', '<span data-mx-spoiler>https://example.org/a</span>, b'],
    ['**_https://example.org/_**', '<b><i>https://example.org/</i></b>'],
  ]);
});

/** What makes the text again when it is read as Markdown. */
const escaped = (text: string) =>
  text
    .split('\n')
    .map((line) => escapeMarkdownBlockSequences(line, escapeMarkdownInlineSequences))
    .join('\n');

test('60,000 signs are read at once, whatever they are', () => {
  const pieces =
    '* _ ~~ || ` \\ [ ] ( *_ _* *_~~||` *a a* _a _a* **a_ *a**b [a]( [a](https://x [[a](https://x) ' +
    '`a``b ||https://a|| https://a_ a:// \\* (((';
  const texts = [...pieces.split(' '), '*a ', ' a*', '** _', '```js\n', '- \n', '> *\n', '1. _\n'];
  const row = '*'.repeat(30_000);
  [
    ...texts.map((piece) => piece.repeat(Math.ceil(60_000 / piece.length))),
    `${row}a${row}`,
  ].forEach((text) => {
    // The time of the processor: other tests may keep this one waiting.
    const start = process.cpuUsage();
    parseBlockMD(text, parseInlineMD);
    unescapeMarkdownInlineSequences(escaped(text));
    const { user, system } = process.cpuUsage(start);
    const took = (user + system) / 1000;
    assert.ok(took < 1000, `${JSON.stringify(text.slice(0, 12))}: ${Math.round(took)} ms`);
  });
});
const TEXTS = [
  'plain words',
  '*a* _b_ __c__ ~~d~~ ||e|| `f` **g**',
  '# a',
  '> a > b',
  '- a\n* b\n1. c\na. d',
  '```\ncode\n```',
  'https://example.org/a_b_c*d*',
  'my_file_name',
  '2 * 3 * 4',
  '¯\\(ツ)/¯',
  '\\# a\n\\\\> b\n\\- c',
  '\\* a\n\\* *b*',
  '**`a` b** `c*d',
];

test('an escaped text reads as the text it was', () => {
  TEXTS.forEach((text) => assert.equal(block(escaped(text)), text.replace(/\n/g, '<br/>'), text));
});

test('and is the text it was once the backslashes are taken out', () => {
  TEXTS.forEach((text) =>
    assert.equal(
      escaped(text)
        .split('\n')
        .map((line) => unescapeMarkdownBlockSequences(line, unescapeMarkdownInlineSequences))
        .join('\n'),
      text
    )
  );
});
