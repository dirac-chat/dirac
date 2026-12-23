// The formatting toolbar under the message box: its buttons with their names
// and keys, what each does, when one is pressed or cannot be used, the menu of
// the headings and the switch for Markdown.

import assert from 'node:assert/strict';
import { eventually, textEditorSuite } from './support/textEditor.mjs';

const OPEN = { settings: { editorToolbar: true } };

/** The buttons, with the keys each is known by. */
const FORMATS = [
  ['Bold', 'B', 'bold'],
  ['Italic', 'I', 'italic'],
  ['Underline', 'U', 'underline'],
  ['Strike Through', 'S', 'strikeThrough'],
  ['Inline Code', '[', 'code'],
  ['Spoiler', 'H', 'spoiler'],
];
const BLOCKS = [
  ['Block Quote', "'", 'quote'],
  ['Block Code', ';', 'code'],
  ['Ordered List', '7', 'ol'],
  ['Unordered List', '8', 'ul'],
];

const pressed = (editor, name) => editor.button(name).getAttribute('aria-pressed');
const isPressed = (editor, name, expected) =>
  eventually(() => pressed(editor, name), String(expected), `${name} is pressed: ${expected}`);

/** The names of the toolbar's buttons, from left to right. */
const buttons = (editor) =>
  editor.button('Bold').evaluate((bold) => {
    let row = bold.parentElement;
    while (!row.querySelector('[aria-label="Markdown"]')) row = row.parentElement;
    return Array.from(row.querySelectorAll('button'), (one) => one.getAttribute('aria-label'));
  });

const ALL = [...FORMATS.map(([name]) => name), ...BLOCKS.map(([name]) => name), 'Heading'];

/** The tooltip that comes over a button under the pointer. */
const tooltip = async (editor, name) => {
  await editor.page.mouse.move(5, 5);
  await eventually(() => editor.over.getByRole('tooltip').count(), 0, 'no tooltip');
  await editor.button(name).hover();
  const tip = editor.over.getByRole('tooltip');
  await tip.waitFor();
  return (await tip.innerText()).split('\n').filter((line) => line.trim() !== '');
};

