// Code in messages and in the text viewer: its colors are there in the first
// frame that shows it, wherever one scrolls, and change nothing but color.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.CODE_BLOCKS_TEST_BROWSER ?? 'msedge');
const base = process.env.CODE_BLOCKS_TEST_URL ?? 'http://127.0.0.1:8082';

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const block = (language, code) =>
  `<pre><code class="language-${language}">${escape(code)}</code></pre>`;
const message = (id, language, code) => ({ id, html: block(language, code) });
const repeat = (count, line) => Array.from({ length: count }, (_, i) => line(i)).join('');
const program = (count) => repeat(count, (i) => `const line${i} = "text ${i}"; // ${i * 3}\n`);

try {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/code-blocks.html`);
  await page.waitForFunction(() => window.codeBlocks);

  // Before anything can be painted, the colors stand there. Nothing is fetched for them.
  const requests = [];
  page.on('request', (request) => {
    if (request.resourceType() !== 'font') requests.push(request.url());
  });
  const samples = {
    js: 'let a = 1;',
    TypeScript: 'let a: string;',
    py: 'def f(): return 1',
    rs: 'fn main() {}',
    console: '$ ls -l "a"',
    yml: 'a: "b"',
    dockerfile: 'FROM a',
    diff: '+a\n-b',
    ps1: 'Get-Item $a',
    'c++': 'int a = 1;',
    typst: '#let a = 1',
  };
  for (const [language, code] of Object.entries(samples)) {
    const colored = await page.evaluate((shown) => {
      window.codeBlocks.show({ messages: [shown] });
      return document.querySelectorAll('#m .token').length;
    }, message('m', language, code));
    assert.ok(colored > 0, `${language} has its colors at once`);
    assert.equal(await page.locator('#m code').textContent(), code);
  }
  assert.deepEqual(requests, [], 'no language is loaded');

  // A name nobody knows, or none, shows the text as it is.
  for (const language of ['text', 'no-such-language', '']) {
    await page.evaluate(
      (shown) => window.codeBlocks.show({ messages: [shown] }),
      message('m', language, 'if (a) return "b";')
    );
    assert.equal(await page.locator('#m .token').count(), 0);
    assert.equal(await page.locator('#m code').textContent(), 'if (a) return "b";');
  }

  // The header names the language as people know it, or the name as it was
  // written, and says how long a folded block is.
  const headerOf = async (language, text) => {
    await page.evaluate(
      (shown) => window.codeBlocks.show({ messages: [shown] }),
      message(`header-${language}`, language, text)
    );
    return (await page.locator('header, [data-copy="skip"]').first().textContent()).trim();
  };
  assert.equal(await headerOf('ts', 'let a;'), 'TypeScriptCopy');
  assert.equal(await headerOf('no-such-language', 'let a;'), 'no-such-languageCopy');
  assert.equal(await headerOf('', 'let a;'), 'CodeCopy');
  assert.equal(await headerOf('', '{ "a": 1 }'), 'JSONCopy');
  assert.equal(await headerOf('sh', 'ls\n'.repeat(20)), 'Shell20 linesCopy');

  // The button that unfolds a block can be used without seeing it.
  const fold = page.getByRole('button', { name: 'Show all lines' });
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  const controlled = await fold.getAttribute('aria-controls');
  assert.equal(
    await page.evaluate((id) => document.getElementById(id)?.textContent, controlled),
    'ls\n'.repeat(20)
  );
  await fold.press('Enter');
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');

  // What stands in code is text, whatever it says.
  const markup = '<img src="x" onerror="alert(1)"><b>a</b> &amp; <script>let a;</script>';
  await page.evaluate(
    (shown) => window.codeBlocks.show({ messages: [shown] }),
    message('m', 'html', markup)
  );
  assert.equal(await page.locator('#m code').textContent(), markup);
  assert.equal(await page.locator('#m code :not(span)').count(), 0);

  // Colors change no size: the same lines take the same place without them.
  const mixed = `${program(30)}${'\t'}x  y\n\nconst long = "${'word '.repeat(1500)}";\n${program(
    40
  )}`;
  const sizes = {};
  for (const language of ['text', 'ts']) {
    sizes[language] = await page.evaluate((shown) => {
      window.codeBlocks.show({ messages: [shown] });
      const code = document.querySelector('#m code');
      const { width, height } = code.getBoundingClientRect();
      const { height: whole } = document.querySelector('#m').getBoundingClientRect();
      return { width: Math.round(width), height, whole, scroll: code.scrollWidth };
    }, message('m', language, mixed));
  }
  assert.deepEqual(sizes.ts, sizes.text);

  // Folded, a long block shows its first lines; unfolding it and jumping to
  // its end each show colors in the very next frame, at the same height.
  const code = program(900);
  await page.evaluate(
    (shown) => window.codeBlocks.show({ messages: [shown] }),
    message('m', 'ts', code)
  );
  /** Runs a step, and says which lines in view have no colors in the frame it leads to. */
  const bareAfter = (step, argument) =>
    page.evaluate(
      async ([source, value]) => {
        const element = document.querySelector('code');
        const { height } = element.getBoundingClientRect();
        // eslint-disable-next-line no-eval
        (0, eval)(`(${source})`)(value);
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = resolve;
            port2.postMessage(0);
          });
        });
        const bare = [];
        for (let y = 60; y < window.innerHeight; y += 20) {
          const at = document.elementFromPoint(60, y)?.closest('.code-block-lines');
          if (at && !at.querySelector('.token')) bare.push(y);
        }
        return { bare, grown: element.getBoundingClientRect().height - height };
      },
      [step.toString(), argument]
    );
  const unfolded = await bareAfter(() =>
    /** @type {HTMLElement} */ (document.querySelector('[aria-expanded="false"]')).click()
  );
  assert.deepEqual(unfolded, { bare: [], grown: 0 });
  for (const share of [0.5, 1, 0.2, 0.8]) {
    const jumped = await bareAfter((part) => {
      const timeline = document.querySelector('#timeline');
      timeline.scrollTop = timeline.scrollHeight * part;
    }, share);
    assert.deepEqual(jumped, { bare: [], grown: 0 }, `after a jump to ${share}`);
  }
  assert.equal(await page.locator('#m code').textContent(), code);

  // Another message or a new drawing leaves the code where it is.
  const same = await page.evaluate(
    ([first, second]) => {
      const before = document.querySelector('#m code .token');
      window.codeBlocks.show({ messages: [first, second] });
      return before !== null && before === document.querySelector('#m code .token');
    },
    [message('m', 'ts', code), message('n', 'ts', 'let b = 2;')]
  );
  assert.ok(same, 'the code was drawn anew');

  // An edit has its colors at once.
  const edited = await page.evaluate((shown) => {
    window.codeBlocks.show({ messages: [shown] });
    return [...document.querySelectorAll('#m .token')].map((token) => token.textContent.trim());
  }, message('m', 'ts', 'let edited = 3;'));
  assert.deepEqual(edited, ['let', '3']);

  // What is selected stays selected while the rest gets its colors, and is
  // copied as it was written; so does the Copy button.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
  await page.evaluate(
    (shown) => window.codeBlocks.show({ messages: [shown] }),
    message('copied', 'ts', mixed)
  );
  const select = () =>
    page.evaluate(() => {
      const selection = window.getSelection();
      selection.selectAllChildren(document.querySelector('#copied code'));
      return selection.toString();
    });
  const selected = await select();
  assert.equal(selected.trimEnd(), mixed.trimEnd());
  await page.getByRole('button', { name: 'Show all lines' }).click();
  await select();
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), selected);
  // Also when it ends in lines that have no colors yet; the others get theirs.
  const held = await page.evaluate(async (shown) => {
    window.codeBlocks.show({ messages: [shown] });
    const blocks = document.querySelectorAll('#held .code-block-lines');
    const end = blocks[2];
    const plain = end.querySelector('.token') === null;
    window.getSelection().setBaseAndExtent(blocks[0], 0, end.firstChild, 3);
    const before = window.getSelection().toString();
    /** @type {HTMLElement} */ (document.querySelector('#held [aria-expanded="false"]')).click();
    await new Promise((resolve) => {
      setTimeout(resolve, 700);
    });
    return {
      plain,
      kept: window.getSelection().toString() === before && before.length > 0,
      others: blocks[1].querySelector('.token') !== null,
    };
  }, message('held', 'ts', program(200)));
  assert.deepEqual(held, { plain: true, kept: true, others: true });
  await page.evaluate(
    (shown) => window.codeBlocks.show({ messages: [shown] }),
    message('copied', 'ts', mixed)
  );
  await page.evaluate(() => {
    window.copied = [];
    navigator.clipboard.writeText = async (text) => {
      window.copied.push(text);
    };
  });
  await page.getByRole('button', { name: 'Copy' }).click();
  assert.deepEqual(await page.evaluate(() => window.copied), [mixed]);

  // What a search found is marked, over the borders of the colors, also in
  // what is reached later.
  await page.evaluate(
    (shown) => window.codeBlocks.show({ messages: [shown], search: 'line1 = "text' }),
    message('m', 'ts', program(3))
  );
  assert.equal(
    (await page.locator('#m code span:not(.token):not(:has(span))').allTextContents())
      .filter((text) => 'line1 = "text'.includes(text))
      .join(''),
    'line1 = "text'
  );
  assert.equal(await page.locator('#m code').textContent(), program(3));

  // A file: colors wherever one jumps to, and its text unchanged.
  const file = { name: 'a.ts', langName: 'typescript', text: program(6000) };
  const first = await page.evaluate((shown) => {
    window.codeBlocks.show({ file: shown });
    return document.querySelectorAll('pre .token').length;
  }, file);
  assert.ok(first > 100, 'the file has its colors at once');
  /** The numbers of the lines in view, by where the lines stand. */
  const numbersInView = () =>
    page.evaluate(() => {
      const code = document.querySelector('pre code');
      const text = code.textContent;
      const numbers = [...document.querySelectorAll('.code-line-number')].filter((number) => {
        const { top } = number.getBoundingClientRect();
        return top > 60 && top < window.innerHeight;
      });
      return numbers.map((number) => {
        const range = document.createRange();
        range.setStart(code, 0);
        range.setEndBefore(number);
        const at = range.toString().length;
        const after = document.createRange();
        after.setStartAfter(number);
        after.setEnd(code, code.childNodes.length);
        return {
          says: Number(number.getAttribute('data-line')),
          is: text.slice(0, at).split('\n').length,
          level: Math.abs(number.getBoundingClientRect().top - after.getClientRects()[0].top),
        };
      });
    });
  const checkNumbers = async () => {
    const numbers = await numbersInView();
    assert.ok(numbers.length > 5, 'the lines have numbers');
    numbers.forEach(({ says, is, level }) => {
      assert.equal(says, is);
      assert.ok(level < 6, `the number ${says} stands ${level} px off its line`);
    });
  };
  await checkNumbers();
  for (const share of [0.03, 0.06, 0.1]) {
    const jumped = await bareAfter((part) => {
      const scroll = document.querySelector('pre').parentElement;
      scroll.scrollTop = scroll.scrollHeight * part;
    }, share);
    assert.deepEqual(jumped, { bare: [], grown: 0 }, `after a jump to ${share} of the file`);
    await checkNumbers();
  }
  // Far beyond what was read, colors come as soon as there is time.
  await page.evaluate(() => {
    const scroll = document.querySelector('pre').parentElement;
    scroll.scrollTop = scroll.scrollHeight;
  });
  await page.waitForFunction(
    () => document.querySelector('pre code').lastElementChild.querySelector('.token') !== null
  );
  assert.equal(await page.locator('pre code').textContent(), file.text);

  // Numbers are no part of the text: neither selected nor copied. Lines that
  // wrap have one, and so do files without colors.
  const wrapping = `short\n${'word '.repeat(2000)}\n\n/* a\nb */\nlast\n`;
  for (const langName of ['ts', '']) {
    await page.evaluate((shown) => window.codeBlocks.show({ file: shown }), {
      name: 'w',
      langName,
      text: wrapping,
    });
    const numbers = page.locator('.code-line-number');
    // The last lines are far below what is seen: their numbers come in idle time.
    await numbers.nth(5).waitFor();
    assert.deepEqual(
      await numbers.evaluateAll((all) => all.map((one) => one.getAttribute('data-line'))),
      ['1', '2', '3', '4', '5', '6']
    );
    const picked = await page.evaluate(() => {
      const selection = window.getSelection();
      selection.selectAllChildren(document.querySelector('pre code'));
      const text = selection.toString();
      // WebKit keeps it when the next file is shown, whose lines would wait for it to go.
      selection.removeAllRanges();
      return text;
    });
    assert.equal(picked.trimEnd(), wrapping.trimEnd());
    assert.equal(await page.locator('pre code').textContent(), wrapping);
  }
  // The file can be scrolled with the keyboard.
  await page.locator('pre').focus();
  await page.keyboard.press('PageDown');
  await page.waitForFunction(() => document.querySelector('pre').parentElement.scrollTop > 0);
  await page.evaluate(() => {
    window.copied = [];
  });
  await page.getByRole('button', { name: 'Copy All' }).click();
  await page.getByRole('button', { name: 'Copied' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.copied), [wrapping]);

  // The longest messages take no time that one feels.
  const LONGEST = 64_000;
  for (const [language, piece] of [
    ['bash', 'a=$(b '],
    ['markdown', '*a '],
    ['tsx', '<a b={'],
    ['html', '<a '],
    ['python', 'f"{'],
    ['cpp', 'a<'],
    ['yaml', 'a: '],
    ['ts', 'test '],
  ]) {
    const text = piece.repeat(LONGEST / piece.length);
    const took = await page.evaluate(
      (shown) => window.codeBlocks.show({ messages: [shown] }),
      message('m', language, text)
    );
    assert.ok(took < 400, `${language}: ${took} ms`);
    assert.equal(await page.locator('#m code').textContent(), text);
  }

  // Many blocks in one message take the time of as many paragraphs, not that
  // of laying the page out once for each.
  const many = (count) => ({ id: 'm', html: '<pre>x</pre>'.repeat(count) });
  const timeOf = (count) =>
    page.evaluate((shown) => window.codeBlocks.show({ messages: [shown] }), many(count));
  await timeOf(100);
  const few = await timeOf(500);
  const eightfold = await timeOf(4000);
  assert.ok(eightfold < 8 * few + 1500, `500 blocks: ${few} ms, 4000 blocks: ${eightfold} ms`);
  const widths = await page
    .locator('#m [data-code-scroll]')
    .evaluateAll((all) => [
      ...new Set(all.map((one) => `${one.offsetHeight - one.clientHeight}`)),
      ...new Set(all.map((one) => one.getAttribute('data-x-scrollbar-width'))),
    ]);
  assert.equal(widths.length, 2);
  assert.equal(widths[0], widths[1], 'every block knows how wide its scroll bar is');

  // Each theme has colors of its own.
  const colors = {};
  for (const theme of /** @type {const} */ (['light', 'dark'])) {
    colors[theme] = await page.evaluate(([name, shown]) => {
      window.codeBlocks.theme(name);
      window.codeBlocks.show({ messages: [shown] });
      return [...document.querySelectorAll('#m .token, #m code')].map(
        (element) => getComputedStyle(element).color
      );
    }, /** @type {const} */ ([theme, message('m', 'ts', 'let a = "b"; // c 1')]));
    assert.equal(new Set(colors[theme]).size, colors[theme].length);
  }
  assert.ok(colors.light.every((color, i) => color !== colors.dark[i]));

  assert.deepEqual(errors, []);
  console.log('Code shows with its colors at once, and with its text unchanged.');
} finally {
  await browser.close();
}
