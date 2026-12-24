import assert from 'node:assert/strict';
import test from 'node:test';
import { getMatrixToRoom, getMatrixToRoomEvent, getMatrixToUser } from '../plugins/matrix-to';
import { sanitizeCustomHtml } from './sanitize';

test('formatting stays, also a lot of it', () => {
  const rainbow = '<font color="#ff0000">a</font>'.repeat(1500);
  assert.equal(sanitizeCustomHtml(rainbow), rainbow);
  const table = `<table>${'<tr><td><b>1</b></td></tr>'.repeat(900)}</table>`;
  assert.equal(sanitizeCustomHtml(table), table);
  const nested = `<b><i><u>${'<p>word</p>'.repeat(1000)}</u></i></b>`;
  assert.equal(sanitizeCustomHtml(nested), nested);
});

test('formatting left open over a very long message is taken off, the rest stays', () => {
  const html = `${'<b>'.repeat(50)}${'<p>word <sub>1</sub></p>'.repeat(1000)}`;
  assert.equal(sanitizeCustomHtml(html), '<p>word <sub>1</sub></p>'.repeat(1000));
});

test('a link keeps an address with a scheme that may be opened, and no other', () => {
  const href = (address: string) =>
    /href="([^"]*)"/.exec(sanitizeCustomHtml(`<a href="${address}">a</a>`))?.[1];
  [
    'https://example.org/a?b=c#d',
    'HTTPS://example.org/',
    'mailto:ann@example.org',
    'magnet:?xt=a',
    // The links Dirac makes for people, rooms and messages.
    getMatrixToUser('@ann:example.org'),
    getMatrixToRoom('#harbor:example.org'),
    getMatrixToRoom('!harbor:example.org', ['example.org']),
    getMatrixToRoomEvent('!harbor:example.org', '$message'),
  ].forEach((address) => assert.equal(href(address), address));
  // A space before one is the browser's to leave out.
  assert.equal(href(' https://example.org'), ' https://example.org');
  ['/public/a.html', '#/home/', 'a.html', '//example.org', 'file:///a', ''].forEach((address) =>
    assert.equal(href(address), undefined, address)
  );
});

test('every tag of the Matrix specification stays, any other leaves its words', () => {
  const pairs =
    'del h1 h2 h3 h4 h5 h6 blockquote p ul ol sup sub li b i u strong em s code div table thead ' +
    'tbody tr th td caption pre span details summary';
  pairs.split(' ').forEach((tag) => {
    const html = `<${tag}>a</${tag}>`;
    assert.equal(sanitizeCustomHtml(html), html);
  });
  assert.equal(sanitizeCustomHtml('a<br>b<hr>c'), 'a<br />b<hr />c');
  'section article form button input video audio iframe object svg math main center o:p x-y'
    .split(' ')
    .forEach((tag) => assert.equal(sanitizeCustomHtml(`1<${tag}>2</${tag}>3`), '123', tag));
  // These hold no words of the message.
  ['style', 'script', 'textarea', 'noscript', 'mx-reply'].forEach((tag) =>
    assert.equal(sanitizeCustomHtml(`1<${tag}>2</${tag}>3`), '13', tag)
  );
  assert.equal(sanitizeCustomHtml('1<!-- 2 -->3'), '13');
});

test('markup that is broken comes out whole', () => {
  const cases: [string, string][] = [
    ['<b>a', '<b>a</b>'],
    ['a</b>', 'a'],
    ['<b><i>a</b>b', '<b><i>a</i></b>b'],
    ['<P CLASS="x">a</P>', '<p>a</p>'],
    ['a < b & c > d', 'a &lt; b &amp; c &gt; d'],
    ['&lt;b&gt; &amp;amp; &nbsp;', '&lt;b&gt; &amp;amp; \u00a0'],
    ['', ''],
  ];
  cases.forEach(([html, clean]) => assert.equal(sanitizeCustomHtml(html), clean, html));
});

