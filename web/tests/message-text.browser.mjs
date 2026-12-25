// How the text of a message shows, in the whole client on a played backend:
// what other apps and bridges write, on a phone and on a computer, in light and
// in dark, to the eye, to a screen reader and when it is copied. What a message
// must never do is checked in message-html. See the README.
/* eslint-disable no-await-in-loop, no-loop-func, no-restricted-syntax */

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge');
const errors = [];
let page;
let rows;

const app = (what, ...args) =>
  page.evaluate(([name, given]) => window.wholeApp[name](...given), [what, args]);

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
/** Opens the client with this width, in this theme. */
const open = async (width = 1300, colorScheme = 'light') => {
  await page?.context().close();
  page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
  page.setDefaultTimeout(20_000);
  await page.route('https://matrix.example.org/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PIXEL })
  );
  page.on('pageerror', (error) => errors.push(error.message));
  // React says so when a message is built of parts that may not stand in each other.
  page.on('console', (message) => {
    if (message.type() === 'error' && /validateDOMNesting|unique "key"/.test(message.text()))
      errors.push(message.text().slice(0, 200));
  });
  rows = page.getByTestId('timeline').locator('[data-message-id]');
  await page.goto(`${base}/tests/whole-app.html`);
  await page.getByRole('textbox').last().waitFor();
};

const said = (content, more = {}) => ({ content: { msgtype: 'm.text', ...content }, ...more });
const text = (body, more) => said({ body }, more);
const html = (formatted, body = 'the plain text', more = {}) =>
  said({ body, format: 'org.matrix.custom.html', formatted_body: formatted }, more);

let shows = 0;
const last = () => page.getByText(`the last of ${shows}`, { exact: true });
/** Shows the messages, between two plain ones, and gives the rows of those in between. */
const show = async (...messages) => {
  shows += 1;
  await app('show', text('the first'), ...messages, text(`the last of ${shows}`));
  await last().waitFor();
  assert.equal(await rows.count(), messages.length + 2);
  return messages.map((_, index) => rows.nth(index + 1));
};
/** What a row says below its sender and time, line by line, as it is seen. */
const words = async (row) => {
  const [first, shown] = await Promise.all([rows.first().innerText(), row.innerText()]);
  const above = first.trim().split('\n').length - 1;
  return shown
    .trim()
    .split(/\n+/)
    .slice(above)
    .map((line) => line.trim());
};
const sizeOf = (row, exact) =>
  row
    .getByText(exact, { exact: true })
    .first()
    .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));

