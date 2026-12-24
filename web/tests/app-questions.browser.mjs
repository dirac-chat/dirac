// What the desktop app asks in its views: in its window, in a browser tab as
// wide as a screen and as narrow as a phone, in both themes, and in the small
// window of its tray menu. The harness (`app-questions.harness.tsx`) has a
// page with the rail's update tile and a message box; the suite plays the app
// (`support/mockApp.ts`).
//
// Needs no homeserver. `APP_QUESTIONS_SHOTS` names a folder for screenshots.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';

const base = process.env.APP_QUESTIONS_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.APP_QUESTIONS_TEST_BROWSER ?? 'msedge');
const shots = process.env.APP_QUESTIONS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const WIDE = { width: 1180, height: 760 };
const NARROW = { width: 320, height: 600 };
const VIEWS = [
  { name: 'window dark', view: 'window', theme: 'dark', viewport: WIDE },
  { name: 'window light', view: 'window', theme: 'light', viewport: WIDE },
  { name: 'tab dark', view: 'tab', theme: 'dark', viewport: WIDE },
  { name: 'tab light', view: 'tab', theme: 'light', viewport: WIDE },
  { name: 'tab narrow', view: 'tab', theme: 'dark', viewport: NARROW },
];
const NOTES = `Everything below is new since the last version.

### Rooms

- **Browse Rooms** has a new look, see [the notes](https://example.org/notes).
- Write \`/me\` to say what you do.
${Array.from(
  { length: 14 },
  (_, at) => `- Line ${at + 1} of a list that is longer than the window.`
).join('\n')}

### Fixed

- <img src=x onerror="window.broken = true"> is only text.
- [An address](javascript:alert(1)) is no link.
`;
const OFFER = {
  title: 'Dirac 2.1.0 is available',
  notes: NOTES,
  yes: 'Install',
  no: 'Later',
};

let failed = 0;
let passed = 0;
const errors = [];

const open = async ({ view, theme, viewport }) => {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/tests/app-questions.html?view=${view}&theme=${theme}`);
  const at = {
    page,
    viewport,
    dialog: page.getByTestId('app-question'),
    ask: (question) => page.evaluate((words) => window.playedApp.ask(words), question),
    called: (name) => page.evaluate((command) => window.playedApp.called(command), name),
    until: async (look, wanted) => {
      let seen;
      for (let tries = 0; tries < 60; tries += 1) {
        seen = await look();
        try {
          assert.deepEqual(seen, wanted);
          return;
        } catch {
          await page.waitForTimeout(50);
        }
      }
      assert.deepEqual(seen, wanted);
    },
    focused: () =>
      page.evaluate(() => {
        const now = document.activeElement;
        if (now?.hasAttribute('data-dialog-frame')) return 'the dialog';
        return now?.getAttribute('aria-label') ?? now?.textContent ?? '';
      }),
    shot: async (name) => {
      if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
    },
    done: () => context.close(),
  };
  if (view !== 'questions') await page.getByTestId('update-tab').waitFor();
  return at;
};

const check = async (name, spec, run) => {
  const at = await open(spec);
  try {
    await run(at);
    passed += 1;
    console.log(`ok: ${name} (${spec.name})`);
  } catch (error) {
    failed += 1;
    await at.shot(`failure-${name}-${spec.name}`.replaceAll(/[^a-z0-9]+/gi, '-'));
    console.error(`FAILED: ${name} (${spec.name})`, error);
  } finally {
    await at.done();
  }
};

/** Nothing sticks out of the window, and the buttons are alike. */
const fits = async ({ page, viewport }) => {
  const box = await page.getByRole('dialog').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, `it is ${JSON.stringify(box)}`);
  assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `it is ${JSON.stringify(box)}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
  assert.deepEqual(await unevenButtons(page), []);
};

const slug = ({ name }) => name.replaceAll(' ', '-');

