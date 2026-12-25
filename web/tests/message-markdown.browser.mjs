// What a typed text becomes when it is sent, and what editing the sent
// message makes of it again, in the whole client on a played backend: the
// plain and the formatted body as other clients get them, not how the
// composer writes them. See the README.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge');
const errors = [];
let page;
let composer;

/**
 * Opens the client with nothing stored: it sends a message again that had no
 * answer yet when its page closed, and that one would be the next check's.
 */
const open = async () => {
  await page?.context().close();
  page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (error) => errors.push(error.message));
  composer = page.getByRole('textbox').last();
  await page.goto(`${base}/tests/whole-app.html`);
  await composer.waitFor();
};

const ME = '@me:example.org';
const app = (what, ...args) =>
  page.evaluate(([name, given]) => window.wholeApp[name](...given), [what, args]);
const calls = (method) =>
  page.evaluate(
    (wanted) =>
      window.mockBackend
        .calls()
        .filter((call) => call.method === wanted)
        .map((call) => call.params),
    method
  );

/** Asks until there is an answer, and gives it. */
const until = async (ask, what) => {
  const deadline = Date.now() + 8000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const got = await ask();
    if (got) return got;
    if (Date.now() > deadline) assert.fail(`never came: ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(25);
  }
};

/** Types text as a user does, with Shift+Enter for a new line. */
const write = async (text) => {
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (index > 0) await page.keyboard.press('Shift+Enter');
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.type(lines[index]);
  }
};
const sent = async (type) => {
  const before = (await calls('timeline.send')).length;
  await composer.click();
  await type();
  await page.keyboard.press('Enter');
  const [{ content }] = await until(async () => {
    const all = (await calls('timeline.send')).slice(before);
    return all.length > 0 && all;
  }, 'the message');
  return content;
};
const send = (text) => sent(() => write(text));

/**
 * Formatted text as it reads: without the composer's own notes on how it was
 * typed, with one name for tags that mean the same, and without the
 * paragraphs inside list items.
 */
const read = (formatted) =>
  formatted
    ?.replace(/ data-md(="[^"]*")?/g, '')
    .replace(/<(\/?)strong>/g, '<$1b>')
    .replace(/<(\/?)em>/g, '<$1i>')
    .replace(/<(\/?)del>/g, '<$1s>')
    .replace(/<\/?p>/g, '')
    .replace(/<br ?\/?>/g, '\n')
    .replace(/\n(?=<\/blockquote>)/g, '')
    .trim();

const failed = [];
let checks = 0;
const check = async (name, body) => {
  checks += 1;
  try {
    await open();
    await body();
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 14).join('\n  ')}`);
  }
};