await textEditorSuite((check) => {
  check('the toolbar opens and closes, and the choice is kept', {}, async (editor) => {
    assert.equal(await editor.button('Bold').count(), 0);
    await editor.field.click();
    await editor.button('Formatting').click();
    await editor.button('Bold').waitFor();
    await editor.focused();
    assert.deepEqual(await buttons(editor), [...ALL, 'Markdown']);
    assert.equal((await editor.stored()).editorToolbar, true);
    await editor.page.reload();
    await editor.button('Bold').waitFor();
    await editor.button('Formatting').click();
    await eventually(() => editor.button('Bold').count(), 0);
    assert.equal((await editor.stored()).editorToolbar, false);
  });

  check('a button says its name and keys after half a second', OPEN, async (editor) => {
    for (const [name, key] of [...FORMATS, ...BLOCKS]) {
      assert.deepEqual(await tooltip(editor, name), [name, `Ctrl + ${key}`]);
    }
    assert.deepEqual(await tooltip(editor, 'Markdown'), ['Disable Markdown']);
    await editor.page.mouse.move(5, 5);
    await eventually(() => editor.over.getByRole('tooltip').count(), 0);
    // Timed by the page: a slow machine may be late to look at it.
    const waited = editor.page.evaluate(
      () =>
        new Promise((resolve) => {
          let came = 0;
          document.addEventListener(
            'pointerover',
            () => {
              came = performance.now();
            },
            { capture: true, once: true }
          );
          new MutationObserver((_, watch) => {
            if (!document.querySelector('[role="tooltip"]')) return;
            watch.disconnect();
            resolve(performance.now() - came);
          }).observe(document.body, { childList: true, subtree: true });
        })
    );
    await editor.button('Bold').hover();
    const after = await waited;
    assert.ok(after > 450, `not at once, but after ${Math.round(after)} ms`);
  });

  check(
    'on a Mac and an iPad the keys are named with ⌘',
    { ...OPEN, platform: 'MacIntel' },
    async (editor) => {
      assert.deepEqual(await tooltip(editor, 'Bold'), ['Bold', '⌘ + B']);
      assert.deepEqual(await tooltip(editor, 'Block Code'), ['Block Code', '⌘ + ;']);
    }
  );

  check('a format is on until its button is pressed again', OPEN, async (editor) => {
    await editor.field.click();
    for (const [name, , mark] of FORMATS) {
      await isPressed(editor, name, false);
      await editor.button(name).click();
      await isPressed(editor, name, true);
      assert.deepEqual(await editor.call('marks'), [mark]);
      await editor.focused();
      await editor.button(name).click();
      await isPressed(editor, name, false);
      assert.deepEqual(await editor.call('marks'), []);
    }
    await editor.button('Bold').click();
    await editor.type('loud');
    await editor.button('Bold').click();
    await editor.type(' quiet');
    assert.equal((await editor.field.locator('strong').innerText()).trim(), 'loud');
    // The buttons follow the caret.
    await editor.call('select', { path: [0, 0], offset: 2 }, { path: [0, 0], offset: 2 });
    await isPressed(editor, 'Bold', true);
  });

  check('a block is one kind at a time, and a line again', OPEN, async (editor) => {
    await editor.fill([['p', 'words']]);
    for (const [name, , kind] of BLOCKS) {
      await editor.button(name).click();
      await editor.has([[kind, 'words']]);
      await editor.focused();
      for (const [other] of BLOCKS) await isPressed(editor, other, other === name);
    }
    await editor.button('Unordered List').click();
    await editor.has([['p', 'words']]);
    await isPressed(editor, 'Unordered List', false);
  });

  check('in a code block no format can be chosen, nor Markdown', OPEN, async (editor) => {
    await editor.field.click();
    await editor.button('Bold').click();
    await isPressed(editor, 'Bold', true);
    await editor.button('Block Code').click();
    for (const [name] of FORMATS) {
      await eventually(() => editor.button(name).isDisabled(), true, `${name} is off`);
      await isPressed(editor, name, false);
    }
    assert.equal(await editor.button('Markdown').isDisabled(), true);
    // The format that was on does not come along.
    assert.deepEqual(await editor.call('marks'), []);
    for (const [name] of BLOCKS) assert.equal(await editor.button(name).isEnabled(), true);
    assert.equal(await editor.button('Heading').isEnabled(), true);
    await editor.button('Block Code').click();
    await eventually(() => editor.button('Bold').isEnabled(), true);
    await editor.has([['p', '']]);
  });

  check('a heading is chosen from a menu, and ended with one press', OPEN, async (editor) => {
    await editor.fill([['p', 'Title']]);
    for (const level of [1, 2, 3]) {
      await isPressed(editor, 'Heading', false);
      await editor.button('Heading').click();
      const choices = editor.over.getByRole('button');
      await choices.first().waitFor();
      assert.deepEqual(
        await choices.evaluateAll((all) => all.map((one) => one.getAttribute('aria-label'))),
        ['Heading 1', 'Heading 2', 'Heading 3']
      );
      await editor.button(`Heading ${level}`).click();
      await editor.has([[`h${level}`, 'Title']]);
      await editor.focused();
      await eventually(() => editor.over.getByRole('button').count(), 0);
      // The button now names the level, and a press takes it off.
      await isPressed(editor, `Heading ${level}`, true);
      await editor.button(`Heading ${level}`).click();
      await editor.has([['p', 'Title']]);
      assert.equal(await editor.over.getByRole('button').count(), 0);
    }
  });

  check('the menu of the headings is worked with the keys', OPEN, async (editor) => {
    await editor.fill([['p', 'Title']]);
    const open = async () => {
      await editor.button('Heading').click();
      await editor.over.getByRole('button').first().waitFor();
    };
    await open();
    await editor.press('ArrowDown');
    await eventually(() => editor.focus(), 'Heading 1');
    await editor.press('ArrowRight');
    await eventually(() => editor.focus(), 'Heading 2');
    await editor.press('ArrowRight', 'ArrowRight');
    await eventually(() => editor.focus(), 'Heading 1', 'round the end');
    await editor.press('ArrowLeft');
    await eventually(() => editor.focus(), 'Heading 3');
    await editor.press('ArrowUp');
    await eventually(() => editor.focus(), 'Heading 2');
    await editor.press('Enter');
    await editor.has([['h2', 'Title']]);
    await editor.focused();
    // Escape and a press elsewhere close it and change nothing.
    await editor.button('Heading 2').click();
    await open();
    await editor.press('ArrowDown', 'Escape');
    await eventually(() => editor.over.getByRole('button').count(), 0);
    await open();
    await editor.page.mouse.click(600, 60);
    await eventually(() => editor.over.getByRole('button').count(), 0);
    await editor.has([['p', 'Title']]);
  });

  check('the way out of a format or a block shows while there is one', OPEN, async (editor) => {
    const exit = editor.button('Exit Formatting');
    await editor.field.click();
    assert.equal(await exit.count(), 0);
    await editor.button('Bold').click();
    await exit.waitFor();
    assert.equal(await exit.innerText(), 'Exit ✦');
    assert.deepEqual(await buttons(editor), [...ALL, 'Exit Formatting', 'Markdown']);
    assert.deepEqual(await tooltip(editor, 'Exit Formatting'), [
      'Exit Formatting',
      'Escape, Ctrl + E',
    ]);
    await exit.click();
    await eventually(() => exit.count(), 0);
    assert.deepEqual(await editor.call('marks'), []);
    await editor.focused();
    // First the formats go, then the block.
    await editor.fill([['quote', 'words']]);
    await editor.button('Italic').click();
    await exit.click();
    await eventually(() => editor.call('marks'), []);
    await editor.has([['quote', 'words']]);
    await exit.click();
    await editor.has([['p', 'words']]);
    await eventually(() => exit.count(), 0);
  });

  // Escape cancels an edit, so there the way out names the other key alone.
  check(
    'the way out names only Ctrl+E in the edit box',
    { ...OPEN, view: 'edit' },
    async (editor) => {
      await editor.focused();
      await editor.press('ArrowLeft');
      await editor.button('Exit Formatting').waitFor();
      assert.deepEqual(await tooltip(editor, 'Exit Formatting'), ['Exit Formatting', 'Ctrl + E']);
    }
  );

  check(
    'the way out names only Ctrl+E where the room’s box holds an edit',
    { ...OPEN, device: 'tablet' },
    async (editor) => {
      await editor.page.evaluate(() => window.startEdit());
      await editor.button('Cancel editing').waitFor();
      await editor.field.getByText('two').click();
      await editor.button('Exit Formatting').waitFor();
      assert.deepEqual(await tooltip(editor, 'Exit Formatting'), ['Exit Formatting', 'Ctrl + E']);
    }
  );

  check('Markdown is switched for good', OPEN, async (editor) => {
    const send = async (count) => {
      await editor.field.click();
      await editor.type('*a*');
      await editor.press('Enter');
      return (await editor.sent(count)).at(-1);
    };
    await isPressed(editor, 'Markdown', true);
    assert.equal((await send(1)).formatted_body, '<i data-md="*">a</i>');
    await editor.button('Markdown').click();
    await isPressed(editor, 'Markdown', false);
    assert.equal((await editor.stored()).isMarkdown, false);
    const plain = await send(2);
    assert.equal(plain.body, '*a*');
    assert.equal(plain.formatted_body, undefined);
    assert.deepEqual(await tooltip(editor, 'Markdown'), ['Enable Markdown']);
    await editor.page.reload();
    await isPressed(editor, 'Markdown', false);
    // While a format is on, it cannot be switched.
    await editor.field.click();
    await editor.button('Bold').click();
    await eventually(() => editor.button('Markdown').isDisabled(), true);
    await editor.button('Bold').click();
    await eventually(() => editor.button('Markdown').isEnabled(), true);
    await editor.button('Markdown').click();
    await isPressed(editor, 'Markdown', true);
  });

  check('no press on the toolbar takes the focus from the box', OPEN, async (editor) => {
    await editor.field.click();
    await editor.field.evaluate((element) => {
      Object.assign(window, { left: 0 });
      element.addEventListener('blur', () => {
        Object.assign(window, { left: 1 });
      });
    });
    for (const [name] of [...FORMATS, ...BLOCKS]) await editor.button(name).click();
    await editor.button('Markdown').click();
    // Between the buttons too: a press there must not close a phone's keyboard.
    const box = await editor.button('Unordered List').boundingBox();
    await editor.page.mouse.click(box.x + 200, box.y + box.height / 2);
    await editor.focused();
    assert.equal(await editor.page.evaluate(() => Reflect.get(window, 'left')), 0);
  });

  check(
    'on a phone the toolbar scrolls sideways under the finger',
    { ...OPEN, device: 'phone' },
    async (editor) => {
      const markdown = editor.button('Markdown');
      const inSight = async () => {
        const { x, width } = await markdown.boundingBox();
        return x + width <= editor.page.viewportSize().width;
      };
      assert.equal(await inSight(), false);
      await editor.field.tap();
      await markdown.tap();
      assert.equal(await inSight(), true);
      await isPressed(editor, 'Markdown', false);
      await editor.focused();
      // A finger leaves no tooltip behind.
      await editor.page.waitForTimeout(700);
      assert.equal(await editor.over.getByRole('tooltip').count(), 0);
    }
  );

  check('on a phone the headings come as a sheet', { ...OPEN, device: 'phone' }, async (editor) => {
    await editor.fill([['p', 'Title']]);
    await editor.button('Heading').tap();
    const sheet = editor.page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Heading 2', exact: true }).tap();
    await editor.has([['h2', 'Title']]);
    await sheet.waitFor({ state: 'detached' });
  });
});
