import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HTMLReactParserOptions } from 'html-react-parser';
import '../../../tests/support/stylesInNode';
import { sanitizeCustomHtml } from '../utils/sanitize';

// The settings are read when the reader is imported. This file runs in a process of its own.
globalThis.localStorage = { getItem: () => null, setItem: () => undefined } as unknown as Storage;

const ME = '@me:example.org';
let reader: typeof import('./react-custom-html-parser');
let options: HTMLReactParserOptions;
before(async () => {
  reader = await import('./react-custom-html-parser');
  const { renderMention, makeMentionCustomProps, factoryRenderLinkifyWithMention } = reader;
  const context: Parameters<typeof reader.getHtmlParser>[0] = {
    userId: ME,
    room: (id) =>
      ['!harbor:example.org', '#harbor:example.org'].includes(id)
        ? { roomId: '!harbor:example.org', name: 'Harbor' }
        : undefined,
    memberName: (userId) => (userId === '@ann:example.org' ? 'Ann B' : undefined),
    mediaUrl: (mxc) => (mxc.startsWith('mxc://') ? `https://media.example/${mxc.slice(6)}` : mxc),
  };
  const here = '!here:example.org';
  options = reader.getHtmlParser(context, here, {
    linkifyOpts: {
      ...reader.LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(context, here, href, makeMentionCustomProps())
      ),
    },
  });
});

/** What a formatted body shows as, without how it looks. */
const shown = (html: string): string =>
  renderToStaticMarkup(
    createElement(Fragment, null, reader.parseMessageHtml(sanitizeCustomHtml(html), options))
  ).replace(/ (?:class|style|dir|target|rel|tabindex|aria-controls|id|data-[a-z-]+)="[^"]*"/gi, '');
/** Only its words. */
const words = (html: string): string => shown(html).replace(/<[^>]*>/g, '');

test('formatting shows as the tags that mean it', () => {
  const same = [
    '<b>a</b> <strong>b</strong> <i>c</i> <em>d</em> <u>e</u> <s>f</s> <del>g</del>',
    '<sup>a</sup><sub>b</sub>',
    '<p>a</p><p>b<br/>c</p>',
    '<ul><li>a<ul><li>b</li></ul></li></ul>',
    '<ol start="4"><li>a</li></ol>',
    '<blockquote>a<blockquote>b</blockquote></blockquote>',
    '<details><summary>a</summary>b</details>',
    'a<hr/>b',
    '<code>a &lt; b</code>',
  ];
  same.forEach((html) => assert.equal(shown(html), html));
});

test('the headings of a message are below those of the page', () => {
  assert.equal(
    [1, 2, 3, 4, 5, 6].map((level) => shown(`<h${level}>a</h${level}>`)).join(''),
    '<h3>a</h3><h4>a</h4><h5>a</h5><h6>a</h6><h6>a</h6><h6>a</h6>'
  );
});

test('addresses in the text are links, those in code and in links are not', () => {
  assert.equal(
    shown('see https://example.org/a_b, or <b>http://b.example</b>'),
    'see <a href="https://example.org/a_b">https://example.org/a_b</a>, or ' +
      '<b><a href="http://b.example">http://b.example</a></b>'
  );
  assert.equal(shown('<code>https://example.org</code>'), '<code>https://example.org</code>');
  assert.equal(
    shown('<a href="https://example.org">https://b.example</a>'),
    '<a href="https://example.org" title="https://example.org/">https://b.example</a>'
  );
  assert.equal(
    shown(
      '<a href="https://example.org"><b>https://b.example</b> <u><i>http://c.example</i></u></a>'
    ),
    '<a href="https://example.org" title="https://example.org/">' +
      '<b>https://b.example</b> <u><i>http://c.example</i></u></a>'
  );
});

test('a link to a person, a room or a message is a mention', () => {
  const link = (to: string, text: string) => `<a href="https://matrix.to/#/${to}">${text}</a>`;
  const cases: [string, string, string][] = [
    // A person is called what they are called here, or by their ID.
    ['@ann:example.org', 'whoever', '@Ann B'],
    ['@bob:example.org', 'whoever', '@bob'],
    // A room and a message too, whatever name or address the link says.
    ['!harbor:example.org', '#Lighthouse', '#Harbor'],
    ['!harbor:example.org', '@Ann B', '#Harbor'],
    ['!harbor:example.org', 'https://example.org', '#Harbor'],
    ['!harbor:example.org', '', '#Harbor'],
    ['!far:example.org', '#harbor:example.org', '!far:example.org'],
    ['!harbor:example.org/$message', '#Lighthouse', 'Message in #Harbor'],
    ['#harbor:example.org', '', '#Harbor'],
    ['!far:example.org?via=example.org', '', '!far:example.org'],
    ['!harbor:example.org/$message', '', 'Message in #Harbor'],
  ];
  cases.forEach(([to, text, name]) => {
    const html = shown(link(to, text));
    assert.match(html, /^<a [^>]*role="link"/, to);
    assert.equal(words(link(to, text)), name, to);
  });
  assert.doesNotMatch(shown('<a href="https://matrix.to/#/nothing">a</a>'), /role="link"/);
  // Written out as an address, too.
  assert.equal(words('ask https://matrix.to/#/@ann:example.org'), 'ask @Ann B');
});