const failed = [];
let checks = 0;
const check = async (name, body) => {
  checks += 1;
  try {
    await body();
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 14).join('\n  ')}`);
  }
};

await open();

await check('plain text keeps its lines, its spaces and its signs', async () => {
  const body = 'one\n\n   two  spaces\t*not bold* <b> &amp;\nhttps://example.org/a_b.';
  const [row] = await show(text(body));
  assert.ok((await row.evaluate((e) => e.textContent)).includes(body));
  assert.deepEqual(await words(row), [
    'one',
    'two  spaces\t*not bold* <b> &amp;',
    'https://example.org/a_b.',
  ]);
  const link = row.getByRole('link');
  assert.equal(await link.innerText(), 'https://example.org/a_b');
  assert.equal(await link.getAttribute('target'), '_blank');
});

await check('formatted text shows in place of the plain one, joined as HTML joins it', async () => {
  const [row, joined, tags] = await show(
    html('<p>one</p>\n<p>two <b>three</b></p>'),
    html('four\n  five'),
    // What a message may not hold leaves its words.
    html(
      '<section>six</section> <marquee>seven</marquee> <center>eight</center> <o:p>nine</o:p>' +
        ' <label>ten</label> <article>eleven</article>'
    )
  );
  assert.deepEqual(await words(row), ['one', 'two three']);
  assert.deepEqual(await words(joined), ['four five']);
  assert.deepEqual((await words(tags)).join(' ').split(/\s+/), [
    'six',
    'seven',
    'eight',
    'nine',
    'ten',
    'eleven',
  ]);
  assert.equal(await tags.locator('section, marquee, center, label, article').count(), 0);
});

await check('a message without a text to show says so', async () => {
  const messages = await show(
    said({}),
    said({ body: 5 }),
    said({ body: null, formatted_body: '<b>bold</b>' })
  );
  const shown = await Promise.all(messages.map(words));
  shown.forEach((lines) => assert.equal(lines.join(' '), 'Dirac can’t read this message.'));
});

await check('formatted text of the wrong kind gives way to the plain one', async () => {
  const [empty, number, nothing] = await show(
    html('', 'plain one'),
    html(7, 'plain two'),
    html('<!-- a note --><script>hidden()</script>', 'plain three\n\n  and more')
  );
  assert.deepEqual(await words(empty), ['plain one']);
  assert.deepEqual(await words(number), ['plain two']);
  // The lines of plain text are lines here, too.
  assert.deepEqual(await words(nothing), ['plain three', 'and more']);
});

await check('one to ten emoji alone are large, with words they are not', async () => {
  const [few, mixed, many] = await show(text('🎉 👍'), text('🎉 done'), text('🎉'.repeat(11)));
  const size = await sizeOf(rows.first(), 'the first');
  const height = async (row) =>
    row
      .getByText('🎉', { exact: true })
      .first()
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
  const plain = await height(mixed);
  assert.ok(plain >= size, `${plain} beside words of ${size}`);
  assert.ok((await height(few)) >= plain * 1.4, 'alone');
  assert.equal(await height(many), plain);

  const ship =
    '<img data-mx-emoticon src="mxc://example.org/ship" alt=":ship:" title=":ship:" height="32">';
  const [custom, both, note, code] = await show(
    html(ship, ':ship:'),
    html(`${ship} at sea ${ship}`, ':ship: at sea :ship:'),
    text(': note to self :'),
    text(':wave:')
  );
  const tall = (row) =>
    row
      .getByAltText(':ship:')
      .first()
      .evaluate((e) => e.getBoundingClientRect().height);
  assert.ok((await tall(custom)) >= (await tall(both)) * 1.4, 'a custom one alone');
  // Words between colons are words.
  assert.equal(await sizeOf(note, ': note to self :'), size);
  assert.equal(await sizeOf(code, ':wave:'), size);
});

await check('an emoji says its name, a custom one shows its picture', async () => {
  const [plain, custom] = await show(
    text('🎉'),
    html(
      '<img data-mx-emoticon src="mxc://example.org/ship" alt=":ship:" title=":ship:" height="32">',
      ':ship:'
    )
  );
  await plain.getByTitle(/tada|party/i).waitFor();
  const picture = custom.locator('img').last();
  assert.match(await picture.getAttribute('alt'), /ship/);
  await picture.evaluate((e) => e.decode());
});

await check('an emote is told in one line, a notice shows as text', async () => {
  const [emote, plain, notice] = await show(
    said({ msgtype: 'm.emote', body: 'waves\ntwice' }),
    said({
      msgtype: 'm.emote',
      body: 'x',
      format: 'org.matrix.custom.html',
      formatted_body: 'waves <i>gently</i>',
    }),
    said({ msgtype: 'm.notice', body: 'the tide is *low*' })
  );
  assert.deepEqual(await words(emote), ['Alice waves', 'twice']);
  assert.deepEqual(await words(plain), ['Alice waves gently']);
  assert.deepEqual(await words(notice), ['the tide is *low*']);
});

await check('an edited message says so after its words', async () => {
  const [plain, formatted, block] = await show(
    text('changed', { edited: true }),
    html('<b>changed</b>', '', { edited: true }),
    html('<blockquote>changed</blockquote>', '', { edited: true })
  );
  assert.match((await words(plain)).join(' '), /^changed ?\(edited\)$/);
  assert.match((await words(formatted)).join(' '), /^changed ?\(edited\)$/);
  assert.match((await words(block)).join(' '), /^changed ?\(edited\)$/);
});

await check('links, mentions and rooms', async () => {
  const [plain, formatted] = await show(
    text(
      'https://matrix.to/#/@alice:example.org https://matrix.to/#/%23lighthouse:example.org ' +
        'https://matrix.to/#/!here:example.org/$event ann@example.org www.example.org'
    ),
    html(
      '<a href="https://matrix.to/#/!elsewhere:example.org?via=example.org">x</a> ' +
        '<a href="https://matrix.to/#/!far:example.com">https://matrix.to/#/!far:example.com</a> ' +
        '<a href="https://example.org"><b>bold</b> link</a> https://example.org/bare <a>none</a>'
    )
  );
  const links = (row) =>
    row.locator('a').evaluateAll((all) => all.map((a) => [a.innerText, a.getAttribute('href')]));
  const [alice, lighthouse, message, mail, www] = await links(plain);
  assert.deepEqual(alice, ['@Alice', 'https://matrix.to/#/@alice:example.org']);
  assert.equal(lighthouse[0], '#Lighthouse');
  assert.equal(message[0], 'Message in #Harbor');
  assert.deepEqual(mail, ['ann@example.org', 'mailto:ann@example.org']);
  assert.equal(www, undefined);
  assert.deepEqual(
    (await links(formatted)).map(([shown]) => shown),
    ['x', '!far:example.com', 'bold link', 'https://example.org/bare', 'none']
  );
});

await check('lists count as they were written, and code is one block', async () => {
  const [lists, code] = await show(
    html('<ol start="7"><li>seven</li></ol><ul><li>dot<ul><li>inner</li></ul></li></ul>'),
    html('<p>run</p><pre><code>npm test\n</code></pre><p>now</p>')
  );
  assert.equal(await lists.locator('ol').getAttribute('start'), '7');
  assert.equal(
    await lists.locator('ol').evaluate((e) => getComputedStyle(e).listStyleType),
    'decimal'
  );
  assert.equal(await lists.locator('ul ul li').innerText(), 'inner');
  assert.equal((await code.locator('pre code').innerText()).trim(), 'npm test');
  assert.deepEqual((await words(code)).at(0), 'run');
  assert.deepEqual((await words(code)).at(-1), 'now');
});

await check('text in a script that runs from the right does, line by line', async () => {
  // Hebrew for "hello" and "one"; the full stop stands at the end of its line, on the left.
  const HELLO = '\u05E9\u05DC\u05D5\u05DD';
  const ONE = '\u05D0\u05D7\u05D3';
  const [plain, blocks, code] = await show(
    text(`${HELLO}, world.\nhello, ${HELLO}.`),
    html(
      `<p>${HELLO}.</p><p>hello.</p><ul><li>${ONE}.</li></ul>` +
        `<blockquote>${HELLO}.</blockquote><h2>${HELLO}.</h2>`
    ),
    html(`<pre><code>${HELLO}.\nhello.</code></pre>`)
  );
  /** Where each line's first letter and its full stop are, from the left. */
  const lines = (row) =>
    row.evaluate((e) => {
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      const found = [];
      const at = (node, index) => {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return Math.round(range.getBoundingClientRect().left);
      };
      while (walker.nextNode()) {
        const node = walker.currentNode;
        Array.from(node.textContent.matchAll(/[^\n]+\.(?=\n|$)/g)).forEach(({ index, 0: line }) =>
          found.push([at(node, index), at(node, index + line.length - 1)])
        );
      }
      return found;
    });
  const [first, second] = await lines(plain);
  assert.ok(first[0] > first[1], `its first line runs from the right: ${first}`);
  assert.ok(second[0] < second[1], `its second from the left: ${second}`);
  assert.ok(first[0] > second[0] + 50, 'and each stands on its side');
  const [right, left, ...others] = await lines(blocks);
  assert.ok(right[0] > right[1] && left[0] < left[1], `paragraphs: ${right}, ${left}`);
  assert.equal(others.length, 3);
  others.forEach((one) => assert.ok(one[0] > one[1], `list, quote, heading: ${one}`));
  // Its dot and its line stand before the words, on the right.
  const side = (tag, property) =>
    blocks.locator(tag).evaluate((e, name) => parseFloat(getComputedStyle(e)[name]), property);
  assert.ok((await side('ul', 'paddingRight')) > (await side('ul', 'paddingLeft')));
  assert.ok((await side('blockquote', 'borderRightWidth')) > 0);
  assert.equal(await side('blockquote', 'borderLeftWidth'), 0);
  const starts = (await lines(code)).map(([start, stop]) => Math.min(start, stop));
  assert.ok(Math.abs(starts[0] - starts[1]) < 40, `code stands on the left: ${starts}`);
});

await check('code within a line looks the same whatever its language', async () => {
  const [row] = await show(html('<code>plain</code> <code class="language-js">named</code>'));
  const look = (exact) =>
    row.getByText(exact, { exact: true }).evaluate((e) => {
      const { fontFamily, fontSize, backgroundColor, padding, borderTopWidth } =
        getComputedStyle(e);
      return { fontFamily, fontSize, backgroundColor, padding, borderTopWidth };
    });
  assert.match((await look('plain')).fontFamily, /mono/);
  assert.deepEqual(await look('named'), await look('plain'));
});

await check('long code opens and closes', async () => {
  const lines = Array.from({ length: 40 }, (_, line) => `line ${line}`).join('\n');
  const [row] = await show(html(`<pre><code>${lines}</code></pre>`));
  const height = () => row.locator('pre').evaluate((e) => e.getBoundingClientRect().height);
  const closed = await height();
  await row.getByText('40 lines').waitFor();
  const button = row.getByRole('button', { name: /^Show (all|fewer) lines$/ });
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  await button.click();
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  assert.ok((await height()) > closed * 1.5);
  await button.click();
  assert.equal(await height(), closed);
});

await check('a selected message is copied as it reads', async () => {
  const [row] = await show(
    html(
      '<h2>Tides</h2><p>high at <b>noon</b><br>low at six</p><ul><li>one</li><li>two</li></ul>' +
        '<blockquote>said before</blockquote><code>a &lt; b</code>'
    )
  );
  const copied = await row.evaluate((e) => {
    const heading = [...e.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(
      (one) => one.textContent === 'Tides'
    );
    const selection = window.getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStartBefore(heading);
    range.setEndAfter([...e.querySelectorAll('code')].at(-1));
    selection.addRange(range);
    let plain;
    const read = (event) => {
      plain = event.clipboardData?.getData('text/plain') || selection.toString();
    };
    document.addEventListener('copy', read, { once: true });
    document.execCommand('copy');
    selection.removeAllRanges();
    return plain;
  });
  // Firefox sets lists and quotes in.
  const lines = copied.split(/\n+/).map((line) => line.trim());
  assert.deepEqual(lines, [
    'Tides',
    'high at noon',
    'low at six',
    'one',
    'two',
    'said before',
    'a < b',
  ]);
});

await check('a screen reader hears who, when and the words in their order', async () => {
  const [row] = await show(
    html(
      '<h1>Plan</h1><p>first</p><ul><li>one</li></ul>' +
        '<table><tr><th>Port</th></tr><tr><td>Harbor</td></tr></table>' +
        '<p><a href="https://example.org">more</a></p>'
    )
  );
  const heard = await row.ariaSnapshot();
  const order = [
    'Alice',
    'heading "Plan"',
    'first',
    'listitem: one',
    'columnheader "Port"',
    'cell "Harbor"',
    'link "more"',
  ];
  const places = order.map((part) => heard.indexOf(part));
  assert.ok(!places.includes(-1), `${order[places.indexOf(-1)]} in\n${heard}`);
  assert.deepEqual(
    places,
    [...places].sort((a, b) => a - b)
  );
});

await check('formatted text in another format than HTML is left out', async () => {
  const written = (format) =>
    said({ body: 'one *two*', formatted_body: 'one <b>three</b>', ...(format && { format }) });
  const [other, unnamed] = await show(written('org.example.markup'), written(undefined));
  assert.deepEqual(await words(other), ['one *two*']);
  assert.deepEqual(await words(unnamed), ['one three']);
});

await check('a rule is as wide as a message can be, whatever stands around it', async () => {
  const [short, long, quoted] = await show(
    html('a<hr>b'),
    html(`${'many words '.repeat(60)}<hr>b`),
    html('<blockquote>a<hr>b</blockquote>')
  );
  const widthOf = async (row) => (await row.locator('hr').boundingBox()).width;
  assert.equal(await widthOf(short), await widthOf(long));
  assert.ok((await widthOf(short)) > 300);
  assert.ok((await widthOf(quoted)) > (await widthOf(short)) - 40);
});

await check('the line above a reply runs the way its own words do', async () => {
  const HELLO = '\u05E9\u05DC\u05D5\u05DD';
  const answering = (content) => text('indeed', { answers: { content } });
  const [plain, spoiled, left] = await show(
    answering({ msgtype: 'm.text', body: `${HELLO}, world.` }),
    answering({
      msgtype: 'm.text',
      body: `${HELLO}.`,
      format: 'org.matrix.custom.html',
      formatted_body: `${HELLO}, world <span data-mx-spoiler>x</span>.`,
    }),
    answering({ msgtype: 'm.text', body: 'hello.' })
  );
  /** Whether the first letter of the line stands left of its full stop. */
  const runsRight = (row, line) =>
    row.getByText(line).evaluate((e) => {
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      const at = (node, index) => {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return range.getBoundingClientRect().left;
      };
      const end = nodes.at(-1);
      return at(nodes[0], 0) < at(end, end.textContent.length - 1);
    });
  assert.equal(await runsRight(plain, /world/), false);
  assert.equal(await runsRight(spoiled, /world/), false);
  assert.equal(await runsRight(left, 'hello.'), true);
});

const HUGE = `<table>${`<tr>${'<td>cell</td>'.repeat(20)}</tr>`.repeat(250)}</table>`;
await check('a huge table, and thousands of formatted words, show at once', async () => {
  const started = Date.now();
  const [table, formatted] = await show(
    html(HUGE),
    html('<b>bold</b> <i>italic</i> <code>code</code> 🎉 https://example.org<br>'.repeat(600))
  );
  assert.equal(await table.getByText('cell', { exact: true }).count(), 5000);
  assert.equal(await formatted.locator('code').count(), 600);
  assert.ok(Date.now() - started < 6000, `${Date.now() - started} ms`);
});

/** How far a row's words, or anything in it that cannot be scrolled to, reach out of it, in pixels. */
const reachOut = (row) =>
  row.evaluate((e) => {
    const { left, right } = e.getBoundingClientRect();
    const scrolls = (one) => {
      for (let up = one.parentElement; up && up !== e; up = up.parentElement)
        if (/auto|scroll/.test(getComputedStyle(up).overflowX)) return true;
      return false;
    };
    return Math.max(
      ...[...e.querySelectorAll('*')]
        .filter((one) => one.getClientRects().length > 0 && !scrolls(one))
        .map((one) => {
          const box = one.getBoundingClientRect();
          return Math.max(left - box.left, box.right - right);
        })
    );
  });

const LONG = 'W'.repeat(300);
const NARROW = {
  'a long word': text(LONG),
  'a long address': text(`https://example.org/${'path/'.repeat(80)}`),
  'long inline code': html(`<code>${LONG}</code>`),
  'long lines of code': html(`<pre><code>${LONG}\n${LONG}</code></pre>`),
  'a long word as a heading': html(`<h1>${LONG}</h1>`),
  'a long word in a list in a quote': html(`<blockquote><ul><li>${LONG}</li></ul></blockquote>`),
  'a long name of a room': html(
    `<a href="https://matrix.to/#/!far:example.org">${'long '.repeat(80)}</a>`
  ),
};

