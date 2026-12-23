// What others put into a message, a topic or a name, in the whole client on a
// played backend: it only ever shows as text and formatting inside its own
// message, loads nothing by itself and opens nothing but web addresses; and
// what the Matrix specification allows shows as it should. See the README.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
page.setDefaultTimeout(20_000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
/** Addresses the page asked for that are neither the app's nor its homeserver's. */
const asked = [];
page.on('request', (request) => {
  const { protocol, host } = new URL(request.url());
  if (
    /^https?:$/.test(protocol) &&
    host !== new URL(base).host &&
    !/^matrix\.example\.org$/.test(host)
  )
    asked.push(request.url());
});
page.on('dialog', async (dialog) => {
  errors.push(`a dialog opened: ${dialog.message()}`);
  await dialog.dismiss();
});

const app = (what, ...args) =>
  page.evaluate(([name, given]) => window.wholeApp[name](...given), [what, args]);
const html = (formatted, body = 'the plain text') => ({
  content: {
    msgtype: 'm.text',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: formatted,
  },
});
const text = (body) => ({ content: { msgtype: 'm.text', body } });
const rows = page.getByTestId('timeline').locator('[data-message-id]');

/** Shows the messages, between two plain ones, and gives the rows of those in between. */
let shows = 0;
const last = () => page.getByText(`the last of ${shows}`, { exact: true });
const show = async (...messages) => {
  shows += 1;
  await app('show', text('the first'), ...messages, text(`the last of ${shows}`));
  await last().waitFor();
  assert.equal(await rows.count(), messages.length + 2);
  return messages.map((_, index) => rows.nth(index + 1));
};
/** Asks until `check` is content. */
const until = async (ask, content) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const got = await ask();
    if (content(got)) return;
    if (Date.now() > deadline) assert.fail(`never as it should be: ${JSON.stringify(got)}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(25);
  }
};
const failed = [];
let checks = 0;
const check = async (name, body) => {
  checks += 1;
  try {
    await body();
    assert.equal(
      await page.evaluate(() => Reflect.get(window, 'ranHere')),
      undefined,
      'something ran'
    );
    assert.deepEqual(asked.splice(0), [], 'something was loaded');
  } catch (error) {
    asked.length = 0;
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 12).join('\n  ')}`);
  }
};

await page.goto(`${base}/tests/whole-app.html`);
await page.getByRole('textbox').last().waitFor();

await check('nothing in a message runs, loads or takes input', async () => {
  const run = 'window.ranHere = 1';
  const [row] = await show(
    html(
      `<script>${run}</script><b onclick="${run}" onmouseover="${run}">press</b>` +
        `<img src="x" onerror="${run}"><svg onload="${run}"><script>${run}</script></svg>` +
        `<iframe src="https://far.example/frame" srcdoc="<script>parent.${run}</script>"></iframe>` +
        `<object data="https://far.example/object"></object><embed src="https://far.example/embed">` +
        `<form action="https://far.example/form"><input name="a" autofocus onfocus="${run}">` +
        `<button>go</button><select><option>one</option></select></form>` +
        `<style>body { display: none } @import "https://far.example/style";</style>` +
        `<link rel="stylesheet" href="https://far.example/link"><meta http-equiv="refresh" ` +
        `content="0;url=https://far.example/meta"><base href="https://far.example/">` +
        `<video src="https://far.example/video" autoplay poster="https://far.example/poster"></video>` +
        `<audio src="https://far.example/audio" autoplay></audio><details ontoggle="${run}" open>` +
        `<summary>more</summary>said</details>`
    )
  );
  await row.getByText('press', { exact: true }).click();
  await page.waitForTimeout(300);
  assert.equal(
    await row
      .locator('script, iframe, object, embed, form, input, select, style, link, meta, base, video')
      .count(),
    0
  );
  assert.ok(await last().isVisible());
  assert.ok(page.url().startsWith(base));
});

