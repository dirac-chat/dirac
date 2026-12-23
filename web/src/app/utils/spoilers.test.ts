import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeCustomHtml } from './sanitize';
import { hasSpoiler, separateSpoilers, wordsWithoutSpoilers } from './spoilers';

test('a spoiler is known however its mark is written', () => {
  ['<span data-mx-spoiler>a</span>', "<SPAN DATA-MX-SPOILER='b'>a</SPAN>"].forEach((html) =>
    assert.equal(hasSpoiler(html), true, html)
  );
  ['<b>a</b>', undefined, 7].forEach((html) => assert.equal(hasSpoiler(html), false));
});

test('the words of a message tell a spoiler by its name', () => {
  const cases: [string, string][] = [
    ['it was <span data-mx-spoiler>the cook</span>!', 'it was [Spoiler]!'],
    [
      '<span data-mx-spoiler="the &quot;end&quot; &amp; more">he leaves</span>',
      '[Spoiler: the "end" & more]',
    ],
    ['<SPAN DATA-MX-SPOILER>one</SPAN> two', '[Spoiler] two'],
    ['a<span data-mx-spoiler>b <span data-mx-spoiler>c</span> d</span>e', 'a[Spoiler]e'],
    ['<p>one</p><p><span data-mx-spoiler>two<pre>three</pre></span></p>four', 'one [Spoiler] four'],
    ['1 &lt; 2 &amp; <b>3</b> <span>4</span> <span data-mx-spoiler>five', '1 < 2 & 3 4 [Spoiler]'],
    ['<mx-reply>quoted</mx-reply><span data-mx-spoiler>a</span>', '[Spoiler]'],
  ];
  cases.forEach(([html, words]) => assert.equal(wordsWithoutSpoilers(html), words, html));
});

test('a spoiler with only words in it stays as it is', () => {
  const html = sanitizeCustomHtml(
    '<p>a <span data-mx-spoiler="why"><b>b</b> <code>c</code><br><img src="mxc://a/b"></span></p>'
  );
  assert.equal(separateSpoilers(html), html);
  assert.equal(separateSpoilers('<p>none</p>'), '<p>none</p>');
});

test('a spoiler carries blocks and links in itself', () => {
  const carried = (html: string) => separateSpoilers(sanitizeCustomHtml(html));
  assert.equal(
    carried('<p>a <span data-mx-spoiler="why">b<pre>"c"</pre></span> d</p>'),
    '<p>a <span data-mx-spoiler="why" data-inside="&lt;span&gt;b&lt;pre&gt;&quot;c&quot;&lt;/pre&gt;&lt;/span&gt;"></span> d</p>'.replace(
      '&lt;span&gt;',
      '&lt;span &gt;'
    )
  );
  // What ends a paragraph, a link, a list item or a cell would end the spoiler with it.
  [
    '<p><span data-mx-spoiler>a<p>KEPT</p></span></p>',
    '<p><span data-mx-spoiler>a<hr>KEPT</span></p>',
    '<a href="https://a.example"><span data-mx-spoiler>a<a href="https://b.example">KEPT</a></span></a>',
    '<ul><li><span data-mx-spoiler>a<li>KEPT</li></span></li></ul>',
    '<table><tr><td><span data-mx-spoiler>a<td>KEPT</td></span></td></tr></table>',
    '<pre><code>a <span data-mx-spoiler>KEPT</span></code></pre>',
    '<code>a <span data-mx-spoiler>KEPT</span></code>',
  ].forEach((html) => {
    const outside = carried(html).replace(/ data-inside="[^"]*"/g, '');
    assert.doesNotMatch(outside, /KEPT/, html);
    assert.match(carried(html), /KEPT/, html);
  });
});
