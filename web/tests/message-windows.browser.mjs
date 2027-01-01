// The windows that delete and report a message, in the whole app, on the mock
// backend: what they send, and what they show while it runs and afterwards.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const REFUSED = 'Couldn’t delete the message. Try again.';
const REPORT_REFUSED = 'Couldn’t report the message. Try again.';

/** A button of the window that is open, by its words. */
const inWindow = (view, name) => view.over.getByRole('button', { name, exact: true });
const reasonOf = (view) => view.over.getByRole('textbox', { name: /^Reason/ });
/** Presses it where it is, also while it takes no press. */
const pressAnyway = (button) => button.click({ force: true });
const reasons = async (view) =>
  (await view.asked('timeline.redact')).map(({ itemId, reason }) => [itemId, reason]);
const reports = async (view) =>
  (await view.asked('raw.request'))
    .filter(({ path }) => path.includes('/report/'))
    .map(({ method, path, body }) => [method, decodeURIComponent(path), body]);

await mainViewSuite((check) => {
  check('a message is deleted once, however often it is asked for', { at }, async (view) => {
    await view.world('hold', 'timeline.redact');
    await view.act(TIDES, 'Delete');
    await view.over.getByText('You can’t undo this.').waitFor();
    await reasonOf(view).fill('  Wrong day ');
    await inWindow(view, 'Delete').click();
    const running = inWindow(view, 'Deleting...');
    await running.waitFor();
    assert.equal(await running.getAttribute('aria-disabled'), 'true');
    await pressAnyway(running);
    await reasonOf(view).press('Enter');
    assert.equal(await reasonOf(view).inputValue(), '  Wrong day ', 'the reason stays');
    await view.world('release', 'timeline.redact');
    await reasonOf(view).waitFor({ state: 'detached' });
    await view.sees(view.message('This message has been deleted. Wrong day'));
    assert.deepEqual(await reasons(view), [['$tides', 'Wrong day']]);
  });

  check('a reason of spaces is none', { at }, async (view) => {
    await view.act(PIER, 'Delete');
    await reasonOf(view).fill('   ');
    await reasonOf(view).press('Enter');
    await view.sees(view.message('This message has been deleted'));
    assert.deepEqual(await reasons(view), [['$pier', undefined]]);
  });

  check('what went wrong is taken back while it is tried again', { at }, async (view) => {
    await view.world('refuse', 'timeline.redact');
    await view.act(TIDES, 'Delete');
    await reasonOf(view).fill('Wrong day');
    await inWindow(view, 'Delete').click();
    await view.over.getByRole('status').getByText(REFUSED).waitFor();
    assert.equal(await reasonOf(view).inputValue(), 'Wrong day');
    assert.notEqual(await inWindow(view, 'Delete').getAttribute('aria-disabled'), 'true');
    await view.world('allow', 'timeline.redact');
    await view.world('hold', 'timeline.redact');
    await inWindow(view, 'Delete').click();
    await inWindow(view, 'Deleting...').waitFor();
    assert.equal(await view.over.getByText(REFUSED).count(), 0);
    await view.world('release', 'timeline.redact');
    await reasonOf(view).waitFor({ state: 'detached' });
  });

  check('one closed while it deletes leaves the next window alone', { at }, async (view) => {
    await view.world('hold', 'timeline.redact');
    await view.act(PIER, 'Delete');
    await inWindow(view, 'Delete').click();
    await inWindow(view, 'Deleting...').waitFor();
    await inWindow(view, 'Close').click();
    await reasonOf(view).waitFor({ state: 'detached' });
    await view.act(TIDES, 'Report');
    await reasonOf(view).fill('This is spam');
    await view.world('release', 'timeline.redact');
    // Behind the window that is open now.
    await view.message('This message has been deleted').waitFor();
    await view.page.waitForTimeout(500);
    assert.equal(await reasonOf(view).count(), 1, 'it is still open');
    assert.equal(await reasonOf(view).inputValue(), 'This is spam');
  });

  check('a report needs a reason', { at }, async (view) => {
    await view.act(TIDES, 'Report');
    await view.over.getByText('Your report goes to your homeserver.').waitFor();
    await inWindow(view, 'Report').click();
    await eventually(
      () => reasonOf(view).evaluate((field) => field === document.activeElement),
      true,
      'the field is asked for'
    );
    assert.deepEqual(await reports(view), []);
    await reasonOf(view).fill('   ');
    await reasonOf(view).press('Enter');
    await view.over.getByText('Report sent.').waitFor();
    assert.deepEqual(await reports(view), [
      [
        'POST',
        `/_matrix/client/v3/rooms/${HARBOR}/report/$tides`,
        { score: -50, reason: 'No reason provided' },
      ],
    ]);
  });

  check('a report is sent once, and its window stays to say so', { at }, async (view) => {
    await view.world('hold', 'raw.request');
    await view.act(TIDES, 'Report');
    await reasonOf(view).fill(' This is spam ');
    await inWindow(view, 'Report').click();
    const running = inWindow(view, 'Reporting...');
    await running.waitFor();
    assert.equal(await running.getAttribute('aria-disabled'), 'true');
    await pressAnyway(running);
    await reasonOf(view).press('Enter');
    await view.world('release', 'raw.request');
    await view.over.getByRole('status').getByText('Report sent.').waitFor();
    assert.equal(await reasonOf(view).inputValue(), '', 'the field is empty');
    const done = inWindow(view, 'Report');
    assert.equal(await done.getAttribute('aria-disabled'), 'true');
    await reasonOf(view).fill('Once more');
    await pressAnyway(done);
    await reasonOf(view).press('Enter');
    await view.page.waitForTimeout(300);
    assert.deepEqual(
      (await reports(view)).map(([, , body]) => body),
      [{ score: -100, reason: 'This is spam' }]
    );
    await inWindow(view, 'Close').click();
    await reasonOf(view).waitFor({ state: 'detached' });

    // Opened again it starts anew.
    await view.world('refuse', 'raw.request');
    await view.act(TIDES, 'Report');
    assert.equal(await view.over.getByText('Report sent.').count(), 0);
    await reasonOf(view).fill('Still spam');
    await inWindow(view, 'Report').click();
    await view.over.getByRole('status').getByText(REPORT_REFUSED).waitFor();
    assert.equal(await reasonOf(view).inputValue(), 'Still spam');
  });
});
