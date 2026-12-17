import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.ERROR_BOUNDARY_TEST_BROWSER ?? 'msedge');
const base = process.env.ERROR_BOUNDARY_TEST_URL ?? 'http://127.0.0.1:8086';
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/error-boundaries.html`);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const text = (value) => page.getByText(value, { exact: true });

  // A crashing panel is replaced in place; its siblings keep working.
  await button('Break panel').click();
  await text("Test panel couldn't be displayed").waitFor();
  assert.equal(await text('Sibling survives').isVisible(), true);
  await button('Try again').first().click();
  await text("Test panel couldn't be displayed").waitFor();
  await button('Fix panel').click();
  await button('Try again').first().click();
  await text('Panel content').waitFor();

  // Navigating retries a broken panel without pressing anything.
  await button('Break panel').click();
  await text("Test panel couldn't be displayed").waitFor();
  await button('Fix panel').click();
  await button('Navigate').click();
  await text('Panel content').waitFor();

  // `throw null` must still be recoverable.
  await button('Throw null').click();
  await text("Test panel couldn't be displayed").waitFor();
  await button('Fix panel').click();
  await button('Try again').first().click();
  await text('Panel content').waitFor();

  // A crashed always-mounted feature says so once and stays off; navigating
  // must not retry it and reopen the error.
  await button('Toggle feature').click();
  await text('Test feature stopped working').waitFor();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Close', exact: true })
    .first()
    .click();
  await text('Test feature stopped working').waitFor({ state: 'detached' });
  await button('Toggle feature').click();
  await button('Navigate').click();
  await page.waitForTimeout(200);
  assert.equal(await text('Feature content').count(), 0);
  assert.equal(await text('Test feature stopped working').count(), 0);

  await button('Toggle inline').click();
  await text("Test header couldn't be displayed.").waitFor();
  await button('Toggle inline').click();
  await page.getByRole('alert').filter({ hasText: 'Test header' }).getByText('Try again').click();
  await text('Inline content').waitFor();

  // One bad timeline event doesn't hide its neighbors.
  await text("Couldn't display this message (m.room.message)").waitFor();
  assert.equal(await text('First event').isVisible(), true);
  assert.equal(await text('Last event').isVisible(), true);

  // The original bug: a dialog with nothing tabbable must open, and Tab must not throw.
  await button('Open text-only dialog').click();
  await text('Only text in here').waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await text('Only text in here').waitFor({ state: 'detached' });
  await button('Open busy dialog').click();
  await button('Confirm').waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Escape');
  await button('Confirm').waitFor({ state: 'detached' });

  // A crashing dialog becomes a closable error dialog, and closing it closes the dialog.
  await button('Open crashing dialog').click();
  await text('Crash test ran into a problem').waitFor();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Close', exact: true })
    .first()
    .click();
  await text('Crash test ran into a problem').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('crashing-state').textContent(), 'closed');
  // focus-trap calls onDeactivate again on unmount; the dialog must close exactly once.
  await page.waitForTimeout(200);
  assert.equal(await page.getByTestId('close-count').textContent(), '1');

  // Route errors get the app's screen instead of React Router's default.
  await button('Break route').click();
  await page.getByTestId('route-area').getByText('Something went wrong', { exact: true }).waitFor();
  assert.equal(await page.getByText('Unexpected Application Error!').count(), 0);
  assert.equal(await text('Sibling survives').isVisible(), true);

  // A part whose code failed to load takes only itself off the screen, and
  // loads again on the next try once the connection is back.
  let offline = true;
  let chunkRequests = 0;
  await page.route(/lazyPartTarget[^/]*\.js(\?.*)?$/, (route) => {
    chunkRequests += 1;
    return offline ? route.abort('internetdisconnected') : route.continue();
  });
  await button('Toggle lazy part').click();
  await page
    .getByTestId('notices')
    .getByText("The test part couldn't be loaded. Check your connection and try again.")
    .waitFor();
  assert.equal(await page.getByTestId('lazy-open').textContent(), 'closed');
  assert.equal(await text('Beside the lazy part').isVisible(), true);
  assert.equal(await text('Sibling survives').isVisible(), true);
  assert.equal(await text('First event').isVisible(), true);
  assert.ok(chunkRequests >= 1, 'the part asked for its code');

  await button('Open lazy panel').click();
  await text("The test panel couldn't be loaded").waitFor();
  assert.equal(await text('Beside the lazy part').isVisible(), true);

  offline = false;
  const failedRequests = chunkRequests;
  await button('Toggle lazy part').click();
  await text('Lazy part content').waitFor();
  assert.ok(chunkRequests > failedRequests, 'the next try asked for the code again');
  await page
    .getByRole('alert')
    .filter({ hasText: 'The test panel' })
    .getByRole('button', { name: 'Try again' })
    .click();
  await text('Lazy panel content').waitFor();
  assert.equal(await text("The test panel couldn't be loaded").count(), 0);

  // React re-reports errors caught by boundaries in development; only the
  // harness's own explosions (including `throw null`) may appear, and focus-trap must never throw.
  assert.deepEqual(
    errors.filter((message) => !['Harness explosion', 'null'].includes(message)),
    [],
    'unexpected page errors'
  );
  console.log(
    'Error boundary panel, dialog, timeline, route, focus-trap, and lazy part load checks passed.'
  );
} finally {
  await browser.close();
}
