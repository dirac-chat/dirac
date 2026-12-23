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
  page.setDefaultTimeout(8000);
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
  shown.forEach((lines) => assert.match(lines.join(' '), /broken/i));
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
  assert.equal(message[0], 'Message: #Harbor');
  assert.deepEqual(mail, ['ann@example.org', 'mailto:ann@example.org']);
  assert.equal(www, undefined);
  assert.deepEqual(
    (await links(formatted)).map(([shown]) => shown),
    ['x', 'https://matrix.to/#/!far:example.com', 'bold link', 'https://example.org/bare', 'none']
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
  assert.ok(Math.abs(starts[0] - starts[1]) < 20, `code stands on the left: ${starts}`);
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
  const button = row.getByRole('button', { name: 'Show all lines' });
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
  assert.deepEqual(copied.split(/\n+/), [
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

await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, [], `${failed.length} of ${checks} checks failed`);
console.log(`${checks} message text checks passed.`);
