// The keys of the message box: what each does in a line, a list, a quote, a
// code block and a heading, beside a mention or an emoji, with words selected
// and while an input method is composing.

import assert from 'node:assert/strict';
import { eventually, textEditorSuite } from './support/textEditor.mjs';

/** A press as an input method sends it, straight to the field. */
const dispatch = (editor, type, init) =>
  editor.field.evaluate(
    (element, [kind, fields]) =>
      element.dispatchEvent(
        new KeyboardEvent(kind, { bubbles: true, cancelable: true, ...fields })
      ),
    [type, init]
  );

/**
 * Pastes as a browser does: it says so, and unless the page has taken it, it
 * then puts the data in. The clipboard itself is the whole browser's, which
 * the suites running beside this one use too.
 */
const paste = (editor, data) =>
  editor.field.evaluate((element, entries) => {
    const given = new DataTransfer();
    Object.entries(entries).forEach(([type, value]) => given.setData(type, value));
    const how = { bubbles: true, cancelable: true };
    const event = new ClipboardEvent('paste', { ...how, clipboardData: given });
    if (!element.dispatchEvent(event)) return;
    element.dispatchEvent(
      new InputEvent('beforeinput', { ...how, inputType: 'insertFromPaste', dataTransfer: given })
    );
  }, data);

/** Copies what is selected as a browser does, and gives what lies on the clipboard, by its type. */
const copy = (editor) =>
  editor.field.evaluate((field) => {
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true });
    // Firefox gives an event it did not make itself data that nothing can be put in.
    Object.defineProperty(event, 'clipboardData', { value: clipboardData });
    field.dispatchEvent(event);
    return Object.fromEntries(clipboardData.types.map((t) => [t, clipboardData.getData(t)]));
  });

/** Where the box keeps the unsent words of the room, and what waits there. */
const DRAFT = 'dirac.draft.text:"@robin:example.org" ["!hall:example.org",null,null]';
const openDraft = async (editor, nodes) => {
  // Put there as the page starts: the one that goes writes its own words down last.
  await editor.page.evaluate(
    (value) => sessionStorage.setItem('draft', value),
    JSON.stringify(nodes)
  );
  await editor.page.addInitScript((key) => {
    const value = sessionStorage.getItem('draft');
    if (value !== null) localStorage.setItem(key, value);
    sessionStorage.removeItem('draft');
  }, DRAFT);
  await editor.page.reload();
  await editor.field.waitFor();
};

const THREE = ['one', 'two', 'three'];