/** What is typed, and the formatted body it goes out with, if any. */
const INLINE = [
  ['hello there', undefined],
  ['**bold**', '<b>bold</b>'],
  ['*one* and _two_', '<i>one</i> and <i>two</i>'],
  ['__under__', '<u>under</u>'],
  ['~~gone~~', '<s>gone</s>'],
  ['||hidden||', '<span data-mx-spoiler>hidden</span>'],
  ['**bold _and more_**', '<b>bold <i>and more</i></b>'],
  ['`a <b> **c**`', '<code>a &lt;b&gt; **c**</code>'],
  ['[a link](https://example.org/a_b_c)', '<a href="https://example.org/a_b_c">a link</a>'],
  ['https://example.org/*a*_b_', undefined],
  ['a < b & c > d', undefined],
  ['#harbor', undefined],
  ['one\ntwo', undefined],
  ['👋 :wave:', undefined],
  ['my_file_name.txt ____ 2 * 3 * 4', undefined],
  ['*a **b** c*', '<i>a <b>b</b> c</i>'],
  ['||the key is `a*b`||', '<span data-mx-spoiler>the key is <code>a*b</code></span>'],
  ['``a`b``', '<code>a`b</code>'],
  ['[a](https://example.org/b_(c))', '<a href="https://example.org/b_(c)">a</a>'],
];
/** The words of some of them once they are shown. */
const SHOWN = [
  ['**bold _and more_**', 'bold and more'],
  ['`a <b> **c**`', 'a <b> **c**'],
  ['[a](https://example.org/b_(c))', 'a'],
  ['a < b & c > d', 'a < b & c > d'],
  ['one\ntwo', 'one\ntwo'],
  ['my_file_name.txt ____ 2 * 3 * 4', 'my_file_name.txt ____ 2 * 3 * 4'],
  ['# Title\ntext', 'Title\ntext'],
  ['> quoted\nsaid', 'quoted\nsaid'],
  ['- one\n- two', 'one\ntwo'],
];
const BLOCKS = [
  ['# Title', '<h1>Title</h1>'],
  ['### Third', '<h3>Third</h3>'],
  ['> quoted\n> twice', '<blockquote>quoted\ntwice</blockquote>'],
  ['* one\n* two', '<ul><li>one</li><li>two</li></ul>'],
  ['- one\n- two', '<ul><li>one</li><li>two</li></ul>'],
  ['9. nine\n10. ten', '<ol start="9"><li>nine</li><li>ten</li></ol>'],
  ['3. three\n4. four', '<ol start="3"><li>three</li><li>four</li></ol>'],
  [
    '```js\n  if (a < b) {\n    c **d**;\n  }\n```',
    '<pre><code class="language-js">  if (a &lt; b) {\n    c **d**;\n  }\n</code></pre>',
  ],
  ['before\n> quoted', 'before\n<blockquote>quoted</blockquote>'],
];

for (const [text, formatted] of [...INLINE, ...BLOCKS]) {
  // eslint-disable-next-line no-await-in-loop
  await check(`sends ${JSON.stringify(text)}`, async () => {
    const content = await send(text);
    assert.equal(content.msgtype, 'm.text');
    assert.equal(content.body, text);
    assert.equal(read(content.formatted_body), formatted);
    assert.equal(content.format, formatted && 'org.matrix.custom.html');
  });
}

await check('a backslash keeps a mark from formatting, and does not go out', async () => {
  const content = await send('\\*not italic\\* and \\# as it is');
  assert.equal(content.body, '*not italic* and \\# as it is');
  assert.doesNotMatch(content.formatted_body ?? '', /<i|<em/);
  const line = await send('\\> not a quote');
  assert.equal(line.body, '> not a quote');
  assert.doesNotMatch(line.formatted_body ?? '', /<blockquote/);
});

await check('typed HTML goes out as the text it is', async () => {
  const text = '<b>not bold</b> <img src="https://far.example/a">';
  const content = await send(text);
  assert.equal(content.body, text);
  assert.doesNotMatch(content.formatted_body ?? '', /<b>|<img/);
});

await check('people and rooms are mentioned by their links', async () => {
  const content = await sent(async () => {
    await page.keyboard.type('ask @Ali');
    await page.getByRole('button', { name: /Alice/ }).last().waitFor();
    await page.waitForTimeout(150);
    await page.keyboard.press('Tab');
    await page.keyboard.type('in #Light');
    await page.waitForTimeout(150);
    await page.keyboard.press('Tab');
  });
  assert.deepEqual(content['m.mentions'].user_ids, ['@alice:example.org']);
  assert.match(content.formatted_body, /<a href="https:\/\/matrix\.to\/#\/@alice:example\.org">/);
  assert.match(
    content.formatted_body,
    /<a href="https:\/\/matrix\.to\/#\/(#|%23)lighthouse:example\.org">/
  );
});

await check('a mention inside code mentions nobody', async () => {
  const content = await send('`@alice:example.org`');
  assert.deepEqual(content['m.mentions'].user_ids ?? [], []);
});

await check('a very long text goes out whole and at once', async () => {
  const text = 'a long line of words, **some** bold. '.repeat(500).trim();
  const started = Date.now();
  const content = await sent(() => page.keyboard.insertText(text));
  assert.equal(content.body, text);
  assert.equal(content.formatted_body.match(/some/g).length, 500);
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
});