test('a link to a room with words of its own stays a link', () => {
  const html = renderToStaticMarkup(
    createElement(
      Fragment,
      null,
      reader.parseMessageHtml(
        '<a href="https://matrix.to/#/!harbor:example.org/$message">what <b>Ann</b> said</a>',
        options
      )
    )
  );
  assert.match(html, />what <b>Ann<\/b> said<\/a>$/);
  assert.match(html, /data-mention-id="!harbor:example.org"/);
  assert.doesNotMatch(html, /class="/);
});

test('a link that reads as another address carries its own', () => {
  assert.equal(
    shown('<a href="https://far.example/a">https://example.org</a>'),
    '<a href="https://far.example/a" title="https://far.example/a">https://example.org</a>'
  );
});

test('a person is mentioned also by a link that says more, or that begins with matrix:', () => {
  [
    'https://matrix.to/#/@ann:example.org?via=example.org',
    'https://matrix.to/#/%40ann%3Aexample.org?via=example.org',
    'matrix:u/ann:example.org',
  ].forEach((href) => assert.equal(words(`<a href="${href}">whoever</a>`), '@Ann B', href));
  assert.equal(words('<a href="matrix:roomid/harbor:example.org">a</a>'), 'a');
  assert.equal(words('<a href="matrix:r/harbor:example.org"></a>'), '#Harbor');
});

test('a mention of oneself stands out', () => {
  const html = (userId: string) =>
    renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        reader.parseMessageHtml(
          sanitizeCustomHtml(`<a href="https://matrix.to/#/${userId}">a</a>`),
          options
        )
      )
    );
  assert.match(html(ME), /data-mention-highlight="true"/);
  assert.doesNotMatch(html('@ann:example.org'), /data-mention-highlight/);
});

test('a spoiler is a button that says it is one, and why', () => {
  assert.equal(
    shown('<span data-mx-spoiler="why">a <b>b</b></span>'),
    '<span role="button" aria-expanded="false" aria-label="Spoiler: why"><span>a <b>b</b></span></span>'
  );
  assert.match(shown('<span data-mx-spoiler>a</span>'), /aria-label="Spoiler"/);
  // Also when it holds more than a line.
  assert.match(
    shown('<p><span data-mx-spoiler><p>a</p><ul><li>b</li></ul></span></p>'),
    /^<p><span role="button"[^>]*><span><span><p>a<\/p><ul><li>b<\/li><\/ul><\/span><\/span><\/span><\/p>$/
  );
});

test('a message with a spoiler in one line keeps its words apart and the spoiler hidden', () => {
  const line = (html: string) =>
    renderToStaticMarkup(
      createElement(Fragment, null, reader.scaleSystemEmojiWithSpoilers(html))
    ).replace(/ (?:class|data-mx-spoiler)="[^"]*"/g, '');
  assert.equal(
    line(
      '<p>one</p><ul><li>two</li><li>three</li></ul>four<br>five <span data-mx-spoiler>x</span>'
    ),
    'one two three four five <span role="img" aria-label="Spoiler"><span>x</span></span>'
  );
  assert.equal(
    line('<b>one</b> <span data-mx-spoiler="why">x</span>'),
    'one <span role="img" aria-label="Spoiler: why" title="why"><span>x</span></span>'
  );
});

test('code shows to the character, with its language and what copies it', () => {
  const html = shown('<pre><code class="language-js">a &lt; b\n\n  c</code></pre>');
  assert.match(html, /JavaScript/);
  assert.match(html, /Copy/);
  assert.match(words('<pre><code>a\n  b</code></pre>'), /a\n {2}b$/);
  assert.doesNotMatch(html, /Show all lines/);
  const long = `<pre><code>${'a\n'.repeat(15)}</code></pre>`;
  assert.match(words(long), /15 lines/);
  assert.match(shown(long), /aria-label="Show all lines" aria-expanded="false"/);
});