for (const spec of VIEWS) {
  await check('a press on the tile asks here, and Escape puts it off', spec, async (at) => {
    const { page, dialog, ask, called, until, focused, shot } = at;
    const view = await page.evaluate(() => window.playedApp.view);
    if (spec.view === 'tab') assert.match(view, /^[0-9a-f-]{36}$/);
    await page.getByTestId('update-tab').focus();
    await page.keyboard.press('Enter');
    await until(() => called('updates_choose'), [{ view }]);
    await ask({ kind: 'busy', title: 'Checking for updates…', no: 'Close' });
    await dialog.getByRole('heading', { name: 'Checking for updates…' }).waitFor();
    await shot(`${slug(spec)}-checking`);
    const seq = await ask(OFFER);
    await page.getByRole('dialog', { name: OFFER.title }).waitFor();
    await until(async () => (await called('question_shown')).at(-1), { view, seq });
    await fits(at);
    await shot(`${slug(spec)}-offer`);
    // The keyboard is in it, on neither button, and stays in it.
    assert.equal(await focused(), 'the dialog');
    for (const stop of ['What is new', 'the notes', 'Later', 'Install']) {
      await page.keyboard.press('Tab');
      assert.equal(await focused(), stop);
    }
    await page.keyboard.press('Escape');
    await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: false }]);
    await ask(undefined);
    await dialog.waitFor({ state: 'detached' });
    await until(async () => /^Update Ready/.test(await focused()), true);
  });

  await check('the notes are text, and scroll', spec, async ({ page, dialog, ask, called }) => {
    await ask(OFFER);
    const notes = dialog.getByRole('region', { name: 'What is new' });
    await notes.getByRole('heading', { name: 'Fixed' }).waitFor();
    assert.equal(await notes.getByRole('listitem').count(), 18);
    assert.equal(await notes.locator('img').count(), 0);
    assert.equal(await page.evaluate(() => 'broken' in window), false);
    assert.deepEqual(
      await notes.getByRole('link').evaluateAll((links) => links.map((link) => link.textContent)),
      ['the notes']
    );
    const [seen, all] = await notes.evaluate((one) => [one.clientHeight, one.scrollHeight]);
    assert.ok(all > seen + 50, 'long notes do not scroll');
    await notes.focus();
    await page.keyboard.press('End');
    await notes.getByText('An address').waitFor();
    // A link opens as any other link of the client does.
    await page.evaluate(() => {
      window.open = (address) => {
        document.body.dataset.opened = String(address);
        return null;
      };
    });
    await notes.getByRole('link').click();
    await page.getByRole('button', { name: 'Open Link', exact: true }).click();
    await page.waitForFunction(
      () =>
        document.body.dataset.opened === 'https://example.org/notes' ||
        window.playedApp.called('plugin:opener|open_url').length > 0
    );
    await dialog.waitFor();
    assert.deepEqual(await called('question_answer'), [], 'the link answered the question');
  });

  await check('install, how far it is, and what went wrong', spec, async (at) => {
    const { page, dialog, ask, called, until, shot } = at;
    const seq = await ask(OFFER);
    await dialog.getByRole('button', { name: 'Install' }).dblclick();
    await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: true }]);
    const busy = { kind: 'busy', title: 'Downloading Dirac 2.1.0…', no: 'Hide' };
    await ask({ ...busy, rev: 9, progress: 0.4 });
    await dialog.getByRole('progressbar').waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Install' }).count(), 0);
    await fits(at);
    await shot(`${slug(spec)}-downloading`);
    const told = (await called('question_shown')).length;
    await ask({ ...busy, rev: 9, progress: 0.6 });
    await page.waitForTimeout(100);
    assert.equal((await called('question_shown')).length, told, 'a word for each step');
    await ask({
      kind: 'warning',
      title: 'Could not install the update',
      text: 'The server could not be reached. Check your internet connection.',
    });
    await dialog.getByText('The server could not be reached.', { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('button').count(), 1);
    await fits(at);
    await shot(`${slug(spec)}-failed`);
    await ask({ title: 'Dirac is up to date', text: 'Version 2.0.0' });
    await dialog.getByText('Version 2.0.0').waitFor();
    await shot(`${slug(spec)}-up-to-date`);
  });

  await check('a message that would be lost is asked about first', spec, async (at) => {
    const { page, dialog, ask, called, until, shot } = at;
    await page.evaluate(() => window.playedApp.tell('update-installing', true));
    const waits = page.getByTestId('app-restart');
    await waits.getByText('Installing update…').waitFor();
    await shot(`${slug(spec)}-installing`);
    const seq = await ask({
      kind: 'warning',
      title: 'Restart before the message is sent?',
      text: 'Dirac is still preparing a message to send. If you restart now, the message is lost.',
      yes: 'Restart anyway',
      no: 'Cancel',
    });
    await dialog.getByRole('button', { name: 'Restart anyway' }).waitFor();
    assert.equal(await waits.count(), 0);
    await fits(at);
    await shot(`${slug(spec)}-message`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: false }]);
    await ask(undefined);
    await page.evaluate(() => window.playedApp.tell('update-installing', false));
    await waits.waitFor({ state: 'detached' });
  });

  await check('a third button is an answer of its own', spec, async (at) => {
    const { dialog, ask, called, until, shot } = at;
    const seq = await ask({
      title: 'Keep Dirac running in the background?',
      text: 'Dirac stays in the tray and opens again from there. You can change this later in Settings, under Desktop App.',
      yes: 'Hide to Tray',
      also: 'Quit',
      no: 'Cancel',
    });
    await dialog.getByRole('button', { name: 'Hide to Tray' }).waitFor();
    assert.deepEqual(await dialog.getByRole('button').allInnerTexts(), [
      'Cancel',
      'Quit',
      'Hide to Tray',
    ]);
    await fits(at);
    await shot(`${slug(spec)}-closing`);
    await dialog.getByRole('button', { name: 'Quit' }).click();
    await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: false, also: true }]);
  });
}

