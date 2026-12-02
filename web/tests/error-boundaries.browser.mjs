import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.ERROR_BOUNDARY_TEST_BROWSER ?? 'msedge',
  headless: true,
});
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

  // React re-reports errors caught by boundaries in development; only the
  // harness's own explosions (including `throw null`) may appear, and focus-trap must never throw.
  assert.deepEqual(
    errors.filter((message) => !['Harness explosion', 'null'].includes(message)),
    [],
    'unexpected page errors'
  );
  console.log('Error boundary panel, dialog, timeline, route, and focus-trap checks passed.');
} finally {
  await browser.close();
}