const COLUMNS = Array.from({ length: 14 }, (_, column) => `Harbor${column}`);
const WIDE =
  `<table><tr>${COLUMNS.map((name) => `<th>${name}</th>`).join('')}</tr>` +
  `<tr>${COLUMNS.map(() => '<td>high tide</td>').join('')}</tr></table>`;
NARROW['a wide table'] = html(WIDE);
NARROW['a quote deep within others'] = html(`${'<blockquote>'.repeat(40)}deep down`);
NARROW['a list deep within others'] = html(`${'<ul><li>a'.repeat(40)} deep down`);
NARROW['a long word in a table'] = html(`<table><tr><td>${LONG}</td><td>b</td></tr></table>`);

await check('a wide table scrolls in its message, its words whole', async () => {
  await open(414);
  const [row] = await show(html(WIDE));
  const heights = await row
    .getByRole('columnheader')
    .evaluateAll((all) => all.map((cell) => cell.getClientRects()[0].height));
  assert.equal(heights.length, COLUMNS.length);
  const line = await rows
    .first()
    .getByText('the first')
    .evaluate((e) => parseFloat(getComputedStyle(e).lineHeight));
  assert.ok(Math.max(...heights) < line * 2, `one line each: ${heights} of ${line}`);
  const end = row.getByRole('columnheader', { name: COLUMNS.at(-1), exact: true });
  const right = async () => {
    const { x, width } = await end.boundingBox();
    return x + width;
  };
  assert.ok((await right()) > 414, 'reaches out of sight');
  await end.scrollIntoViewIfNeeded();
  assert.ok((await right()) <= 414, 'and can be scrolled to');
  // Only a word far longer than any other is broken.
  const [broken] = await show(html(`<table><tr><td>${LONG}</td><td>b</td></tr></table>`));
  const { width } = await broken.getByRole('cell').first().boundingBox();
  assert.ok(width > 200 && width < 414, `${width}`);
});