const [WINDOW, , TAB] = VIEWS;

await check('an answer to what is not shown any more is not one', WINDOW, async (at) => {
  const { page, dialog, ask, called, until } = at;
  await ask(OFFER);
  await dialog.waitFor();
  // Said by the app while the answer was on its way.
  await page.evaluate(() => {
    window.playedApp.refuses = true;
  });
  await dialog.getByRole('button', { name: 'Install' }).click();
  await until(async () => (await called('question_answer')).length, 1);
  const newer = await ask({ ...OFFER, title: 'Dirac 2.2.0 is available' });
  await dialog.getByRole('heading', { name: 'Dirac 2.2.0 is available' }).waitFor();
  await page.evaluate(() => {
    window.playedApp.refuses = false;
  });
  await dialog.getByRole('button', { name: 'Install' }).click();
  await until(async () => (await called('question_answer')).at(-1), {
    id: 1,
    rev: newer,
    yes: true,
  });
});

await check('one that comes by itself takes no letter and no Enter', WINDOW, async (at) => {
  const { page, dialog, ask, called, focused, until } = at;
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.click();
  await page.keyboard.type('Hello ');
  await ask(OFFER);
  await dialog.waitFor();
  await page.keyboard.type('there');
  assert.equal(await box.inputValue(), 'Hello there');
  // At the first pause the keyboard goes to it, and to neither button.
  await until(focused, 'the dialog');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await page.mouse.click(5, 400);
  assert.deepEqual(await called('question_answer'), []);
  await dialog.getByRole('button', { name: 'Later' }).click();
  await ask(undefined);
  await dialog.waitFor({ state: 'detached' });
  await until(focused, 'Message');
});

await check('Enter says yes to what the person asked for', WINDOW, async (at) => {
  const { page, dialog, ask, called, focused, until, shot } = at;
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.click();
  await page.keyboard.type('Hello');
  const seq = await ask({
    title: 'Quit Dirac?',
    text: 'This desktop shows no tray icon to bring the window back, so closing it quits Dirac. Notifications stop until you open it again.',
    yes: 'Quit',
    no: 'Cancel',
    enter: true,
  });
  await dialog.waitFor();
  await until(focused, 'the dialog');
  await shot('window-dark-no-tray');
  await page.keyboard.press('Enter');
  await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: true }]);
  assert.equal(await box.inputValue(), 'Hello');
});

await check('Enter on Cancel cancels', WINDOW, async ({ page, dialog, ask, called, until }) => {
  const seq = await ask({ title: 'Quit Dirac?', yes: 'Quit', no: 'Cancel', enter: true });
  await dialog.getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Enter');
  await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: false }]);
});

await check('a question in another view shows here not', TAB, async ({ page, dialog, ask }) => {
  await ask({ ...OFFER, views: ['window'] });
  await page.waitForTimeout(300);
  assert.equal(await dialog.count(), 0);
});

const restart = async (page, word) => {
  await page.getByRole('textbox', { name: 'Message' }).fill('Half a thought');
  await page.evaluate((now) => window.playedApp.tell('update-installing', now), word);
  await page.evaluate(() => {
    window.playedApp.served = 'away';
    window.appConnection.lost(true);
  });
  await page.getByText('Dirac is restarting…').waitFor();
};

await check(
  'a tab waits for the app and goes on in its new version',
  TAB,
  async ({ page, shot }) => {
    await restart(page, true);
    await shot('tab-dark-restarting');
    await page.waitForTimeout(2_500);
    await page.getByText('Dirac is restarting…').waitFor();
    assert.equal(
      await page.getByRole('textbox', { name: 'Message' }).inputValue(),
      'Half a thought'
    );
    const kept = page.waitForEvent('framenavigated');
    await page.evaluate(() => {
      window.playedApp.served = 7_000_000;
    });
    await kept;
    await page.getByTestId('update-tab').waitFor();
    // What the composer had is there for the next page to put back.
    const carry = await page.evaluate(() => sessionStorage.getItem('dirac.updateCarry'));
    assert.ok(carry.includes('Half a thought'), carry);
  }
);

