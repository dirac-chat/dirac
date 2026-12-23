import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import parse, { HTMLReactParserOptions } from 'html-react-parser';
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
    createElement(Fragment, null, parse(sanitizeCustomHtml(html), options))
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
    '<a href="https://example.org">https://b.example</a>'
  );
  assert.equal(
    shown(
      '<a href="https://example.org"><b>https://b.example</b> <u><i>http://c.example</i></u></a>'
    ),
    '<a href="https://example.org"><b>https://b.example</b> <u><i>http://c.example</i></u></a>'
  );
});

test('a link to a person, a room or a message is a mention', () => {
  const link = (to: string, text: string) => `<a href="https://matrix.to/#/${to}">${text}</a>`;
  const cases: [string, string, string][] = [
    // A person is called what they are called here, or by their ID.
    ['@ann:example.org', 'whoever', '@Ann B'],
    ['@bob:example.org', 'whoever', '@bob'],
    // A room and a message by what the link says, if it says anything.
    ['!harbor:example.org', 'the harbor', 'the harbor'],
    ['!harbor:example.org', '', '#Harbor'],
    ['#harbor:example.org', '', '#Harbor'],
    ['!far:example.org?via=example.org', '', '!far:example.org'],
    ['!harbor:example.org/$message', '', 'Message: #Harbor'],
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

test('a mention of oneself stands out', () => {
  const html = (userId: string) =>
    renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        parse(sanitizeCustomHtml(`<a href="https://matrix.to/#/${userId}">a</a>`), options)
      )
    );
  assert.match(html(ME), /data-mention-highlight="true"/);
  assert.doesNotMatch(html('@ann:example.org'), /data-mention-highlight/);
});

test('a spoiler is a button that is pressed until it is opened', () => {
  assert.equal(
    shown('<span data-mx-spoiler="why">a <b>b</b></span>'),
    '<span role="button" aria-pressed="true">a <b>b</b></span>'
  );
});

test('a message with a spoiler in one line keeps its words apart and the spoiler hidden', () => {
  const line = (html: string) =>
    renderToStaticMarkup(
      createElement(Fragment, null, reader.scaleSystemEmojiWithSpoilers(html))
    ).replace(/ class="[^"]*"/g, '');
  assert.equal(
    line(
      '<p>one</p><ul><li>two</li><li>three</li></ul>four<br>five <span data-mx-spoiler>x</span>'
    ),
    'one two three four five <span>x</span>'
  );
  assert.equal(
    line('<b>one</b> <span data-mx-spoiler="why">x</span>'),
    'one <span title="why">x</span>'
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

test('a picture from elsewhere is a link to it', () => {
  assert.equal(
    shown('<img src="https://example.org/a.png" alt="a boat">'),
    '<a href="https://example.org/a.png">a boat</a>'
  );
});

test('each emoji is a piece of its own that says its name', () => {
  assert.match(shown('a 🎉 b'), /^a <span><span title="[^"]+">🎉<\/span><\/span> b$/);
});

test('the highlight of a search takes the words as they are', () => {
  const regex = reader.makeHighlightRegex(['a.b', '']);
  assert.ok(regex);
  assert.deepEqual('A.B axb'.match(regex), ['A.B']);
  assert.equal(reader.makeHighlightRegex(['']), undefined);
});