for (const width of [320, 414, 768]) {
  await open(width);
  await check(`nothing reaches out of its message at ${width} pixels`, async () => {
    const kinds = Object.entries(NARROW);
    const out = [];
    // A few at a time: the timeline draws only those near the screen.
    for (let from = 0; from < kinds.length; from += 6) {
      const some = kinds.slice(from, from + 6);
      const messages = await show(...some.map(([, message]) => message));
      // What a row has beside its words may stand further out.
      const usual = await reachOut(rows.first());
      const reached = await Promise.all(messages.map(reachOut));
      some.forEach(([kind], index) => {
        if (reached[index] > usual + 1) out.push(`${kind}: ${reached[index]}`);
      });
    }
    assert.deepEqual(out, []);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false
    );
    // Each level goes further in, and leaves room for words.
    const [quotes] = await show(html(`${'<blockquote>'.repeat(5)}deep`));
    const lefts = await quotes
      .locator('blockquote')
      .evaluateAll((all) => all.map((e) => e.getBoundingClientRect().left));
    assert.ok(
      lefts.every((left, index) => index === 0 || left > lefts[index - 1]),
      `${lefts}`
    );
  });
}

/** How well each piece of text in a row stands out from what is behind it, from 1 to 21. */
const contrasts = (row) =>
  row.evaluate((e) => {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const parse = (color) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (color, back) =>
      back.map((part, index) => color[index] * color[3] + part * (1 - color[3]));
    const light = (color) => {
      const [r, g, b] = color.map((part) => {
        const share = part / 255;
        return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const behind = (one) => {
      const layers = [];
      for (let up = one; up; up = up.parentElement) {
        const color = parse(getComputedStyle(up).backgroundColor);
        layers.push(color);
        if (color[3] === 1) break;
      }
      return layers.reverse().reduce((back, layer) => over(layer, back), [255, 255, 255]);
    };
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    const found = [];
    while (walker.nextNode()) {
      const { parentElement: one, textContent: data } = walker.currentNode;
      if (data.trim() && one.getClientRects().length > 0) {
        const back = behind(one);
        const front = over(parse(getComputedStyle(one).color), back);
        const [high, low] = [light(front), light(back)].sort((a, b) => b - a);
        found.push([data.trim().slice(0, 20), (high + 0.05) / (low + 0.05)]);
      }
    }
    return found;
  });

for (const theme of ['light', 'dark']) {
  await open(1300, theme);
  await check(`every kind of text can be read in the ${theme} theme`, async () => {
    const messages = await show(
      text('plain https://example.org'),
      html(
        '<h1>One</h1><h6>Six</h6><blockquote>quoted</blockquote><ul><li>dot</li></ul>' +
          '<code>code</code> <a href="https://example.org">link</a> ' +
          '<a href="https://matrix.to/#/@alice:example.org">x</a> ' +
          '<a href="https://matrix.to/#/@me:example.org">x</a> ' +
          '<a href="https://matrix.to/#/!elsewhere:example.org">x</a> <del>gone</del>'
      ),
      html('<pre><code>plain code</code></pre>'),
      html('<table><tr><th>Port</th></tr><tr><td>Harbor</td></tr></table>'),
      said({ msgtype: 'm.emote', body: 'waves' }),
      said({ msgtype: 'm.notice', body: 'a notice' })
    );
    // Names have colors of their own.
    const found = (await Promise.all(messages.map(contrasts)))
      .flat()
      .filter(([piece]) => piece !== 'Alice');
    assert.ok(found.length > 20, `${found.length} pieces`);
    assert.deepEqual(
      found.filter(([, contrast]) => contrast < 4.5).map(([piece, by]) => `${piece}: ${by}`),
      []
    );
    const dark = await rows
      .first()
      .getByText('the first')
      .evaluate((e) => getComputedStyle(e).color);
    const [red] = dark.match(/\d+/g).map(Number);
    assert.equal(red > 128, theme === 'dark', dark);
  });
}

const SPOILED = {
  words: 'KEPT',
  'its mark in capitals': ['<SPAN DATA-MX-SPOILER>KEPT</SPAN>'],
  code: '<code>KEPT</code>',
  'a code block': '<pre><code class="language-js">const kept = "KEPT";</code></pre>',
  colors: '<font color="#ff0000">KEPT</font> <span data-mx-bg-color="#00ff00">KEPT</span>',
  'colors of its own': ['<span data-mx-spoiler data-mx-color="#ff0000">KEPT</span>'],
  emoji: 'KEPT 🎉 <img data-mx-emoticon src="mxc://example.org/ship" alt=":kept:" height="32">',
  'a picture': '<img src="mxc://example.org/kept" alt="KEPT" width="60" height="40">',
  links: '<a href="https://example.org/KEPT">KEPT</a> https://example.org/KEPT',
  mentions: '<a href="https://matrix.to/#/@bob:example.org">x</a>',
  'a table': '<table><tr><th>KEPT</th></tr><tr><td>KEPT</td></tr></table>',
  'paragraphs in one': ['<p><span data-mx-spoiler><p>KEPT</p><p>KEPT</p></span></p>'],
  'a list and a quote': '<ul><li>KEPT</li></ul><blockquote>KEPT</blockquote><h2>KEPT</h2>',
  'one within code': ['<code>a <span data-mx-spoiler>KEPT</span></code>'],
  'one within a code block': ['<pre><code>a <span data-mx-spoiler>KEPT</span></code></pre>'],
  'one within a link': ['<a href="https://example.org"><span data-mx-spoiler>KEPT</span></a>'],
  'one within another': '<p>a</p><span data-mx-spoiler>KEPT</span>',
};
/** Whether an element is one flat color, a little within its edges. */
const isFlat = async (part) => {
  // Nothing else stands over it: what a row shows for the pointer, or the way to the newest message.
  await part.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await page.mouse.move(0, 0);
  const boxes = await part.evaluate((e) =>
    [...e.getClientRects()]
      .filter(({ width, height }) => width > 12 && height > 12)
      .map(({ x, y, width, height }) => ({
        x: x + 5,
        y: y + 4,
        width: width - 10,
        height: height - 8,
      }))
  );
  assert.ok(boxes.length > 0, 'it has a place');
  for (const clip of boxes) {
    const png = (await page.screenshot({ clip })).toString('base64');
    const difference = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data: all } = context.getImageData(0, 0, image.width, image.height);
      let most = 0;
      for (let at = 0; at < all.length; at += 1)
        if (at % 4 < 3) most = Math.max(most, Math.abs(all[at] - all[at % 4]));
      return most;
    }, png);
    // Rounding makes one step of a translucent color.
    if (difference > 2) return false;
  }
  return true;
};
/** What copying these rows puts on the clipboard. */
const copyOf = (from, to) =>
  from.evaluate((start, end) => {
    const selection = window.getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStartBefore(start);
    range.setEndAfter(end);
    selection.addRange(range);
    let plain;
    document.addEventListener(
      'copy',
      (event) => {
        plain = event.clipboardData?.getData('text/plain') || selection.toString();
      },
      { once: true }
    );
    document.execCommand('copy');
    selection.removeAllRanges();
    return plain;
  }, to);