await check('a restart into the same version reloads nothing', TAB, async ({ page }) => {
  await restart(page, 'restart');
  await page.evaluate(() => {
    /** @type {any} */ (window).sameP = true;
    window.playedApp.served = undefined;
    window.appConnection.lost(false);
  });
  await page.getByTestId('app-restart').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).sameP), true);
});

await check('a dialog of the app that ended is gone', TAB, async ({ page, dialog, ask, until }) => {
  await ask({ kind: 'busy', title: 'Installing Dirac 2.1.0…', answered: true });
  await dialog.getByText('Installing Dirac 2.1.0…').waitFor();
  await page.evaluate(() =>
    window.playedApp.tell('updates-changed', {
      label: 'Downloading Update…',
      enabled: false,
      version: '2.1.0',
      downloading: true,
    })
  );
  const tile = page.getByTestId('update-tab');
  await until(() => tile.getAttribute('data-state'), 'downloading');
  await restart(page, true);
  // The app that starts answers its tab with an error at first.
  await page.evaluate(() => {
    window.playedApp.stopHearing();
    window.playedApp.told = { seq: 0, questions: [] };
    window.playedApp.served = undefined;
    window.appConnection.lost(false);
  });
  await page.getByTestId('app-restart').waitFor({ state: 'detached' });
  await until(() => dialog.count(), 0);
  // Not installed after all: the tile offers it again.
  await until(() => tile.getAttribute('data-state'), 'available');
  // It hears that app again, and what it says.
  await page.waitForTimeout(2_500);
  await ask(OFFER);
  await dialog.getByText(OFFER.title).waitFor();
});

await check('an app that does not come back is said so', TAB, async (at) => {
  const { page, shot } = at;
  await page.clock.install();
  await restart(page, true);
  await page.clock.runFor(4 * 60_000);
  await page.getByRole('heading', { name: 'Dirac has not come back' }).waitFor();
  await shot('tab-dark-late');
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByTestId('app-restart').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).inputValue(), 'Half a thought');
});

for (const theme of ['dark', 'light']) {
  const SMALL = {
    name: `small ${theme}`,
    view: 'questions',
    theme,
    viewport: { width: 440, height: 640 },
  };
  await check('the small window shows the question alone, as high as it is', SMALL, async (at) => {
    const { page, dialog, ask, called, until, shot } = at;
    await page.waitForFunction(() => window.playedApp.called('questions').length > 0);
    const fitted = async (name) => {
      const high = await page
        .getByRole('dialog')
        .evaluate((one) => Math.ceil(one.getBoundingClientRect().height));
      await until(async () => (await called('question_window_fits')).at(-1), { height: high });
      await page.setViewportSize({ width: 440, height: high });
      await shot(`small-${theme}-${name}`);
      assert.deepEqual(await unevenButtons(page), []);
      const [wide, across] = await page.evaluate(() => [
        document.documentElement.scrollWidth,
        document.documentElement.scrollHeight,
      ]);
      assert.deepEqual([wide, across], [440, high]);
      return high;
    };
    await ask({ kind: 'busy', title: 'Checking for updates…', no: 'Close' });
    await dialog.getByRole('heading', { name: 'Checking for updates…' }).waitFor();
    const low = await fitted('checking');
    const seq = await ask(OFFER);
    await dialog.getByRole('heading', { name: OFFER.title }).waitFor();
    const high = await fitted('offer');
    assert.ok(high > low + 100 && high <= 640, `${low} and ${high}`);
    await until(async () => (await called('question_shown')).at(-1), { view: 'questions', seq });
    await page.keyboard.press('Escape');
    await until(() => called('question_answer'), [{ id: 1, rev: seq, yes: false }]);
    await ask({ title: 'Dirac is up to date', text: 'Version 2.0.0' });
    await dialog.getByText('Version 2.0.0').waitFor();
    await fitted('up-to-date');
    await ask({ kind: 'busy', title: 'Downloading Dirac 2.1.0…', no: 'Hide', progress: 0.4 });
    await dialog.getByRole('progressbar').waitFor();
    await fitted('downloading');
  });
}

if (errors.length > 0) {
  failed += 1;
  console.error('errors in the pages:', errors);
}
await browser.close();
console.log(JSON.stringify({ suite: 'app-questions', passed, failed }));
process.exitCode = failed > 0 ? 1 : 0;
