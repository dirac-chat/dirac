// Letters typed after a press, before the dialog it opens has the focus. They
// go into the first field of that dialog, and never anywhere else.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';

const browser = await openHarnessBrowser(process.env.DIALOG_LETTERS_TEST_BROWSER ?? 'msedge');
const base = process.env.DIALOG_LETTERS_TEST_URL ?? 'http://127.0.0.1:8099';
const failed = [];

/** Runs `run` on a page whose dialogs open `wait` ms after they are asked for. */
const check = async (name, wait, run) => {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`${base}/tests/dialog-letters.html?wait=${wait}`);
    const press = (what) => page.getByRole('button', { name: what, exact: true }).click();
    await page.getByRole('button', { name: 'Open field' }).waitFor();
    const inside = page.getByLabel('In the dialog', { exact: true });
    const beside = page.getByLabel('Beside');
    const settled = async () => {
      await page.locator('[data-dialog-frame]').waitFor();
      await page.waitForTimeout(300);
    };
    /** A dialog opens by itself after `ms`. */
    const byItself = (ms) =>
      page.evaluate((late) => Reflect.get(window, 'openByItself')('field', late), ms);
    await run({
      page,
      byItself,
      press,
      inside,
      beside,
      settled,
      type: (text) => page.keyboard.type(text),
    });
    assert.deepEqual(errors, []);
    console.log(`PASS ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}`, error);
  } finally {
    await page.close();
  }
};

try {
  await check('they are in the field of the dialog, once', 500, async (on) => {
    await on.press('Open field');
    await on.type('Wrong');
    await on.settled();
    await eventually(() => on.inside.inputValue(), 'Wrong');
    await on.type(' day');
    await eventually(() => on.inside.inputValue(), 'Wrong day');
    assert.equal(await on.beside.inputValue(), '');
  });

  await check('Backspace takes one back, Enter sends nothing', 700, async (on) => {
    await on.press('Open field');
    await on.type('Wrb');
    await on.page.keyboard.press('Backspace');
    await on.page.keyboard.press('Enter');
    await on.type('ong');
    await on.settled();
    await eventually(() => on.inside.inputValue(), 'Wrong');
    assert.equal(await on.page.getByLabel('Sent').innerText(), '0');
  });

  await check('without a press they are for no dialog', 0, async (on) => {
    await on.type('abc');
    await on.byItself(200);
    await on.type('def');
    await on.settled();
    assert.equal(await on.inside.inputValue(), '');
  });

  await check(
    'a press that opens none: they are in no field that is focused then',
    0,
    async (on) => {
      await on.press('Open nothing');
      await on.type('abc');
      await on.beside.evaluate((field) => field.focus());
      await on.page.waitForTimeout(200);
      assert.equal(await on.beside.inputValue(), '');
      await on.type('x');
      await eventually(() => on.beside.inputValue(), 'x');
      await on.byItself(0);
      await on.settled();
      assert.equal(await on.inside.inputValue(), '');
    }
  );

  await check(
    'a box clicked into after typing beside it takes only what follows',
    0,
    async (on) => {
      await on.press('Open nothing');
      await on.type('abc');
      await on.beside.click();
      await on.type('x');
      await eventually(() => on.beside.inputValue(), 'x');
      await on.page.waitForTimeout(200);
      assert.equal(await on.beside.inputValue(), 'x');
    }
  );

  await check('a box that is read only keeps nothing for later', 0, async (on) => {
    const box = on.page.getByLabel('Read only');
    await box.click();
    await on.type('abc');
    await on.page.getByRole('button', { name: 'Let write' }).evaluate((one) => one.click());
    await eventually(() => box.getAttribute('contenteditable'), 'true');
    await box.evaluate((one) => one.focus());
    await on.page.waitForTimeout(200);
    assert.equal(await box.innerText(), '');
    await on.type('x');
    await eventually(async () => (await box.innerText()).trim(), 'x');
  });

  await check('a letter that a field took in between: none comes after it', 1200, async (on) => {
    await on.press('Open field');
    await on.type('ab');
    await on.beside.evaluate((field) => field.focus());
    await on.type('c');
    await on.settled();
    assert.equal(await on.beside.inputValue(), 'c');
    assert.equal(await on.inside.inputValue(), '');
  });

  await check('another press in between: they are forgotten', 1200, async (on) => {
    await on.press('Open field');
    await on.type('ab');
    await on.page.getByText('Only words').click();
    await on.settled();
    assert.equal(await on.inside.inputValue(), '');
  });

  await check('a dialog that comes long after the press', 3600, async (on) => {
    await on.press('Open field');
    await on.type('ab');
    await on.settled();
    assert.equal(await on.inside.inputValue(), '');
    await on.type('c');
    await eventually(() => on.inside.inputValue(), 'c');
  });

  for (const kind of ['password', 'secret']) {
    await check(`never in a field for a ${kind}`, 500, async (on) => {
      await on.press(`Open ${kind}`);
      await on.type('ab');
      await on.settled();
      assert.equal(await on.inside.inputValue(), '');
      assert.equal(await on.beside.inputValue(), '');
      await on.inside.click();
      await on.type('c');
      await eventually(() => on.inside.inputValue(), 'c');
    });
  }

  await check('a field that holds something stays as it is', 500, async (on) => {
    await on.press('Open filled');
    await on.type('ab');
    await on.settled();
    assert.equal(await on.inside.inputValue(), 'kept');
  });

  await check('a dialog without a field: also not in one that comes later', 500, async (on) => {
    await on.press('Open none');
    await on.type('ab');
    await on.settled();
    assert.equal(await on.inside.count(), 0);
    assert.equal(await on.beside.inputValue(), '');
    await on.press('Write something');
    await on.inside.waitFor();
    await on.page.waitForTimeout(200);
    assert.equal(await on.inside.inputValue(), '');
  });

  if (failed.length > 0) throw new Error(`Failed: ${failed.join('; ')}`);
} finally {
  await browser.close();
}