for (const theme of ['light', 'dark']) {
  await open(1300, theme);
  await check(
    `a closed spoiler is a plain box in the ${theme} theme, whatever is in it`,
    async () => {
      const kinds = Object.entries(SPOILED);
      const out = [];
      for (let from = 0; from < kinds.length; from += 4) {
        const some = kinds.slice(from, from + 4);
        const messages = await show(
          ...some.map(([, inside]) =>
            html(
              Array.isArray(inside)
                ? `before ${inside[0]} after`
                : `before <span data-mx-spoiler="the film">${inside}</span> after`
            )
          )
        );
        for (const [index, row] of messages.entries()) {
          const [kind] = some[index];
          const box = row.locator('[data-mx-spoiler][role="button"]').first();
          if (!(await isFlat(box))) out.push(`${kind}: seen`);
          if (/KEPT|Bob/.test(await row.innerText())) out.push(`${kind}: read`);
          if (/KEPT|Bob/i.test(await row.ariaSnapshot())) out.push(`${kind}: heard`);
          await box.click();
          const inner = row.locator('[data-mx-spoiler][role="button"]');
          // One within another has a place of its own.
          if (await inner.count()) await inner.first().click();
          const opened = `${await row.innerText()} ${await row.ariaSnapshot()}`;
          if (!/KEPT|Bob/.test(opened)) out.push(`${kind}: stays closed`);
        }
      }
      assert.deepEqual(out, []);
      assert.equal(page.context().pages().length, 1, 'and opens no link');
    }
  );
}