test('of a tag’s attributes only those with a meaning for a message stay', () => {
  const same = [
    '<ol start="3" type="a"><li>a</li></ol>',
    '<code class="language-js" data-label="a.js">a</code>',
    '<span data-mx-spoiler="why">a</span>',
    '<span data-mx-spoiler>a</span>',
    '<div data-mx-maths="x^2">x</div>',
    '<h2 data-md="##">a</h2>',
  ];
  same.forEach((html) =>
    assert.equal(sanitizeCustomHtml(html).replace('data-mx-spoiler=""', 'data-mx-spoiler'), html)
  );
  assert.equal(
    sanitizeCustomHtml('<p id="a" class="b" style="top:0" onclick="c()" dir="rtl">d</p>'),
    '<p>d</p>'
  );
  assert.equal(
    sanitizeCustomHtml('<code class="big language-js">a</code>'),
    '<code class="language-js">a</code>'
  );
  assert.equal(
    sanitizeCustomHtml('<code class="language-js x language-ts">a</code>'),
    '<code class="language-js language-ts">a</code>'
  );
  assert.equal(
    sanitizeCustomHtml('<p data-md="*">a</p><b data-md="**">b</b><i data-md="*">c</i>'),
    '<p>a</p><b>b</b><i data-md="*">c</i>'
  );
});

test('formatting is taken off by how many tags stand in it, of whatever kind', () => {
  const words = (count: number) => `<b><i><u>${'<sub>a</sub>'.repeat(count)}</u></i></b>`;
  assert.equal(sanitizeCustomHtml(words(4900)), words(4900));
  assert.equal(sanitizeCustomHtml(words(5100)), '<sub>a</sub>'.repeat(5100));
});

test('colors are taken as three or six digits only', () => {
  const color = (value: string) =>
    /style="([^"]*)"/.exec(
      sanitizeCustomHtml(`<span data-mx-color="${value}" data-mx-bg-color="${value}">a</span>`)
    )?.[1];
  assert.equal(color('#ff0000'), 'background-color:#ff0000;color:#ff0000');
  assert.equal(color('#F00'), 'background-color:#F00;color:#F00');
  ['red', 'rgb(1,2,3)', '#ff00', '#ff0000ff', 'var(--a)', ''].forEach((value) =>
    assert.ok(!color(value), value)
  );
});

test('a matrix: link is the link of the web that leads there', () => {
  assert.match(
    sanitizeCustomHtml('<a href="matrix:u/ann:example.org">a</a>'),
    /^<a href="https:\/\/matrix\.to\/#\/%40ann:example\.org" /
  );
  assert.equal(sanitizeCustomHtml('<a href="matrix:x/ann">a</a>'), '<a>a</a>');
});

test('a picture from elsewhere is a link that says what it is, or its address', () => {
  const link = /^<a href="https:\/\/example\.org\/a\.png" [^>]*>([^<]*)<\/a>$/;
  const picture = (more: string) =>
    link.exec(sanitizeCustomHtml(`<img src="https://example.org/a.png" ${more}>`))?.[1];
  assert.equal(picture('alt="b" title="c"'), 'b');
  assert.equal(picture('title="c"'), 'https://example.org/a.png');
  assert.match(sanitizeCustomHtml('<img src="data:b">'), /^<a[^>]*>data:b<.a>$/);
});

test('cleaning what is clean changes nothing', () => {
  const html =
    '<h1>a</h1><p>b <a href="https://example.org">c</a> <font data-mx-color="#ff0000">d</font></p>' +
    '<pre><code class="language-js">if (a &lt; b) {\n  c();\n}</code></pre><img src="mxc://a/b">';
  // The attributes of a link may change places.
  const once = sanitizeCustomHtml(html);
  const link = / ?(?:href|rel|target)="[^"]*"/g;
  const again = sanitizeCustomHtml(once);
  assert.equal(again.replace(link, ''), once.replace(link, ''));
  assert.deepEqual(again.match(link)?.sort(), once.match(link)?.sort());
});

test('a picture without an address leaves its text', () => {
  assert.equal(sanitizeCustomHtml('a <img alt="b"> c'), 'a <span>b</span> c');
  assert.equal(sanitizeCustomHtml('a <img src=""> c'), 'a <span></span> c');
  assert.match(sanitizeCustomHtml('<img src="mxc://a/b" alt="c">'), /^<img src="mxc:\/\/a\/b"/);
});

test('HTML nested too deep to be read whole is not shown in part', () => {
  const nested = (depth: number) =>
    `before ${'<div>'.repeat(depth)}inside${'</div>'.repeat(depth)} after`;
  assert.match(sanitizeCustomHtml(nested(900)), /^before .*inside.* after$/);
  assert.equal(sanitizeCustomHtml(nested(5000)), '');
});