await check('only web, mail, file transfer and magnet addresses open', async () => {
  const refused = [
    'javascript:window.ranHere=1',
    'JaVaScRiPt:window.ranHere=1',
    ' java\nscript:window.ranHere=1',
    '&#106;avascript:window.ranHere=1',
    'data:text/html,<script>opener.ranHere=1</script>',
    'vbscript:a',
    'file:///etc/hosts',
    'blob:https://far.example/a',
    'intent://a#Intent;end',
    '//far.example/a',
    '/public/a.html',
    '#/home/',
    'a.html',
  ];
  const allowed = [
    'https://example.org/a?b=c#d',
    'http://example.org/',
    'ftp://example.org/a',
    'mailto:ann@example.org',
    'magnet:?xt=urn:btih:a',
  ];
  const link = (href, index) => `<a href="${href}" target="_self">address ${index}</a> `;
  const [bad, good] = await show(
    html(refused.map(link).join('')),
    html(allowed.map(link).join(''))
  );
  const hrefs = (row) =>
    row
      .locator('a')
      .evaluateAll((links) => links.map((a) => [a.innerText, a.getAttribute('href')]));
  for (let index = 0; index < refused.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.ok(await bad.getByText(`address ${index}`, { exact: true }).isVisible(), refused[index]);
  }
  assert.deepEqual(
    (await hrefs(bad)).filter(([, href]) => href !== null),
    []
  );
  assert.deepEqual(
    await hrefs(good),
    allowed.map((href, index) => [`address ${index}`, href])
  );
  const ways = await good
    .locator('a')
    .evaluateAll((links) => links.map((a) => `${a.target} ${a.rel}`));
  ways.forEach((way) => assert.match(way, /^_blank (?=.*noopener)(?=.*noreferrer)/));
});

await check(
  'a picture from elsewhere is a link to it, and one without address breaks nothing',
  async () => {
    const [far, none, empty, tricks] = await show(
      html('see <img src="https://far.example/p.png" alt="far picture">'),
      html('before <img alt="no address"> after'),
      html('before <img src="" alt="empty"> after'),
      html(
        '<b style="background: url(https://far.example/b)">styled</b>' +
          '<table background="https://far.example/t"><tr><td>cell</td></tr></table>' +
          '<picture><source srcset="https://far.example/s"><img srcset="https://far.example/i 2x"></picture>'
      )
    );
    assert.equal(
      await far.getByRole('link', { name: 'far picture' }).getAttribute('href'),
      'https://far.example/p.png'
    );
    for (const row of [none, empty]) {
      // eslint-disable-next-line no-await-in-loop
      await row.getByText(/before/).waitFor();
      // eslint-disable-next-line no-await-in-loop
      assert.match(await row.innerText(), /after/);
    }
    await tricks.getByText('styled', { exact: true }).waitFor();
    await page.waitForTimeout(300);
  }
);

await check('of very many different pictures the first hundred load', async () => {
  const loaded = new Set();
  const media = /\/example\.org\/boat(\d+)/;
  await page.route(media, (route) => {
    loaded.add(media.exec(route.request().url())[1]);
    return route.fulfill({ status: 404, body: '' });
  });
  const boats = Array.from(
    { length: 400 },
    (_, id) => `<img data-mx-emoticon src="mxc://example.org/boat${id}" alt=":boat${id}:">`
  ).join(' ');
  const [row] = await show(html(`<p>${boats}</p>`));
  await row.getByText(':boat399:').waitFor();
  await until(
    () => loaded.size,
    (size) => size > 0
  );
  await page.waitForTimeout(1500);
  await page.unroute(media);
  assert.ok(loaded.size <= 100, `${loaded.size} pictures loaded`);
});

await check('styles cannot leave the message or hide a part of it', async () => {
  const cover =
    'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:9999;margin:-900px;' +
    'transform:scale(50);background:red';
  const [row] = await show(
    html(
      `<div style="${cover}" id="root" class="cover">cover</div>` +
        '<span style="display:none">hidden one</span> <span hidden>hidden two</span>' +
        '<font style="font-size:900px">large</font>'
    )
  );
  const own = await row.boundingBox();
  for (const words of ['cover', 'hidden one', 'hidden two', 'large']) {
    const part = row.getByText(words, { exact: true });
    // eslint-disable-next-line no-await-in-loop
    assert.ok(await part.isVisible(), words);
    // eslint-disable-next-line no-await-in-loop
    const box = await part.boundingBox();
    assert.ok(
      box.y >= own.y && box.y + box.height <= own.y + own.height && box.height < 60,
      `${words}: ${JSON.stringify(box)} in ${JSON.stringify(own)}`
    );
  }
  assert.equal(await row.locator('#root, .cover').count(), 0);
});