await check('a screen reader hears that there is a spoiler, and why', async () => {
  const [plain, reason] = await show(
    html('the end: <span data-mx-spoiler>he leaves</span>'),
    html(
      'the end: <span data-mx-spoiler="the film">he <a href="https://example.org">leaves</a></span>'
    )
  );
  assert.match(await plain.ariaSnapshot(), /button "Spoiler"/);
  const spoiler = reason.getByRole('button', { name: 'Spoiler: the film', exact: true });
  assert.equal(await spoiler.getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(await reason.ariaSnapshot(), /leaves/);
  // Going past it does not open it.
  await spoiler.focus();
  await page.keyboard.press('Shift');
  assert.equal(await spoiler.count(), 1);
  await page.keyboard.press('Enter');
  const heard = await reason.ariaSnapshot();
  assert.match(heard, /he[^]*link "leaves"/);
  assert.doesNotMatch(heard, /Spoiler/);
});

await check('a spoiler that is not open is copied by its name', async () => {
  const [one, other] = await show(
    html('the end: <span data-mx-spoiler="the film">he leaves</span>!'),
    text('oh')
  );
  const single = await copyOf(
    one.getByText(/the end/),
    await one.getByText('he leaves').elementHandle()
  );
  assert.doesNotMatch(single, /leaves/);
  const log = await copyOf(one, await other.elementHandle());
  assert.match(log, /the end: \[Spoiler: the film\]!/);
  assert.doesNotMatch(log, /leaves/);
  const closed = one.getByRole('button', { name: /^Spoiler/ });
  await closed.click();
  await closed.waitFor({ state: 'detached' });
  assert.match(await copyOf(one, await other.elementHandle()), /the end: he leaves!/);
});

await check('the line above a reply keeps a spoiler closed', async () => {
  const answering = (content) => text('indeed', { answers: { content } });
  const formatted = 'the end: <SPAN DATA-MX-SPOILER="the film">he <code>leaves</code></SPAN>';
  const [marked, unnamed] = await show(
    answering({
      msgtype: 'm.text',
      body: 'the end: he leaves',
      format: 'org.matrix.custom.html',
      formatted_body: formatted,
    }),
    answering({ msgtype: 'm.text', body: 'the end: he leaves', formatted_body: formatted })
  );
  for (const row of [marked, unnamed]) {
    await row.getByText('the end:').waitFor();
    assert.doesNotMatch(await row.innerText(), /leaves/);
    const heard = await row.ariaSnapshot();
    assert.doesNotMatch(heard, /leaves/);
    assert.match(heard, /Spoiler: the film/);
    assert.ok(await isFlat(row.locator('[data-mx-spoiler]')));
  }
});

await check('formatted text that cannot be shown keeps its spoiler closed', async () => {
  const [spoiled, plain] = await show(
    html('<script>x</script><!-- <span data-mx-spoiler>he leaves</span> -->', 'he leaves'),
    html('<script>x</script>', 'he stays')
  );
  await plain.getByText('he stays').waitFor();
  assert.doesNotMatch(await spoiled.innerText(), /leaves/);
  assert.doesNotMatch(await spoiled.ariaSnapshot(), /leaves/);
  await spoiled.getByRole('button', { name: 'Spoiler' }).click();
  assert.match(await spoiled.innerText(), /he leaves/);
});

await check('media has a caption only where its words are not the name of its file', async () => {
  const media = (kind, mimetype, more) =>
    said({
      msgtype: kind,
      url: 'mxc://example.org/file',
      info: { mimetype, size: 9, w: 40, h: 20 },
      ...more,
    });
  const [captioned, named, alone, formatted] = await show(
    media('m.image', 'image/png', { body: 'high *tide*', filename: 'a.png' }),
    media('m.image', 'image/png', { body: 'a.png', filename: 'a.png' }),
    media('m.image', 'image/png', { body: 'high tide' }),
    media('m.file', 'text/plain', {
      body: 'x',
      filename: 'a.txt',
      format: 'org.matrix.custom.html',
      formatted_body: 'low <b>tide</b>',
    })
  );
  await captioned.getByText('high *tide*').waitFor();
  assert.doesNotMatch(await named.innerText(), /a\.png/);
  assert.doesNotMatch(await alone.innerText(), /high tide/);
  assert.equal(await formatted.getByText('tide', { exact: true }).evaluate((e) => e.tagName), 'B');
  await formatted.getByText('a.txt').waitFor();
});

await check('only a video of less than 16 seconds starts by itself', async () => {
  const video = (duration) =>
    said({
      msgtype: 'm.video',
      body: 'a.mp4',
      url: 'mxc://example.org/file',
      info: { mimetype: 'video/mp4', size: 9, w: 40, h: 20, duration },
    });
  const [short, long, unknown] = await show(video(15_999), video(16_000), video(undefined));
  const watch = (row) => row.getByRole('button', { name: 'Watch' });
  await watch(long).waitFor();
  await watch(unknown).waitFor();
  assert.equal(await watch(short).count(), 0);
});

await check('a copied message is without the previews of its links', async () => {
  await app('answerRequest', 'preview_url', { result: { 'og:title': 'Tides of today' } });
  const [linked, other] = await show(text('see https://example.org/tides'), text('oh'));
  await linked.getByTestId('url-previews').getByText('Tides of today').waitFor();
  const log = await copyOf(linked, await other.elementHandle());
  assert.match(log, /see https:\/\/example.org\/tides/);
  assert.match(log, /oh/);
  assert.doesNotMatch(log, /Tides of/);
});

await check(
  'a mention is all that a press on it follows, and the keyboard follows it',
  async () => {
    const [row] = await show(
      html(
        '<details><summary>by <a href="https://matrix.to/#/@bob:example.org">x</a></summary>more</details>'
      )
    );
    const mention = row.getByRole('link', { name: '@Bob' });
    const card = page.getByText('@bob:example.org', { exact: true });
    for (const act of [
      () => mention.click(),
      () => mention.press('Enter'),
      () => mention.press('Space'),
    ]) {
      await act();
      await card.waitFor();
      assert.equal(await row.locator('details[open]').count(), 0);
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
    }
    await row.getByText('by').click();
    await row.getByText('more').waitFor();
  }
);

await check('names that come late and an edit change a message in its place', async () => {
  const link = (to) => `<a href="https://matrix.to/#/${to}"></a>`;
  const code = Array.from({ length: 20 }, (_, line) => `line ${line}`).join('\n');
  const body = (words) =>
    `<p>${words} ${link('@late:example.org')} ${link('!late:example.org')}</p>` +
    `<span data-mx-spoiler>${words} he leaves</span><pre><code>${code}</code></pre>`;
  const [row] = await show(html(body('first')));
  await row.getByRole('button', { name: 'Spoiler' }).click();
  await row.getByRole('button', { name: 'Show all lines' }).click();
  await row.evaluate((e) =>
    e.querySelectorAll('p a, pre, [data-mx-spoiler]').forEach((one) => {
      one.wasHere = true;
    })
  );
  const opened = async () => {
    assert.match(await row.innerText(), /he leaves/);
    const button = row.getByRole('button', { name: 'Show fewer lines' });
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    const all = await row
      .locator('p a, pre, [data-mx-spoiler]')
      .evaluateAll((parts) => parts.map((one) => one.wasHere));
    assert.deepEqual(all, [true, true, true, true]);
  };
  await row.getByRole('link', { name: '@late', exact: true }).waitFor();
  await app('member', { userId: '@late:example.org', displayName: 'Dora' });
  await row.getByRole('link', { name: '@Dora', exact: true }).waitFor();
  await opened();
  await row.getByRole('link', { name: '!late:example.org' }).waitFor();
  await app('joined', '!late:example.org', 'Pier');
  await app('change', 1, html(body('second')).content);
  await row.getByRole('link', { name: '#Pier', exact: true }).waitFor();
  await row
    .getByText(/^second/)
    .first()
    .waitFor();
  await opened();
});

await check('a mention of a room says which room it is', async () => {
  const link = (to, words) => `<a href="https://matrix.to/#/${to}">${words}</a> `;
  const [row] = await show(
    html(
      link('!elsewhere:example.org', '@Alice') +
        link('!elsewhere:example.org', '#Harbor') +
        link('!elsewhere:example.org', '') +
        link('!far:example.com', '#Harbor') +
        link('!elsewhere:example.org/$one', 'https://example.org') +
        link('!elsewhere:example.org', 'our <b>other</b> room')
    )
  );
  const pill = await row
    .locator('a')
    .first()
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  const links = await row
    .locator('a')
    .evaluateAll((all) => all.map((a) => [a.innerText, getComputedStyle(a).backgroundColor]));
  assert.deepEqual(links, [
    ['#Lighthouse', pill],
    ['#Lighthouse', pill],
    ['#Lighthouse', pill],
    ['!far:example.com', pill],
    ['Message in #Lighthouse', pill],
    // Words of one's own are a link like any other.
    ['our other room', 'rgba(0, 0, 0, 0)'],
  ]);
  assert.notEqual(pill, 'rgba(0, 0, 0, 0)');
  await row.getByText('our other room').click();
  await page.waitForURL(/lighthouse/);
  await open();
});

await check('a code block has its sender\u2019s words for a title only as a file', async () => {
  const block = (attributes) => html(`<pre><code ${attributes}>a = 1</code></pre>`);
  const [file, words, language] = await show(
    block('class="language-py" data-label="tides.py"'),
    block('data-label="High and low"'),
    block('class="language-py"')
  );
  const font = (row, exact) =>
    row.getByText(exact, { exact: true }).evaluate((e) => getComputedStyle(e).fontFamily);
  assert.match(await font(file, 'tides.py'), /mono/);
  assert.doesNotMatch(await font(language, 'Python'), /mono/);
  assert.doesNotMatch(await words.innerText(), /High and/);
  await words.getByText('Code', { exact: true }).waitFor();
});

await check('a link that reads as another address is asked about', async () => {
  const opened = [];
  await page.context().route(/^https:\/\/(far|near)\.example/, (route) => {
    opened.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: 'a page' });
  });
  const [row] = await show(
    html(
      '<a href="https://far.example/a">https://example.org</a> ' +
        '<a href="https://near.example/b">near.example</a> <a href="https://near.example/c">words</a>'
    )
  );
  const [other] = [row.getByRole('link', { name: 'https://example.org' })];
  assert.equal(await other.getAttribute('title'), 'https://far.example/a');
  const question = page.getByText('The displayed address doesn’t match the link’s destination.');
  const press = (name) => page.getByRole('button', { name, exact: true }).click();
  for (const options of [{}, { modifiers: ['Control'] }, { button: 'middle' }]) {
    await other.click(options);
    await question.waitFor();
    await page.getByText('https://far.example/a', { exact: true }).waitFor();
    await press('Cancel');
    await question.waitFor({ state: 'detached' });
  }
  assert.deepEqual(opened, []);
  const follow = async (act) => {
    const [next] = await Promise.all([page.context().waitForEvent('page'), act()]);
    await next.waitForLoadState();
    await next.close();
    return opened.splice(0);
  };
  await other.click();
  assert.deepEqual(await follow(() => press('Open Link')), ['https://far.example/a']);
  // Any other link opens as it did.
  assert.deepEqual(await follow(() => row.getByRole('link', { name: 'near.example' }).click()), [
    'https://near.example/b',
  ]);
  assert.deepEqual(await follow(() => row.getByRole('link', { name: 'words' }).click()), [
    'https://near.example/c',
  ]);
});