test('a code block is called by its file, its language or what it is', () => {
  const title = (attributes: string) =>
    words(`<pre><code ${attributes}>a</code></pre>`).replace(/Copya$/, '');
  assert.equal(title('class="language-js" data-label="src/a.js"'), 'src/a.js');
  assert.equal(title('class="language-js" data-label="Read this"'), 'JavaScript');
  assert.equal(title('data-label="Read this"'), 'Code');
  assert.equal(title('class="language-harborscript"'), 'harborscript');
  assert.equal(title('class="language-read:this"'), 'Code');
});

test('a picture from elsewhere is a link to it', () => {
  assert.equal(
    shown('<img src="https://example.org/a.png" alt="a boat">'),
    '<a href="https://example.org/a.png">a boat</a>'
  );
});

test('each emoji is a piece of its own that says its name', () => {
  assert.match(shown('a 🎉 b'), /^a <span><span title="[^"]+">🎉<\/span><\/span> b$/);
});

/** The same with all that it carries. */
const markup = (html: string, given = options): string =>
  renderToStaticMarkup(
    createElement(Fragment, null, reader.parseMessageHtml(sanitizeCustomHtml(html), given))
  );

test('a text with an address in it stays one text around its emoji', () => {
  const pieces = (text: string) =>
    reader.scaleSystemEmoji(text).map((part) => (typeof part === 'string' ? part : '*'));
  assert.deepEqual(pieces('see https://example.org/🎉 now'), ['see https://example.org/🎉 now']);
  assert.deepEqual(pieces('a 🎉 https://example.org b 👍'), [
    'a ',
    '*',
    ' https://example.org b ',
    '*',
    '',
  ]);
});

test('a link to a message says whether it is in a thread', () => {
  const link = (more: string) =>
    words(`<a href="https://matrix.to/#/!harbor:example.org/$message${more}"></a>`);
  assert.equal(link(''), 'Message in #Harbor');
  assert.equal(link('?thread=%24root'), 'Thread message in #Harbor');
  assert.match(
    markup('<a href="https://matrix.to/#/!harbor:example.org/$message?thread=%24root"></a>'),
    / data-mention-[a-z-]*="\$root"/
  );
});

test('a mention carries the ID of its room and the servers that its link names', () => {
  const html = markup(
    '<a href="https://matrix.to/#/%23harbor%3Aexample.org?via=one.example&via=two.example"></a>'
  );
  assert.match(html, /data-mention-id="!harbor:example.org"/);
  assert.match(html, /data-mention-via="one.example,two.example"/);
  // Nothing follows it where nobody handles it.
  assert.doesNotMatch(html, /data-internal-mention/);
  assert.match(html, /tabindex="-1"/);
});

test('of the addresses in a text with a sign for its direction only those of people are not apart', () => {
  const apart = (address: string) =>
    /data-apart/.test(markup(`<b>\u2067x</b> ${address} <i>y</i>`));
  assert.equal(apart('https://example.org/x'), false);
  const together = (address: string) => /data-apart/.test(markup(`\u2067x ${address} y`));
  assert.equal(together('https://example.org/x'), true);
  assert.equal(together('https://matrix.to/#/!harbor:example.org'), true);
  assert.equal(together('https://matrix.to/#/@ann:example.org'), false);
  // One that is written as a link is.
  assert.equal(together('<a href="https://matrix.to/#/@ann:example.org">x</a>'), true);
});

test('a mention of the room one is in stands out, and one of a message in it', () => {
  const look = (to: string) =>
    /class="([^"]*)"/.exec(markup(`<a href="https://matrix.to/#/${to}"></a>`))?.[1];
  assert.equal(look('!here:example.org/$message'), look('!here:example.org'));
  assert.notEqual(look('!here:example.org'), look('!harbor:example.org'));
  assert.equal(look('!harbor:example.org/$message'), look('!harbor:example.org'));
});

test('a code block is folded from its fifteenth line on, an empty last one included', () => {
  const folded = (code: string) => /Show all lines/.test(shown(`<pre><code>${code}</code></pre>`));
  assert.equal(folded(`${'a\n'.repeat(13)}a`), false);
  assert.equal(folded('a\n'.repeat(14)), true);
  assert.match(words(`<pre><code>${'a\n'.repeat(14)}</code></pre>`), /14 lines/);
  assert.equal(folded(`${'a\n'.repeat(14)}a`), true);
});

test('a list counts from the whole number it is given', () => {
  assert.equal(shown('<ol start="-3"><li>a</li></ol>'), '<ol start="-3"><li>a</li></ol>');
  assert.equal(shown('<ol start="many"><li>a</li></ol>'), '<ol><li>a</li></ol>');
});

test('the highlight of a search takes the words as they are', () => {
  const regex = reader.makeHighlightRegex(['a.b', '']);
  assert.ok(regex);
  assert.deepEqual('A.B axb'.match(regex), ['A.B']);
  assert.equal(reader.makeHighlightRegex(['']), undefined);
});