await check('markup left open or closed twice stays in its message', async () => {
  const [open, twice] = await show(
    html('<b><i><u><table><tr><td>left open'),
    html('closed</b></i></p></div></div></div></td></table> twice')
  );
  await open.getByText('left open').waitFor();
  await twice.getByText(/closed/).waitFor();
  const weight = (body) =>
    page.getByText(body, { exact: true }).evaluate((e) => getComputedStyle(e).fontWeight);
  assert.equal(await weight(`the last of ${shows}`), await weight('the first'));
});

await check('bold text of an emote is bold, the name before it only a little', async () => {
  const [row] = await show({
    content: {
      msgtype: 'm.emote',
      body: 'waves twice',
      format: 'org.matrix.custom.html',
      formatted_body: 'waves <b>twice</b>',
    },
  });
  const weight = (body) =>
    row
      .getByText(body, { exact: true })
      .last()
      .evaluate((e) => Number(getComputedStyle(e).fontWeight));
  assert.equal(await weight('twice'), 700);
  assert.equal(await weight('Alice'), 500);
});

await check('very deep and very long messages show', async () => {
  const started = Date.now();
  const [deep, deeper, long] = await show(
    html(`${'<div>'.repeat(500)}deep down`),
    html(`${'<div>'.repeat(5000)}too deep`, 'its plain text'),
    html(`${'<li>word</li>'.repeat(3000)}at the end`)
  );
  await deep.getByText('deep down').waitFor();
  await deeper.getByText('its plain text').waitFor();
  await long.getByText('at the end').waitFor();
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

await check('a mention shows whom it links, whatever its text says', async () => {
  const [row] = await show(
    html(
      '<a href="https://matrix.to/#/@alice:example.org">Bob</a> and ' +
        '<a href="https://matrix.to/#/%40bob%3Aexample.org">Alice</a> and ' +
        '<a href="https://matrix.to.far.example/#/@alice:example.org">Alice elsewhere</a>'
    )
  );
  const links = await row
    .locator('a')
    .evaluateAll((all) => all.map((a) => [a.innerText, a.getAttribute('href')]));
  assert.deepEqual(links, [
    ['@Alice', 'https://matrix.to/#/@alice:example.org'],
    ['@Bob', 'https://matrix.to/#/@bob:example.org'],
    ['Alice elsewhere', 'https://matrix.to.far.example/#/@alice:example.org'],
  ]);
});

await check('comments and the quote older clients add are left out', async () => {
  const [row] = await show(
    html(
      '<mx-reply><blockquote>quoted before</blockquote></mx-reply>said<!-- not shown --> now',
      '> <@bob:example.org> quoted before\n\nsaid now'
    )
  );
  const shown = await row.innerText();
  assert.match(shown, /said now/);
  assert.doesNotMatch(shown, /quoted before|not shown/);
});

await check('markup in a plain text, a name or a topic is text', async () => {
  const tag = '<img src=x onerror="window.ranHere=1"><b>not bold</b>';
  await app('rename', '@alice:example.org', tag);
  const [row] = await show(text(tag));
  await until(
    () => row.innerText(),
    (shown) => shown.split(tag).length === 3
  );
  await app('rename', '@alice:example.org', 'Alice');
  assert.equal(await row.locator('b', { hasText: /^not bold$/ }).count(), 0);
  await app('topic', tag);
  await page.getByText(tag).first().waitFor();
});

await check('writing that runs the other way stays in its line', async () => {
  const turned = '\u202Egnp.exe';
  const [row, marked] = await show(
    text(`${turned} before`),
    html(`<bdo dir="rtl">${turned}</bdo>`)
  );
  const left = async (which) =>
    (await which.getByRole('button', { name: 'Alice' }).first().boundingBox()).x;
  assert.equal(await left(row), await left(rows.first()));
  assert.equal(await left(marked), await left(rows.first()));
  assert.equal(await last().evaluate((e) => getComputedStyle(e).direction), 'ltr');
});

await check('everything the specification allows shows as it should', async () => {
  const [blocks, inline, table] = await show(
    html(
      '<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6>' +
        '<p>first line<br>second line</p><blockquote>quoted</blockquote><hr>' +
        '<ul><li>dot</li></ul><ol start="3"><li>third</li><li>fourth</li></ol>'
    ),
    html(
      '<b>b</b> <strong>strong</strong> <i>i</i> <em>em</em> <u>u</u> <s>s</s> <del>del</del> ' +
        '<sup>sup</sup> <sub>sub</sub> <code>a &lt;b&gt;</code> ' +
        '<font data-mx-color="#ff0000">red</font> <span data-mx-bg-color="#0000ff">blue</span>'
    ),
    html(
      '<table><caption>Tides</caption><thead><tr><th>Port</th></tr></thead>' +
        '<tbody><tr><td>Harbor</td></tr></tbody></table>'
    )
  );
  // From the largest to the smallest, the first larger than the text.
  const size = (words) =>
    blocks
      .getByText(words, { exact: true })
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
  const sizes = [];
  // eslint-disable-next-line no-await-in-loop
  for (const heading of ['One', 'Two', 'Three', 'Four', 'Five', 'Six'])
    sizes.push(await size(heading));
  assert.deepEqual(
    sizes,
    [...sizes].sort((a, b) => b - a)
  );
  assert.ok(sizes[0] > (await size('quoted')), `${sizes}`);
  // Headings for a screen reader too, below those of the page itself.
  const levels = await blocks
    .getByRole('heading')
    .evaluateAll((all) => all.map((h) => [h.innerText, Number(h.tagName.slice(1))]));
  assert.deepEqual(levels, [
    ['One', 3],
    ['Two', 4],
    ['Three', 5],
    ['Four', 6],
    ['Five', 6],
    ['Six', 6],
  ]);
  assert.match(await blocks.innerText(), /first line\s*\n\s*second line/);
  assert.equal(await blocks.locator('blockquote').innerText(), 'quoted');
  assert.equal(await blocks.locator('hr').count(), 1);
  assert.equal(await blocks.locator('ol').getAttribute('start'), '3');
  assert.equal(await blocks.getByRole('listitem').count(), 3);

  const style = (words, property) =>
    inline
      .getByText(words, { exact: true })
      .evaluate((e, name) => getComputedStyle(e)[name], property);
  // eslint-disable-next-line no-await-in-loop
  for (const words of ['b', 'strong'])
    assert.ok(Number(await style(words, 'fontWeight')) >= 600, words);
  // eslint-disable-next-line no-await-in-loop
  for (const words of ['i', 'em']) assert.equal(await style(words, 'fontStyle'), 'italic', words);
  assert.match(await style('u', 'textDecorationLine'), /underline/);
  // eslint-disable-next-line no-await-in-loop
  for (const words of ['s', 'del'])
    assert.match(await style(words, 'textDecorationLine'), /line-through/, words);
  assert.equal(await style('sup', 'verticalAlign'), 'super');
  assert.equal(await style('sub', 'verticalAlign'), 'sub');
  assert.equal(await inline.locator('code').innerText(), 'a <b>');
  assert.equal(await style('red', 'color'), 'rgb(255, 0, 0)');
  assert.equal(await style('blue', 'backgroundColor'), 'rgb(0, 0, 255)');

  assert.equal(await table.getByRole('columnheader').innerText(), 'Port');
  assert.equal(await table.getByRole('cell').innerText(), 'Harbor');
  assert.equal(await table.locator('caption').innerText(), 'Tides');
});

await check('a spoiler shows once it is pressed, and details open', async () => {
  const [spoiler, details] = await show(
    html('the end: <span data-mx-spoiler="the film">he leaves</span>'),
    html('<details><summary>tide table</summary><p>high at noon</p></details>')
  );
  const hidden = spoiler.getByText('he leaves', { exact: true });
  assert.equal(await hidden.isVisible(), false);
  await spoiler.getByRole('button', { name: 'Spoiler: the film', exact: true }).click();
  assert.ok(await hidden.isVisible());
  assert.equal(await details.getByText('high at noon').isVisible(), false);
  await details.getByText('tide table').click();
  await details.getByText('high at noon').waitFor();
});

await check('a code block keeps every character and can be copied', async () => {
  const code = 'if (a < b && c) {\n\treturn "<b>";\n}\n\n    end';
  const escaped = code.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const [row] = await show(html(`<pre><code class="language-js">${escaped}</code></pre>`));
  await until(
    () => row.locator('pre code').evaluate((e) => e.textContent),
    (shown) => shown === code
  );
  await row.getByText(/^(js|JavaScript)$/).waitFor();
  await row.getByRole('button', { name: /^Copy/ }).waitFor();
});

await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, [], `${failed.length} of ${checks} checks failed`);
console.log(`${checks} message HTML checks passed.`);