await check('the toolbar formats what is selected', async () => {
  await page.getByRole('button', { name: 'Formatting' }).click();
  for (const [button, formatted] of [
    ['Bold', '<b>words</b>'],
    ['Italic', '<i>words</i>'],
    ['Underline', '<u>words</u>'],
    ['Strike Through', '<s>words</s>'],
    ['Inline Code', '<code>words</code>'],
    ['Spoiler', '<span data-mx-spoiler>words</span>'],
    ['Block Quote', '<blockquote>words</blockquote>'],
    ['Unordered List', '<ul><li>words</li></ul>'],
    ['Ordered List', '<ol><li>words</li></ol>'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const content = await sent(async () => {
      await page.keyboard.type('words');
      await page.keyboard.press('Shift+Home');
      // The editor takes the page's selection over a moment later.
      await page.waitForTimeout(200);
      await page.getByRole('button', { name: button, exact: true }).click();
    });
    assert.equal(read(content.formatted_body), formatted, button);
    // The block stays for the next text until it is left.
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Backspace');
  }
});

await check('the lines in the message box follow each other without any room', async () => {
  await composer.click();
  await write('one\ntwo\nthree');
  const boxes = await composer.locator('p').evaluateAll((all) =>
    all.map((line) => {
      const { top, bottom } = line.getBoundingClientRect();
      return [top, bottom];
    })
  );
  assert.equal(boxes.length, 3);
  boxes.slice(1).forEach(([top], index) => assert.equal(top, boxes[index][1]));
});

await check('what is sent shows without its marks, line by line', async () => {
  const contents = [];
  for (const [text] of SHOWN) {
    // eslint-disable-next-line no-await-in-loop
    contents.push(await send(text));
  }
  await app('show', ...contents.map((content) => ({ content })));
  const rows = page.getByTestId('timeline').locator('[data-message-id]');
  await until(async () => (await rows.count()) === SHOWN.length, 'every message');
  const shown = await rows.evaluateAll((all) => all.map((row) => row.innerText));
  SHOWN.forEach(([, words], index) =>
    assert.equal(
      shown[index]
        .trim()
        .replace(/\n+/g, '\n')
        .split('\n')
        .slice(-words.split('\n').length)
        .join('\n'),
      words
    )
  );
});

/** Shows a message of one's own, opens it for editing and gives the editor. */
const edit = async (content) => {
  await app('show', { content, sender: ME });
  const row = page.getByTestId('timeline').locator('[data-message-id]').last();
  await row.hover();
  await row.getByRole('button', { name: 'Edit message' }).click();
  const editor = row.getByRole('textbox');
  await editor.waitFor();
  return editor;
};
/** Edits a message by what `type` types, and gives what goes out for it. */
const edited = async (content, type) => {
  const editor = await edit(content);
  await page.waitForTimeout(200);
  await type(editor);
  await page.keyboard.press('Enter');
  const [params] = await until(async () => {
    const all = await calls('timeline.edit');
    return all.length > 0 && all;
  }, 'the edit');
  return params.content;
};

for (const [text] of INLINE) {
  // eslint-disable-next-line no-await-in-loop
  await check(`edits ${JSON.stringify(text)} as it was typed`, async () => {
    const content = await send(text);
    const changed = await edited(content, () => page.keyboard.type(' now'));
    assert.equal(changed.body, `${text} now`);
    const before = read(content.formatted_body);
    assert.equal(read(changed.formatted_body), before && `${before} now`);
  });
}

for (const [text] of BLOCKS) {
  // eslint-disable-next-line no-await-in-loop
  await check(`edits ${JSON.stringify(text)} as it was typed`, async () => {
    const content = await send(text);
    // A line in front; the block after it goes out as before.
    const changed = await edited(content, async (editor) => {
      await editor.press('Control+Home');
      await page.waitForTimeout(200);
      await page.keyboard.type('Now');
      await page.keyboard.press('Shift+Enter');
    });
    assert.equal(changed.body, `Now\n${text}`);
    assert.equal(read(changed.formatted_body)?.replace(/^Now\n/, ''), read(content.formatted_body));
  });
}

await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, [], `${failed.length} of ${checks} checks failed`);
console.log(`${checks} message Markdown checks passed.`);