await check('what sets the direction of a link or a name ends with it', async () => {
  await app('rename', '@bob:example.org', 'Bob\u202E');
  const messages = await show(
    html('see <a href="https://example.org">the \u202Edocs</a> one two'),
    text('see https://example.org/\u202Edocs one two'),
    html('see <a href="https://matrix.to/#/@bob:example.org">x</a> one two'),
    text('see one two \u202E', { edited: true })
  );
  const place = (row, word) =>
    row.evaluate((e, wanted) => {
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const { currentNode: node } = walker;
        const index = node.textContent.indexOf(wanted);
        if (index >= 0) {
          const range = document.createRange();
          const at = (offset) => {
            range.setStart(node, index + offset);
            range.setEnd(node, index + offset + 1);
            return range.getBoundingClientRect().left;
          };
          return [at(0), at(wanted.length - 1)];
        }
      }
      return undefined;
    }, word);
  for (const [index, row] of messages.slice(0, 3).entries()) {
    const [see, one, two] = [
      await place(row, 'see'),
      await place(row, 'one'),
      await place(row, 'two'),
    ];
    assert.ok(one[0] < one[1] && two[0] < two[1], `${index}: letters ${one}, ${two}`);
    assert.ok(see[0] < one[0] && one[0] < two[0], `${index}: words ${see}, ${one}, ${two}`);
  }
  const link = await place(messages[0], 'docs');
  assert.ok(link[0] < link[1], `the words of a link in their order: ${link}`);
  const edited = await place(messages[3], 'edited');
  assert.ok(edited[0] < edited[1], `the note of an edit: ${edited}`);
  await app('rename', '@bob:example.org', 'Bob');
});