await textEditorSuite((check) => {
  check('Enter sends, and Shift+Enter starts a new line', {}, async (editor) => {
    await editor.field.click();
    await editor.type('one');
    await editor.press('Shift+Enter');
    await editor.type('two');
    await editor.has([
      ['p', 'one'],
      ['p', 'two'],
    ]);
    await editor.press('Enter');
    const [message] = await editor.sent(1);
    assert.equal(message.body, 'one\ntwo');
    await editor.has([['p', '']]);
    await editor.focused();
    // Neither of these does anything.
    await editor.type('three');
    await editor.press('Alt+Enter', 'Control+Shift+Enter');
    await editor.has([['p', 'three']]);
    await editor.press('Control+Enter');
    assert.equal((await editor.sent(2))[1].body, 'three');
    // An empty box sends nothing, nor does one with spaces only.
    await editor.press('Enter');
    await editor.type('  ');
    await editor.press('Enter');
    await editor.page.waitForTimeout(150);
    await editor.sent(2);
  });

  check('sending keeps the line of the caret, as a phone’s keyboard needs', {}, async (editor) => {
    await editor.fill([
      ['p', 'one'],
      ['p', 'two'],
    ]);
    const line = await editor.field.locator('[data-slate-node="element"]').last().elementHandle();
    await editor.press('Enter');
    await editor.sent(1);
    await editor.has([['p', '']]);
    await editor.drawn();
    const [isShown, count] = await line.evaluate((element) => [
      element.isConnected,
      element.parentElement?.children.length,
    ]);
    assert.deepEqual([isShown, count], [true, 1]);
    await editor.focused();
    await editor.type('three');
    await editor.has([['p', 'three']]);
    assert.equal(await line.evaluate((element) => element.textContent), 'three');
  });

  check('a held Enter sends once', {}, async (editor) => {
    await editor.field.click();
    await editor.type('once');
    await editor.page.keyboard.down('Enter');
    await editor.has([['p', '']]);
    await editor.page.keyboard.insertText('more');
    // Further presses while it is held are repeats.
    await editor.page.keyboard.down('Enter');
    await editor.page.keyboard.down('Enter');
    await editor.page.keyboard.up('Enter');
    await editor.has([['p', 'more']]);
    await editor.sent(1);
  });

  check(
    'with Enter set to a new line, Ctrl+Enter sends',
    { settings: { enterForNewline: true } },
    async (editor) => {
      await editor.field.click();
      await editor.type('one');
      await editor.press('Enter');
      await editor.type('two');
      await editor.press('Shift+Enter');
      await editor.type('three');
      await editor.has(THREE.map((text) => ['p', text]));
      await editor.press('Control+Enter');
      assert.equal((await editor.sent(1))[0].body, 'one\ntwo\nthree');
    }
  );

  check('Shift+Enter goes on with the kind of block', {}, async (editor) => {
    for (const kind of ['ol', 'ul', 'quote', 'code']) {
      await editor.fill([[kind, 'one', 'three']], [0, 0, 0], 3);
      await editor.press('Shift+Enter');
      await editor.type('two');
      await editor.has([[kind, ...THREE]], kind);
    }
    for (const kind of ['h1', 'h2', 'h3']) {
      await editor.fill([[kind, 'onetwo']], [0, 0], 3);
      await editor.press('Shift+Enter');
      await editor.has([
        [kind, 'one'],
        [kind, 'two'],
      ]);
    }
  });

  check('what the keys format is sent formatted', {}, async (editor) => {
    await editor.field.click();
    await editor.type('a ');
    await editor.press('Control+b');
    await editor.type('b');
    await editor.press('Control+i');
    await editor.type('c');
    await editor.press('Control+b', 'Control+i');
    await editor.type(' d');
    await editor.press('Shift+Enter', 'Control+8');
    await editor.type('item');
    await editor.has([
      ['p', 'a bc d'],
      ['ul', 'item'],
    ]);
    await editor.press('Enter');
    const [message] = await editor.sent(1);
    assert.equal(
      message.formatted_body,
      'a <strong>b</strong><i><strong>c</strong></i> d<br/><ul><li><p>item</p></li></ul>'
    );
    // The next message starts plain.
    await editor.has([['p', '']]);
    assert.deepEqual(await editor.call('marks'), []);
  });

  check('keys format the words that are selected', {}, async (editor) => {
    await editor.fill([['p', 'one two']], [0, 0], 7);
    await editor.press('Shift+ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowLeft');
    await eventually(
      async () => (await editor.call('selection')).focus.offset,
      4,
      'the last word is selected'
    );
    await editor.press('Control+u');
    await editor.field.locator('u', { hasText: 'two' }).waitFor();
    assert.equal(await editor.field.locator('u').count(), 1);
    // A block key goes by the end of the selection and lets go of it.
    await editor.press('Control+1');
    await editor.has([['h1', 'one two']]);
    assert.equal(await editor.call('collapsed'), true);
  });

  check('Ctrl+E takes off the formats, then the block', {}, async (editor) => {
    await editor.fill([['quote', 'one', 'two']]);
    await editor.press('Control+b', 'Control+h');
    assert.deepEqual((await editor.call('marks')).sort(), ['bold', 'spoiler']);
    await editor.press('Control+e');
    assert.deepEqual(await editor.call('marks'), []);
    await editor.has([['quote', 'one', 'two']]);
    await editor.press('Control+e');
    await editor.has([
      ['quote', 'one'],
      ['p', 'two'],
    ]);
    await editor.press('Control+e');
    await editor.has([
      ['quote', 'one'],
      ['p', 'two'],
    ]);
  });

  // Escape does one thing a press, the innermost first: it closes the menu of
  // the headings, then the suggestions. In a new message it then takes the
  // formats off, takes the line out of its block, and only then drops the
  // reply; an edit it cancels at once, whatever the text ends in. A press
  // that found nothing of these reads the room.
  const free = (editor, count, what) =>
    eventually(() => editor.call('freeEscapes'), count, `presses that read the room: ${what}`);

  check('Escape leaves formats and blocks as Exit does, a reply after them', {}, async (editor) => {
    const reply = editor.button('Cancel reply');
    await editor.page.evaluate(() => window.startReply());
    await reply.waitFor();
    for (const kind of ['ol', 'ul', 'quote', 'h2']) {
      await editor.fill([[kind, 'one']]);
      await editor.press('Control+b');
      assert.deepEqual(await editor.call('marks'), ['bold']);
      await editor.press('Escape');
      assert.deepEqual(await editor.call('marks'), []);
      await editor.has([[kind, 'one']], 'the formats go first');
      await editor.press('Escape');
      await editor.has([['p', 'one']], `then the ${kind}`);
      await editor.press('Control+z');
      await editor.has([[kind, 'one']], 'one undo brings the block back');
      assert.equal(await reply.count(), 1);
    }
    await editor.fill([['code', 'one', 'two']]);
    await editor.press('Escape');
    await editor.has([
      ['code', 'one'],
      ['p', 'two'],
    ]);
    assert.equal(await reply.count(), 1);
    await editor.press('Escape');
    await reply.waitFor({ state: 'detached' });
    await free(editor, 0, 'none so far');
    await editor.press('Escape');
    await free(editor, 1, 'the one that found nothing');
    await editor.has([
      ['code', 'one'],
      ['p', 'two'],
    ]);
    await editor.focused();
  });

  check('Escape closes the suggestions and leaves the block', {}, async (editor) => {
    for (const keys of [['Escape'], ['ArrowDown', 'Escape']]) {
      await editor.fill([['ul', 'one', '']]);
      await editor.type('@bra');
      await editor.offers('Mentions');
      await editor.press(...keys);
      await editor.offersNothing();
      await editor.focused();
      await editor.has([['ul', 'one', '@bra']]);
      await editor.press('Escape');
      await editor.has([
        ['ul', 'one'],
        ['p', '@bra'],
      ]);
    }
    await free(editor, 0, 'none');
  });

  check('a held Escape does one thing', {}, async (editor) => {
    await editor.page.evaluate(() => window.startReply());
    await editor.button('Cancel reply').waitFor();
    await editor.fill([['ul', '']]);
    await editor.type('@bra');
    await editor.offers('Mentions');
    for (let press = 0; press < 4; press += 1) await editor.page.keyboard.down('Escape');
    await editor.page.keyboard.up('Escape');
    await editor.offersNothing();
    await editor.drawn();
    await editor.has([['ul', '@bra']]);
    assert.equal(await editor.button('Cancel reply').count(), 1);
    await free(editor, 0, 'none');
  });

  check(
    'Escape closes the menu of the headings and leaves the block',
    { settings: { editorToolbar: true } },
    async (editor) => {
      await editor.fill([['ul', 'one']]);
      await editor.button('Heading').click();
      await editor.over.getByRole('button', { name: 'Heading 2' }).waitFor();
      await editor.focused();
      await editor.press('Escape');
      await editor.over.getByRole('button', { name: 'Heading 2' }).waitFor({ state: 'detached' });
      await editor.has([['ul', 'one']]);
      await editor.press('Escape');
      await editor.has([['p', 'one']]);
    }
  );

  check(
    'one Escape cancels an edit in the room’s box, whatever the text ends in',
    { device: 'phone' },
    async (editor) => {
      const cancel = editor.button('Cancel editing');
      const edit = async () => {
        await editor.page.evaluate(() => window.startEdit());
        await cancel.waitFor();
        await editor.has([['ul', 'one', 'two']]);
        await editor.field.getByText('two').click();
        await editor.focused();
      };
      const canceled = async () => {
        await editor.press('Escape');
        await cancel.waitFor({ state: 'detached' });
      };
      await edit();
      await canceled();
      await edit();
      await editor.fill([['quote', 'one']]);
      await canceled();
      await edit();
      await editor.fill([['p', 'one ']]);
      await editor.press('Control+b');
      await editor.type('two');
      assert.deepEqual(await editor.call('marks'), ['bold']);
      await canceled();
      // Ctrl+E is the way out of the block.
      await edit();
      await editor.fill([['ul', 'one', 'two']]);
      await editor.press('Control+e');
      await editor.has([
        ['ul', 'one'],
        ['p', 'two'],
      ]);
      // The suggestions close first.
      await editor.type(' @bra');
      await editor.offers('Mentions');
      await editor.press('Escape');
      await editor.offersNothing();
      assert.equal(await cancel.count(), 1);
      await canceled();
      await free(editor, 0, 'none');
    }
  );

  check(
    'one Escape cancels an edit in the edit box, after the suggestions',
    { view: 'edit' },
    async (editor) => {
      const items = editor.field.locator('li');
      const ended = editor.page.getByText('No edit is open');
      /** Opens the message anew, with the caret at the end of its list. */
      const edit = async () => {
        await editor.page.reload();
        await editor.focused();
        await eventually(() => items.count(), 2, 'the list of the message');
      };
      const canceled = async () => {
        await editor.press('Escape');
        await ended.waitFor();
        await free(editor, 0, 'none');
      };
      await edit();
      await canceled();
      await edit();
      await editor.press("Control+'");
      await editor.field.locator('blockquote').waitFor();
      await canceled();
      await edit();
      await editor.press('Control+b');
      await editor.type(' three');
      await editor.field.locator('strong', { hasText: 'three' }).waitFor();
      await canceled();
      await edit();
      await editor.type(' @bra');
      await editor.offers('Mentions');
      await editor.press('Escape');
      await editor.offersNothing();
      await editor.focused();
      assert.equal(await items.count(), 2);
      await editor.type(' ');
      await editor.press('Control+e');
      await eventually(() => items.count(), 1, 'Ctrl+E leaves the list');
      assert.equal(await ended.count(), 0);
      await canceled();
    }
  );

  check(
    'Escape closes the menu of the headings before it cancels an edit',
    { view: 'edit', settings: { editorToolbar: true } },
    async (editor) => {
      const choice = editor.over.getByRole('button', { name: 'Heading 2' });
      await editor.focused();
      await editor.button('Heading').click();
      await choice.waitFor();
      await editor.press('Escape');
      await choice.waitFor({ state: 'detached' });
      assert.equal(await editor.field.locator('li').count(), 2);
      await editor.press('Escape');
      await editor.page.getByText('No edit is open').waitFor();
    }
  );

  check('Backspace at the start of a block leaves it', {}, async (editor) => {
    for (const kind of ['ol', 'ul', 'quote', 'code']) {
      await editor.fill([[kind, ...THREE]], [0, 0, 0], 0);
      await editor.press('Backspace');
      await editor.has([
        ['p', 'one'],
        [kind, 'two', 'three'],
      ]);
      await editor.fill([[kind, 'one', '']]);
      await editor.press('Backspace');
      await editor.has([
        [kind, 'one'],
        ['p', ''],
      ]);
      // Within a line it deletes, as anywhere.
      await editor.fill([[kind, 'one', 'two']]);
      await editor.press('Backspace');
      await editor.has([[kind, 'one', 'tw']]);
    }
    await editor.fill([['h2', 'Title']], [0, 0], 0);
    await editor.press('Backspace');
    await editor.has([['p', 'Title']]);
    await editor.press('Backspace');
    await editor.has([['p', 'Title']]);
  });

  check('keys that delete', {}, async (editor) => {
    const lines = [
      ['p', 'one'],
      ['p', 'two words'],
    ];
    const after = async (key, path, offset) => {
      await editor.fill(lines, path, offset);
      await editor.press(key);
      await editor.drawn();
      return editor.holds();
    };
    assert.deepEqual(await after('Backspace', [1, 0], 0), [['p', 'onetwo words']]);
    assert.deepEqual(await after('Delete', [0, 0], 3), [['p', 'onetwo words']]);
    assert.deepEqual(await after('Delete', [0, 0], 0), [
      ['p', 'ne'],
      ['p', 'two words'],
    ]);
    assert.deepEqual(await after('Control+Backspace', [1, 0], 9), [
      ['p', 'one'],
      ['p', 'two '],
    ]);
    assert.deepEqual(await after('Control+Delete', [1, 0], 0), [
      ['p', 'one'],
      ['p', ' words'],
    ]);
    // Selected words go at once, over lines too.
    await editor.fill(lines);
    await editor.press('Control+a', 'Backspace');
    await editor.has([['p', '']]);
  });

  check(
    'lines that are joined or cut lose no word, and one undo parts them',
    {},
    async (editor) => {
      const undone = async (blocks, joined, how) => {
        await editor.has(joined, how);
        await editor.press('Control+z');
        await editor.has(blocks, `${how}, taken back`);
      };
      for (const kind of ['ol', 'ul', 'quote', 'code']) {
        const lines = [[kind, ...THREE]];
        const joined = [[kind, 'onetwo', 'three']];
        await editor.fill(lines, [0, 1, 0], 0);
        await editor.press('Backspace');
        assert.deepEqual(await editor.caret(), [0, 0, 0, 3]);
        await undone(lines, joined, `Backspace in ${kind}`);
        await editor.fill(lines, [0, 0, 0], 3);
        await editor.press('Delete');
        await undone(lines, joined, `Delete in ${kind}`);
        for (const key of ['Backspace', 'Delete']) {
          await editor.fill(lines);
          const from = { path: [0, 0, 0], offset: 1 };
          await editor.call('select', from, { path: [0, 2, 0], offset: 2 });
          await editor.drawn();
          await editor.press(key);
          await undone(lines, [[kind, 'oree']], `${key} over the lines of ${kind}`);
        }
      }
      for (const kind of ['h1', 'ol', 'ul', 'quote', 'code']) {
        const lines = [
          [kind, 'one'],
          ['p', 'two'],
        ];
        await editor.fill(lines, [1, 0], 0);
        await editor.press('Backspace');
        await undone(lines, [[kind, 'onetwo']], `Backspace after ${kind}`);
        await editor.fill(lines, kind === 'h1' ? [0, 0] : [0, 0, 0], 3);
        await editor.press('Delete');
        await undone(lines, [[kind, 'onetwo']], `Delete at the end of ${kind}`);
      }
    }
  );

  check('one press deletes an emoji, and the caret stays beside it', {}, async (editor) => {
    for (const [key, shortcode] of [
      ['🌱', 'seedling'],
      ['mxc://example.org/hallwave', 'hallwave'],
    ]) {
      await editor.fill([['p', 'ab']], [0, 0], 1);
      await editor.call('insertEmoji', key, shortcode);
      await editor.press('ArrowRight');
      await editor.type('c');
      await editor.has([['p', `a[emoji ${key}]cb`]]);
      await editor.press('Backspace', 'Backspace');
      await editor.has([['p', 'ab']]);
      await editor.type('d');
      await editor.has([['p', 'adb']]);
      await editor.focused();
    }
  });

  check('the word keys go on from an emoji', {}, async (editor) => {
    for (const line of ['ab[emoji 🌱]cd', 'ab [emoji 🌱] cd']) {
      await editor.fill([['p', line]], [0, 1, 0], 0);
      await editor.press('Control+ArrowRight');
      // Right behind it, or a word further: that is the browser's to say.
      const { anchor } = await editor.call('selection');
      assert.deepEqual(anchor.path, [0, 2], line);
    }
  });

  check('what is written with the caret on a piece stands before it', {}, async (editor) => {
    for (const piece of [
      '[emoji 🌱]',
      '[emoji mxc://example.org/hallwave]',
      '[mention @ada:example.org]',
    ]) {
      const cd = `${piece}cd`;
      /** @type {[string, () => Promise<unknown>, string[][]][]} */
      const ways = [
        ['a letter', () => editor.press('q'), [['p', `abq${cd}`]]],
        ['a word', () => editor.type('so it'), [['p', `abso it${cd}`]]],
        // In Firefox this is a composed word.
        ['text without a key', () => editor.page.keyboard.insertText('é'), [['p', `abé${cd}`]]],
        [
          'pasted words',
          () => paste(editor, { 'text/plain': 'one two' }),
          [['p', `abone two${cd}`]],
        ],
        [
          'pasted lines',
          () => paste(editor, { 'text/plain': 'one\ntwo' }),
          [
            ['p', 'abone'],
            ['p', `two${cd}`],
          ],
        ],
        ['an emoji', () => editor.call('insertEmoji', '🙂', 'smile'), [['p', `ab[emoji 🙂]${cd}`]]],
        [
          'a new line',
          () => editor.press('Shift+Enter'),
          [
            ['p', 'ab'],
            ['p', cd],
          ],
        ],
        // The piece itself is what the caret is on.
        ['Backspace', () => editor.press('Backspace'), [['p', 'abcd']]],
        ['Delete', () => editor.press('Delete'), [['p', 'abcd']]],
      ];
      for (const [what, write, after] of ways) {
        for (const [from, arrow] of [
          [[0, 2], 'ArrowLeft'],
          [[0, 0], 'ArrowRight'],
        ]) {
          await editor.fill([['p', `ab${cd}`]], from, from[1] === 0 ? 2 : 0);
          await editor.press(arrow);
          await eventually(() => editor.caret(), [0, 1, 0, 0], 'the caret is on the piece');
          await write();
          await editor.has(after, `${what} at ${piece} after ${arrow}`);
        }
      }
    }
    // Before a command, words would make a message of it: they stand behind it.
    await editor.fill([['p', '']]);
    await editor.type('/noti');
    await editor.offers('Commands');
    await editor.press('Tab');
    await editor.has([['p', '[command notice] ']]);
    await editor.press('Home', 'ArrowRight');
    await editor.type('so');
    await editor.has([['p', '[command notice]so ']]);
    // A format chosen there is for what is written next.
    await editor.fill([['p', 'ab[emoji 🌱]cd']], [0, 2], 0);
    await editor.press('ArrowLeft', 'Control+b');
    await editor.type('so');
    await editor.press('End', 'Enter');
    const [message] = await editor.sent(1);
    assert.equal(message.formatted_body, 'ab<strong>so</strong>🌱cd');
  });

  check(
    'a composed word stands before the piece the caret is on',
    { chromium: 'its composition' },
    async (editor) => {
      const cdp = await editor.context.newCDPSession(editor.page);
      const compose = (text) =>
        cdp.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      for (const piece of ['[emoji 🌱]', '[mention @ada:example.org]']) {
        await editor.fill([['p', `ab${piece}cd`]], [0, 2], 0);
        await editor.press('ArrowLeft');
        await compose('に');
        await compose('にほ');
        await cdp.send('Input.insertText', { text: '日本' });
        await editor.has([['p', `ab日本${piece}cd`]]);
        await editor.type('x');
        await editor.has([['p', `ab日本x${piece}cd`]]);
        assert.equal(await editor.field.innerText().then((text) => text.includes('に')), false);
      }
    }
  );

  check('Backspace behind a piece deletes the piece in every kind of line', {}, async (editor) => {
    const pieces = [
      '[emoji 🌱]',
      '[emoji mxc://example.org/hallwave]',
      '[mention @ada:example.org]',
    ];
    for (const piece of pieces) {
      for (const kind of ['p', 'h2', 'ol', 'ul', 'quote']) {
        const single = kind === 'p' || kind === 'h2';
        for (const at of single ? [0] : [0, 1, 2]) {
          const lines = single ? ['one'] : [...THREE];
          const without = [[kind, ...lines]];
          lines[at] += piece;
          const withPiece = [[kind, ...lines]];
          await editor.fill(withPiece, single ? [0, 2] : [0, at, 2], 0);
          await editor.press('Backspace');
          await editor.has(without, `${piece} at the end of line ${at} of ${kind}`);
          await editor.press('Control+z');
          await editor.has(withPiece, 'one undo brings the piece back');
        }
      }
    }
  });

  // Playwright's WebKit is Safari on a Mac to the editor, by its user agent,
  // and there it is worked with a Mac's keys.
  const mac = process.env.TEXT_EDITOR_TEST_BROWSER === 'webkit';
  const mod = mac ? 'Meta' : 'Control';
  check(
    'Ctrl+Z takes back, Ctrl+Y and Ctrl+Shift+Z do again',
    mac ? { platform: 'MacIntel' } : {},
    async (editor) => {
      await editor.fill([['p', 'one']]);
      await editor.press(`${mod}+7`);
      await editor.has([['ol', 'one']]);
      await editor.press(`${mod}+z`);
      await editor.has([['p', 'one']]);
      if (!mac) {
        await editor.press('Control+y');
        await editor.has([['ol', 'one']]);
        await editor.press('Control+z');
        await editor.has([['p', 'one']]);
      }
      await editor.press(`${mod}+Shift+z`);
      await editor.has([['ol', 'one']]);
      // What was sent does not come back.
      await editor.press('Enter');
      await editor.sent(1);
      await editor.press(`${mod}+z`);
      await editor.has([['p', '']]);
    }
  );

  check('a key that selects is kept when the box is drawn again just then', {}, async (editor) => {
    /**
     * Presses a key, and has the box drawn again once the browser moved the
     * caret and before it says so, as anything new in the room may do.
     */
    const pressWhileDrawn = async (key) => {
      await editor.page.evaluate(() => {
        window.addEventListener(
          'selectionchange',
          () => document.querySelector('[aria-label="Formatting"]').click(),
          { capture: true, once: true }
        );
      });
      await editor.press(key);
    };
    await editor.fill([['p', 'Half a sentence']]);
    await pressWhileDrawn('Control+a');
    await editor.type('A whole one');
    await editor.has([['p', 'A whole one']], 'what was selected is written over');
    // Nor is what was selected before taken for what is selected now.
    await editor.press('Control+a');
    await editor.drawn();
    await pressWhileDrawn('ArrowRight');
    await editor.type(', and more');
    await editor.has([['p', 'A whole one, and more']], 'what was let go of stays');
    // Where the caret was put, one goes on writing.
    await pressWhileDrawn('Home');
    await editor.type('So: ');
    await editor.has([['p', 'So: A whole one, and more']], 'the caret at the start');
  });

  check('keys in quick succession each act on what the last one selected', {}, async (editor) => {
    await editor.fill([['p', 'one two']]);
    await editor.press('Control+a', 'ArrowRight');
    await editor.type('!');
    await editor.has([['p', 'one two!']], 'nothing is written over');
    await editor.press('Control+a', 'ArrowLeft');
    await editor.type('zero ');
    await editor.has([['p', 'zero one two!']], 'nor at the start');
    // By letters: the browsers do not agree on whether a word ends before the sign.
    await editor.press('End', ...Array(4).fill('Shift+ArrowLeft'), 'Control+b');
    await editor.press('End', 'Enter');
    const [message] = await editor.sent(1);
    assert.equal(message.formatted_body, 'zero one <strong>two!</strong>');
  });

  /**
   * Presses keys as a text expander does: each is sent before the box answered
   * the one before. `text:…` is text that comes without a key.
   */
  const pressTogether = (editor, ...keys) =>
    Promise.all(
      keys.flatMap((key) => {
        if (key.startsWith('text:')) return editor.page.keyboard.insertText(key.slice(5));
        const held = key.split('+');
        return [
          ...held.map((one) => editor.page.keyboard.down(one)),
          ...held.reverse().map((one) => editor.page.keyboard.up(one)),
        ];
      })
    );

  check('keys without any pause each act on what the last one left', {}, async (editor) => {
    const two = [
      ['p', 'one two'],
      ['p', 'three four'],
    ];
    for (const [before, keys, after] of [
      [
        two,
        ['ArrowLeft', 'Shift+Home', 'Delete'],
        [
          ['p', 'one two'],
          ['p', 'r'],
        ],
      ],
      [
        two,
        ['Backspace', 'Backspace', 'ArrowUp', 'End', 'x', 'Delete'],
        [['p', 'one twoxthree fo']],
      ],
      [
        [['quote', 'alpha beta', 'gamma']],
        ['Home', 'ArrowUp', 'ArrowLeft', 'x', 'Delete', 'Shift+End', 'Shift+Home'],
        [['quote', 'xlpha beta', 'gamma']],
      ],
      [[['p', '']], ['a', 'Control+a', 'Delete', 'b', 'Home', 'c'], [['p', 'cb']]],
      [
        [['p', 'ab [emoji 🌱]']],
        ['Backspace', 'x', 'ArrowLeft', 'ArrowLeft', 'Backspace', 'y'],
        [['p', 'ay x']],
      ],
      [
        [['p', 'one']],
        ['Shift+ArrowLeft', 'Shift+ArrowLeft', 'x', 'Shift+Home', 'Control+b', 'ArrowRight', 'y'],
        [['p', 'oxy']],
      ],
    ]) {
      // Now and then the browser draws between two keys all the same.
      for (let round = 0; round < 4; round += 1) {
        await editor.fill(before);
        // The box is at rest: it was told where the caret is.
        await editor.page.waitForTimeout(160);
        await pressTogether(editor, ...keys);
        await editor.has(after, `${keys.join(' ')} in ${JSON.stringify(before)}`);
        await editor.drawn();
      }
    }
  });

  check('text without a key goes over what was selected just before', {}, async (editor) => {
    // Dictation and the emoji window of a system write so. Firefox composes it.
    for (let round = 0; round < 3; round += 1) {
      await editor.fill([['p', 'ab [emoji 🌱] cd']]);
      // Playwright's WebKit takes text by another way than keys, and does not
      // wait there for the keys before it.
      await pressTogether(editor, 'Backspace', 'Shift+Home', ...(mac ? [] : ['text:é']));
      if (mac) await editor.page.keyboard.insertText('é');
      await editor.has([['p', 'é']]);
      await editor.drawn();
      await editor.focused();
    }
  });

  check('a word is corrected where it stands, not where the caret is', {}, async (editor) => {
    // As a spelling suggestion or an on-screen keyboard does it.
    const correct = (caret) =>
      editor.field.evaluate((field, offset) => {
        const text = document.createTreeWalker(field, NodeFilter.SHOW_TEXT).nextNode();
        if (offset !== null) getSelection().collapse(text, offset);
        const word = { startContainer: text, startOffset: 0, endContainer: text, endOffset: 3 };
        field.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertReplacementText',
            data: 'the',
            targetRanges: [new StaticRange(word)],
          })
        );
      }, caret);
    // With the caret at rest at the end, and just put behind the word.
    for (const caret of [null, 3]) {
      await editor.fill([['p', 'teh cat']]);
      await editor.page.waitForTimeout(160);
      await correct(caret);
      await editor.has([['p', 'the cat']], `the caret at ${caret ?? 'the end'}`);
    }
  });

  check('what the system corrects while one types is taken over', {}, async (editor) => {
    /**
     * Plays the events of a system that puts curly quotes and dashes, as macOS
     * does: the browser has put the next letter on the page, and corrects the
     * characters from `start` to `end` of the text before it tells so
     * (`between`), after it (`after`), or without telling beforehand (`untold`).
     */
    const correct = (when, start, end, text) =>
      editor.field.evaluate(
        (field, [order, from, to, instead]) => {
          const selection = getSelection();
          const node = /** @type {Text} */ (selection.anchorNode);
          const caretAtEnd = () => selection.collapse(node, node.data.length);
          const tell = (type, inputType, data, ...range) =>
            field.dispatchEvent(
              new InputEvent(type, {
                bubbles: true,
                cancelable: type === 'beforeinput',
                inputType,
                data,
                targetRanges: range.length
                  ? [
                      new StaticRange({
                        startContainer: node,
                        startOffset: range[0],
                        endContainer: node,
                        endOffset: range[1],
                      }),
                    ]
                  : [],
              })
            );
          const correctIt = () => {
            const told = order !== 'untold';
            if (told && !tell('beforeinput', 'insertReplacementText', instead, from, to)) return;
            node.replaceData(from, to - from, instead);
            caretAtEnd();
            if (told) tell('input', 'insertReplacementText', instead);
          };
          const { length } = node.data;
          if (tell('beforeinput', 'insertText', 'h', length, length)) {
            node.insertData(length, 'h');
            caretAtEnd();
          }
          if (order !== 'after') correctIt();
          tell('input', 'insertText', 'h');
          if (order === 'after') correctIt();
        },
        [when, start, end, text]
      );
    for (const when of ['between', 'after', 'untold']) {
      for (const [before, start, end, text, after] of [
        ['say "', 4, 5, '“', 'say “hi now'],
        ['so--', 2, 4, '—', 'so—hi now'],
      ]) {
        await editor.fill([['p', '']]);
        await editor.type(before);
        await editor.has([['p', before]]);
        await editor.page.waitForTimeout(160);
        await correct(when, start, end, text);
        await editor.type('i now');
        await editor.has([['p', after]], `${before} corrected ${when}`);
        assert.equal(await editor.field.innerText(), after);
        await editor.press('Home');
        await editor.type('x');
        await editor.has([['p', `x${after}`]], 'the box takes more');
      }
    }
  });

  check('a caret miscounted after a correction does not count', {}, async (editor) => {
    // After its correction, WebKit on macOS counts the letters from the start of
    // the line to put the caret back, and is one off with an emoji among them.
    await editor.fill([['p', 'ab [emoji 🌱] cd']], [0, 2], 1);
    await editor.type('"');
    await editor.has([['p', 'ab [emoji 🌱] "cd']]);
    await editor.page.waitForTimeout(160);
    await editor.field.evaluate(async (field) => {
      const selection = getSelection();
      const text = () => /** @type {Text} */ (selection.anchorNode);
      const tell = (type, inputType, data, from, to) => {
        const range = { startContainer: text(), startOffset: from };
        return field.dispatchEvent(
          new InputEvent(type, {
            bubbles: true,
            cancelable: type === 'beforeinput',
            inputType,
            data,
            targetRanges: [new StaticRange({ ...range, endContainer: text(), endOffset: to })],
          })
        );
      };
      if (tell('beforeinput', 'insertText', 'h', 2, 2)) {
        text().insertData(2, 'h');
        selection.collapse(text(), 3);
      }
      if (tell('beforeinput', 'insertReplacementText', '“', 1, 2)) throw new Error('not taken');
      // The editor draws before the browser goes on.
      await new Promise((resolve) => {
        setTimeout(resolve, 60);
      });
      selection.collapse(text(), 4);
      tell('input', 'insertText', 'h', 3, 3);
    });
    await editor.type('i” ');
    await editor.has([['p', 'ab [emoji 🌱] “hi” cd']]);
  });

  check('a caret beyond the text comes back to its end', {}, async (editor) => {
    await editor.fill([['p', 'one']]);
    await editor.call('select', { path: [0, 0], offset: 9 }, { path: [0, 0], offset: 9 });
    await editor.drawn();
    await editor.type(' two');
    await editor.has([['p', 'one two']]);
  });

  check('Tab leaves the box when nothing is suggested', {}, async (editor) => {
    await editor.fill([['ul', 'one']]);
    await editor.press('Tab');
    assert.equal(await editor.hasFocus(), false);
    await editor.has([['ul', 'one']]);
    await editor.press('Shift+Tab');
    await editor.focused();
  });

  check('pasted words come as lines, without their looks', {}, async (editor) => {
    await editor.fill([['p', '()']], [0, 0], 1);
    await paste(editor, { 'text/plain': 'one\r\ntwo\nthree', 'text/html': '<b>one</b>' });
    await editor.has([
      ['p', '(one'],
      ['p', 'two'],
      ['p', 'three)'],
    ]);
    assert.equal(await editor.field.locator('strong').count(), 0);
    // In a list each line is an item of its own.
    await editor.fill([['ul', 'a']]);
    await paste(editor, { 'text/plain': 'b\nc' });
    await editor.has([['ul', 'ab', 'c']]);
  });

  check('what another editor put on the clipboard comes as plain lines', {}, async (editor) => {
    const line = (type, ...children) => ({ type, children });
    for (const nodes of [
      [line('line', { text: 'one' }), line('line', { text: 'two' })],
      [line('paragraph', { text: 'one', color: 'red' })],
      // It has the name of an emoji of ours, and nothing that could be drawn.
      [line('paragraph', { text: '' }, line('emoticon', { text: '' }), { text: '' })],
      [line('paragraph', { text: '' }, line('mention', { text: '' }), { text: '' })],
    ]) {
      const packed = Buffer.from(encodeURIComponent(JSON.stringify(nodes))).toString('base64');
      for (const data of [
        { 'application/x-slate-fragment': packed },
        { 'text/html': `<b data-slate-fragment="${packed}">one</b>` },
      ]) {
        await editor.fill([['p', 'Hi ']]);
        await paste(editor, { ...data, 'text/plain': 'one\ntwo' });
        await editor.has([
          ['p', 'Hi one'],
          ['p', 'two'],
        ]);
      }
    }
    // One that cannot even be read.
    for (const packed of ['%', Buffer.from('[{').toString('base64')]) {
      await editor.fill([['p', 'Hi ']]);
      await paste(editor, { 'application/x-slate-fragment': packed, 'text/plain': 'one\ntwo' });
      await editor.has([
        ['p', 'Hi one'],
        ['p', 'two'],
      ]);
    }
    await editor.press('Enter');
    assert.equal((await editor.sent(1))[0].body, 'Hi one\ntwo');
  });

  check(
    'lines of several kinds in one block keep their formats when pasted',
    {},
    async (editor) => {
      const line = (type, ...children) => ({ type, children });
      const bold = { text: 'one', bold: true };
      const seedling = {
        type: 'emoticon',
        key: '🌱',
        shortcode: 'seedling',
        children: [{ text: '' }],
      };
      for (const nodes of [
        [line('code-block', line('code-line', bold, seedling, { text: '' }))],
        [
          line(
            'unordered-list',
            line('list-item', bold),
            line('paragraph', { text: '' }, seedling)
          ),
        ],
        [line('block-quote', line('quote-line', bold), line('paragraph', { text: '' }, seedling))],
      ]) {
        const packed = Buffer.from(encodeURIComponent(JSON.stringify(nodes))).toString('base64');
        await editor.fill([['p', 'Hi ']]);
        await paste(editor, { 'application/x-slate-fragment': packed, 'text/plain': 'plain' });
        await editor.drawn();
        const held = JSON.stringify(await editor.call('children'));
        assert.match(held, /"bold":true/, nodes[0].type);
        assert.match(held, /"shortcode":"seedling"/, nodes[0].type);
      }
    }
  );

  check('words dropped on the box stand where they were let go', {}, async (editor) => {
    await editor.fill([['p', 'one two']]);
    await editor.field.evaluate((element) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', 'zero ');
      const { left, top } = element.querySelector('[data-slate-string]').getBoundingClientRect();
      const how = {
        bubbles: true,
        cancelable: true,
        dataTransfer,
        clientX: left + 1,
        clientY: top + 8,
      };
      element.dispatchEvent(new DragEvent('dragover', how));
      element.dispatchEvent(new DragEvent('drop', how));
    });
    await editor.has([['p', 'zero one two']]);
  });

  check('Enter with other keys held does nothing', {}, async (editor) => {
    await editor.fill([['p', 'one']]);
    for (const keys of ['Alt+Enter', 'Control+Shift+Enter']) {
      await editor.press(keys);
      await editor.drawn();
      await editor.has([['p', 'one']], keys);
      await editor.sent(0);
    }
  });

  check('a stored draft of every kind opens and goes out as it was', {}, async (editor) => {
    const word = (text, ...marks) => ({
      text,
      ...Object.fromEntries(marks.map((mark) => [mark, true])),
    });
    const piece = (type, fields) => ({ type, ...fields, children: [{ text: '' }] });
    const block = (type, line, ...texts) => ({
      type,
      children: texts.map((text) => ({ type: line, children: [{ text }] })),
    });
    const FORMATS = ['bold', 'italic', 'underline', 'strikeThrough', 'code', 'spoiler'];
    const draft = [
      {
        type: 'paragraph',
        children: [
          word('plain '),
          ...FORMATS.flatMap((mark) => [word(mark, mark), word(' ')]),
          { ...word('why', 'spoiler'), spoilerReason: 'the end' },
        ],
      },
      { type: 'heading', level: 2, children: [word('Title')] },
      {
        type: 'paragraph',
        children: [
          word(''),
          piece('mention', { id: '@ada:example.org', name: '@Ada Quill', highlight: false }),
          word(' '),
          piece('mention', {
            id: '!attic:example.org',
            eventId: '$said',
            viaServers: ['example.org', 'example.net'],
            name: '#Attic',
            highlight: true,
          }),
          word(' '),
          piece('emoticon', { key: '🌱', shortcode: 'seedling' }),
          word(' '),
          piece('emoticon', { key: 'mxc://example.org/hallwave', shortcode: 'hallwave' }),
          word(''),
        ],
      },
      block('block-quote', 'quote-line', 'said', 'so'),
      block('code-block', 'code-line', 'let a;', '  a = 1;'),
      block('ordered-list', 'list-item', 'first', 'second'),
      block('unordered-list', 'list-item', 'this', 'that'),
      { type: 'paragraph', children: [word('')] },
      { type: 'paragraph', children: [word('The end')] },
    ];
    await openDraft(editor, draft);
    await eventually(() => editor.call('children'), draft, 'the box holds the draft');
    // It is written down as it was found when the page goes.
    const stored = await editor.page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
      return Object.entries(localStorage).filter(([key]) => key.startsWith('dirac.draft.text:'));
    });
    assert.equal(stored.length, 1);
    assert.deepEqual(JSON.parse(stored[0][1]), draft);
    await editor.button('Send').click();
    const [message] = await editor.sent(1);
    assert.equal(
      message.formatted_body,
      'plain <strong>bold</strong> <i>italic</i> <u>underline</u> <s>strikeThrough</s> ' +
        '<code>code</code> <span data-mx-spoiler>spoiler</span> ' +
        '<span data-mx-spoiler="the end">why</span><br/><h2>Title</h2>' +
        '<a href="https://matrix.to/#/@ada:example.org">@Ada Quill</a> ' +
        '<a href="https://matrix.to/#/!attic:example.org/$said?via=example.org&via=example.net">' +
        '#Attic</a> 🌱 <img data-mx-emoticon src="mxc://example.org/hallwave" ' +
        'alt="hallwave" title="hallwave" height="32" /><br/>' +
        '<blockquote>said<br/>so<br/></blockquote><pre><code>let a;\n  a = 1;\n</code></pre>' +
        '<ol><li><p>first</p></li><li><p>second</p></li></ol>' +
        '<ul><li><p>this</p></li><li><p>that</p></li></ul><br/>The end'
    );
    assert.deepEqual(message['m.mentions'], { user_ids: ['@ada:example.org'] });
  });

  check('a copy has a line for each line in plain text, and says its emoji', {}, async (editor) => {
    const ends = ([first, last]) => [
      { path: first, offset: 0 },
      { path: last, offset: 3 },
    ];
    for (const [blocks, from, to, text] of [
      [[['ul', ...THREE]], [0, 0, 0], [0, 1, 0], 'one\ntwo\n'],
      [[['ol', 'one', 'two']], [0, 0, 0], [0, 1, 0], 'one\ntwo\n'],
      [[['quote', 'one', 'two']], [0, 0, 0], [0, 1, 0], 'one\ntwo\n'],
      [
        [
          ['p', 'So:'],
          ['ul', 'one', 'two'],
          ['p', 'end'],
        ],
        [0, 0],
        [2, 0],
        'So:\none\ntwo\n\nend\n',
      ],
      // A part of a line goes into the line it is pasted in.
      [[['ul', 'one', 'two']], [0, 1, 0], [0, 1, 0], 'two'],
      [
        [['p', 'a [emoji 🌱] [emoji mxc://example.org/hallwave] [mention @ada:example.org] end']],
        [0, 0],
        [0, 6],
        'a 🌱 :emoji: @ada:example.org en',
      ],
    ]) {
      await editor.fill(blocks);
      await editor.call('select', ...ends([from, to]));
      await editor.drawn();
      assert.equal((await copy(editor))['text/plain'], text);
    }
  });

  check('format keys go by their place where a layout has other letters', {}, async (editor) => {
    const press = (key, code) => dispatch(editor, 'keydown', { key, code, ctrlKey: true });
    await editor.fill([['p', 'one']]);
    for (const [key, code, mark] of [
      ['и', 'KeyB', 'bold'],
      ['β', 'KeyB', 'bold'],
      ['х', 'BracketLeft', 'code'],
      ['р', 'KeyH', 'spoiler'],
    ]) {
      assert.equal(await press(key, code), false, `${key} is kept from the browser`);
      assert.deepEqual(await editor.call('marks'), [mark]);
      await press(key, code);
      assert.deepEqual(await editor.call('marks'), []);
    }
    for (const [key, code, kind] of [
      ['è', 'Digit7', 'ol'],
      ['_', 'Digit8', 'ul'],
      ['ä', 'Quote', 'quote'],
      ['ж', 'Semicolon', 'code'],
    ]) {
      await press(key, code);
      await editor.has([[kind, 'one']]);
    }
    // A Latin letter is that letter, wherever its key is: this one cuts.
    await editor.fill([['p', 'one']]);
    assert.equal(await press('x', 'KeyB'), true);
    assert.deepEqual(await editor.call('marks'), []);
  });

  check('an old draft with nodes that lack something never blanks the box', {}, async (editor) => {
    const none = [{ text: '' }];
    const line = (...children) => ({ type: 'paragraph', children });
    for (const [node, shown] of [
      [{ type: 'emoticon', children: none }, ''],
      [{ type: 'emoticon', shortcode: 'wave', children: none }, ':wave:'],
      [{ type: 'mention', children: none }, ''],
      [{ type: 'mention', id: '@ada:example.org', children: none }, '@ada:example.org'],
      [{ type: 'command', children: none }, ''],
      [{ type: 'strange', children: [{ text: 'odd' }] }, 'odd'],
    ]) {
      await openDraft(editor, [line({ text: 'before ' }, node, { text: ' after' })]);
      const seen = async () =>
        (await editor.field.innerText()).replace(/[\u200b\ufeff\n]/g, '').replace(/\s+/g, ' ');
      await eventually(seen, `before ${shown} after`.replace(/\s+/g, ' '), JSON.stringify(node));
      await editor.field.click();
      await editor.press('End');
      await editor.type('!');
      await eventually(seen, `before ${shown} after!`.replace(/\s+/g, ' '));
    }
    for (const node of [
      { type: 'strange', children: [{ text: 'odd' }] },
      { type: 'strange', children: [{ type: 'stranger', children: [{ text: 'odd' }] }] },
      { type: 'heading', level: 9, children: [{ text: 'odd' }] },
      { type: 'heading', children: [{ text: 'odd' }] },
      { children: [{ text: 'odd' }] },
    ]) {
      await openDraft(editor, [node, line({ text: 'after' })]);
      await editor.field.getByText('odd', { exact: true }).waitFor();
      await editor.field.getByText('after', { exact: true }).waitFor();
    }
  });

  check('a mention copied from the box is pasted as a mention', {}, async (editor) => {
    await editor.field.click();
    await editor.type('@bram');
    await editor.offers('Mentions');
    await editor.press('Tab');
    await editor.has([['p', '[mention @bram:example.org] ']]);
    await editor.field.evaluate((field) => getSelection().selectAllChildren(field));
    await editor.page.waitForTimeout(200);
    const data = await copy(editor);
    assert.match(data['text/plain'], /@Bram Tenfold/);
    await editor.press('ArrowRight');
    await paste(editor, data);
    await editor.has([['p', '[mention @bram:example.org] [mention @bram:example.org] ']]);
  });

  check(
    'an input method keeps its keys until it is done',
    { chromium: 'an input method' },
    async (editor) => {
      const cdp = await editor.context.newCDPSession(editor.page);
      const compose = (text) =>
        cdp.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await editor.field.click();
      await compose('に');
      await compose('にほん');
      // Enter takes a candidate, Escape gives it up, and Ctrl+B is not ours.
      for (const press of [
        { key: 'Enter', keyCode: 13, isComposing: true },
        { key: 'Enter', keyCode: 229 },
        { key: 'Process', keyCode: 229 },
        { key: 'Escape', keyCode: 27, isComposing: true },
        { key: 'b', keyCode: 66, ctrlKey: true, isComposing: true },
      ]) {
        assert.equal(await dispatch(editor, 'keydown', press), true, press.key);
      }
      assert.deepEqual(await editor.call('marks'), []);
      await editor.sent(0);
      await cdp.send('Input.insertText', { text: '日本' });
      await editor.has([['p', '日本']]);
      await editor.press('Enter');
      assert.equal((await editor.sent(1))[0].body, '日本');
      await cdp.detach();
    }
  );

  check('an on-screen keyboard brings the suggestions too', { device: 'phone' }, async (editor) => {
    // Android's keyboards name no key: every press is 229 and "Unidentified".
    await editor.field.tap();
    await editor.page.keyboard.insertText('Hi @ad');
    await dispatch(editor, 'keydown', { key: 'Unidentified', keyCode: 229 });
    await dispatch(editor, 'keyup', { key: 'Unidentified', keyCode: 229 });
    await editor.offers('Mentions');
    await editor.menu.getByRole('button', { name: /Ada Quill/ }).tap();
    await editor.has([['p', 'Hi [mention @ada:example.org] ']]);
    await editor.focused();
    await editor.page.keyboard.insertText('there');
    await editor.has([['p', 'Hi [mention @ada:example.org] there']]);
  });

  check(
    'an on-screen keyboard’s Enter sends as a key does',
    { device: 'phone' },
    async (editor) => {
      await editor.field.tap();
      await editor.page.keyboard.insertText('Hello');
      // As part of a word being written it is the keyboard's own.
      await dispatch(editor, 'keydown', { key: 'Enter', keyCode: 229 });
      await editor.sent(0);
      await editor.press('Enter');
      assert.equal((await editor.sent(1))[0].body, 'Hello');
      await editor.focused();
    }
  );

  check(
    'on a Mac and an iPad the keys take Command, not Control',
    { platform: 'MacIntel' },
    async (editor) => {
      await editor.fill([['p', 'one']]);
      await editor.press('Meta+b');
      assert.deepEqual(await editor.call('marks'), ['bold']);
      await editor.press('Control+i');
      assert.deepEqual(await editor.call('marks'), ['bold']);
      await editor.press('Meta+Enter');
      await editor.sent(1);
    }
  );

  check('a box that is read only takes nothing', { view: 'plain' }, async (editor) => {
    await editor.fill([['p', 'one']]);
    await editor.page.evaluate(() => window.setReadOnly(true));
    await eventually(
      () => editor.field.getAttribute('contenteditable'),
      'false',
      'the box is read only'
    );
    await editor.field.click();
    await editor.type('two');
    await editor.has([['p', 'one']]);
    await editor.page.evaluate(() => window.setReadOnly(false));
    await eventually(() => editor.field.getAttribute('contenteditable'), 'true');
    await editor.fill([['p', 'one']]);
    await editor.type('two');
    await editor.has([['p', 'onetwo']]);
  });

  check('the placeholder stands in an empty box only', {}, async (editor) => {
    const placeholder = editor.field.getByText('Send a message...', { exact: true });
    assert.equal(await editor.field.getAttribute('aria-label'), 'Send a message...');
    // It is drawn a moment after the box.
    await eventually(() => placeholder.count(), 1);
    await editor.field.click();
    await editor.type('a');
    await eventually(() => placeholder.count(), 0);
    await editor.press('Backspace');
    await eventually(() => placeholder.count(), 1);
    // A second empty line is something written.
    await editor.press('Shift+Enter');
    await eventually(() => placeholder.count(), 0);
  });

  check(
    'a new scope starts with an empty box, the same one keeps it',
    { view: 'scopes' },
    async (editor) => {
      const says = () => editor.page.evaluate(() => window.scopeSays());
      const turnTo = (scope) => editor.page.evaluate((value) => window.setScope(value), scope);
      await editor.field.click();
      await editor.type('one');
      await eventually(says, { made: 1, holds: [['p', 'one']] });
      await turnTo('one');
      await eventually(says, { made: 1, holds: [['p', 'one']] });
      await turnTo('two');
      await eventually(says, { made: 2, holds: [['p', '']] });
      // Going back is a new start too: the box keeps nothing by itself.
      await turnTo('one');
      await eventually(says, { made: 3, holds: [['p', '']] });
    }
  );

  for (const threshold of [500, 50]) {
    check(
      `a press belongs to an input method for ${threshold} ms after its word`,
      { view: 'composing', threshold: threshold === 50 },
      async (editor) => {
        const field = editor.page.getByRole('textbox', { name: 'Composing' });
        await field.focus();
        const said = (init, wait = 0) =>
          field.evaluate(async (element, [fields, ms]) => {
            if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
            element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...fields }));
            return window.composingSaid.at(-1);
          }, /** @type {const} */ ([init, wait]));
        assert.equal(await said({ key: 'Enter', keyCode: 13 }), false);
        assert.equal(await said({ key: 'Enter', keyCode: 13, isComposing: true }), true);
        // Without a word before it, the code of an input method says nothing.
        assert.equal(await said({ key: 'Enter', keyCode: 229 }), false);
        await field.evaluate((element) => {
          element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        });
        if (threshold === 500) {
          await editor.drawn();
          assert.equal(await said({ key: 'Enter', keyCode: 229 }), true, 'right after the word');
        }
        assert.equal(await said({ key: 'Enter', keyCode: 13 }), false, 'another key');
        assert.equal(await said({ key: 'Enter', keyCode: 229 }, threshold + 50), false, 'later');
      }
    );
  }

  check(
    'an edit and the draft it made room for each keep their own kinds of lines',
    { device: 'phone' },
    async (editor) => {
      const kinds = [
        [[['p', 'plain']], '<p>plain</p>'],
        [
          [
            ['p', 'plain'],
            ['p', 'and more'],
          ],
          '<p>plain</p><p>and more</p>',
        ],
        [[['h2', 'title']], '<h2>title</h2>'],
        [[['ul', 'one', 'two']], '<ul><li>one</li><li>two</li></ul>'],
        [[['ol', 'one', 'two']], '<ol><li>one</li><li>two</li></ol>'],
        [[['quote', 'said']], '<blockquote>said</blockquote>'],
        [[['code', 'let a;', 'let b;']], '<pre><code>let a;\nlet b;</code></pre>'],
        [
          [
            ['ul', 'one'],
            ['p', 'after'],
          ],
          '<ul><li>one</li></ul><p>after</p>',
        ],
      ];
      const cancel = editor.button('Cancel editing');
      const wrong = [];
      for (const [edited, html] of kinds) {
        for (const draft of [[['p', '']], ...kinds.map(([blocks]) => blocks)]) {
          await editor.fill(draft);
          await editor.page.evaluate((message) => window.startEdit(message), html);
          await cancel.waitFor();
          await editor.drawn();
          const inEdit = await editor.holds();
          await cancel.click();
          await cancel.waitFor({ state: 'detached' });
          await editor.drawn();
          const back = await editor.holds();
          const what = `${JSON.stringify(draft)} under ${JSON.stringify(edited)}`;
          if (JSON.stringify(inEdit) !== JSON.stringify(edited))
            wrong.push(`${what}: the edit is ${JSON.stringify(inEdit)}`);
          if (JSON.stringify(back) !== JSON.stringify(draft))
            wrong.push(`${what}: back came ${JSON.stringify(back)}`);
        }
      }
      assert.deepEqual(wrong, []);
    }
  );
});