const sizeIn = (row, selector) =>
  row
    .locator(selector)
    .last()
    .evaluate(async (e) => {
      await e.decode?.();
      const { width, height } = e.getBoundingClientRect();
      return [Math.round(width), Math.round(height)];
    });
for (const width of [320, 1300]) {
  await open(width);
  await check(`emoji and pictures in a text have a largest size at ${width} pixels`, async () => {
    const emoji = (size) =>
      html(`a <img data-mx-emoticon src="mxc://example.org/ship" alt=":ship:" ${size}> b`);
    const picture = (size) => html(`a <img src="mxc://example.org/boat" alt="boat" ${size}> b`);
    const messages = await show(
      emoji('height="32"'),
      emoji('width="32" height="32"'),
      emoji('width="4000" height="4000"'),
      picture('width="99999" height="10"'),
      picture('width="100" height="99999"'),
      picture('height="99999"'),
      picture('width="120" height="80"')
    );
    const usual = await reachOut(rows.first());
    for (const row of messages) assert.ok((await reachOut(row)) <= usual + 1);
    const [plain, both, wide] = await Promise.all(
      messages.slice(0, 3).map((row) => sizeIn(row, 'img'))
    );
    assert.deepEqual(both, plain);
    assert.deepEqual(wide, plain);
    const large = await Promise.all(messages.slice(3, 6).map((row) => sizeIn(row, 'img')));
    large.forEach(([across, down]) => assert.ok(across <= 296 && down <= 640, `${across} ${down}`));
    assert.deepEqual(await sizeIn(messages[6], 'img'), [120, 80]);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false
    );
  });
}

for (const theme of ['light', 'dark']) {
  await open(1300, theme);
  await check(
    `text in the color of what is behind it can be read in the ${theme} theme`,
    async () => {
      const behind = theme === 'light' ? '#ffffff' : '#1e1e1e';
      const box = theme === 'light' ? '#e1e1e1' : '#363636';
      const messages = await show(
        html(`<font color="${behind}">one</font> <span data-mx-color="${behind}">two</span>`),
        html(`<font color="${theme === 'light' ? 'white' : 'black'}">three</font>`),
        html('<span data-mx-bg-color="#ff0000"><font data-mx-color="#fe0000">four</font></span>'),
        html(`<span data-mx-bg-color="${theme === 'light' ? '#1a1a1a' : '#e6e6e6'}">five</span>`),
        html(`<span data-mx-spoiler><font color="${box}">six</font></span>`),
        html(
          `<span data-mx-bg-color="${
            theme === 'light' ? '#1a5cb1' : '#8ab2e4'
          }"><a href="https://example.org">seven</a></span>`
        )
      );
      await messages[4].getByRole('button', { name: 'Spoiler' }).click();
      const found = (await Promise.all(messages.map(contrasts)))
        .flat()
        .filter(([piece]) => /^(one|two|three|four|five|six|seven)$/.test(piece));
      assert.equal(found.length, 7);
      // What stands on a color of the sender's is as readable as that color lets it be.
      assert.deepEqual(
        found.filter(([, by]) => by < 3.9).map(([piece, by]) => `${piece}: ${by}`),
        []
      );
      const [kept] = await show(
        html(
          '<font color="#ffa500">orange</font> <font color="maroon">maroon</font> ' +
            '<span data-mx-color="#ffff00" data-mx-bg-color="#222222">on black</span> ' +
            '<font color="yellow">yellow</font> <font color="navy">navy</font>'
        )
      );
      const color = (exact) =>
        kept.getByText(exact, { exact: true }).evaluate((e) => getComputedStyle(e).color);
      assert.equal(await color('orange'), 'rgb(255, 165, 0)');
      assert.equal(await color('maroon'), 'rgb(128, 0, 0)');
      assert.equal(await color('on black'), 'rgb(255, 255, 0)');
      // One that cannot be seen in this theme is moved, and keeps its hue.
      const [unseen, seen] = theme === 'light' ? ['yellow', 'navy'] : ['navy', 'yellow'];
      const own = { yellow: 'rgb(255, 255, 0)', navy: 'rgb(0, 0, 128)' };
      assert.equal(await color(seen), own[seen]);
      assert.notEqual(await color(unseen), own[unseen]);
      const [[, by]] = (await contrasts(kept)).filter(([piece]) => piece === unseen);
      assert.ok(by >= 4.4, `${unseen}: ${by}`);
      const [red, green, blue] = (await color(unseen)).match(/\d+/g).map(Number);
      assert.equal(red, green);
      assert.ok(unseen === 'yellow' ? blue < red - 60 : blue > red + 40, `${red} ${blue}`);
    }
  );
}

await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, [], `${failed.length} of ${checks} checks failed`);
console.log(`${checks} message text checks passed.`);
