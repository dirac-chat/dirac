// A call that a phone call holds (iOS, Android). Its microphone, camera and sound go
// off, the call's controls and its bar say so and offer to go on at once, no
// button switches anything meanwhile, and what the user had on comes back
// after. On Android nothing offers to go on at once. On a phone the notice
// fits. Needs no homeserver.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.CALL_HELD_TEST_URL ?? 'http://127.0.0.1:8096';
const browser = await openHarnessBrowser(process.env.CALL_HELD_TEST_BROWSER ?? 'msedge');

/** The buttons for what the call sends and plays, in `where`: name and whether they work. */
const media = (page, where) =>
  page.evaluate(
    (id) =>
      Array.from(document.querySelectorAll(`#${id} button`))
        .filter((one) => /Microphone|Camera|Sound/.test(one.getAttribute('aria-label') ?? ''))
        .map(
          (one) =>
            `${one.getAttribute('aria-label')}${one.matches(':disabled') ? ', disabled' : ''}`
        ),
    where
  );
/** The page renders a change a moment after it was told of it. */
const shows = async (page, where, expected, what) => {
  let shown = await media(page, where);
  for (let i = 0; i < 40 && shown.join() !== expected.join(); i += 1) {
    await page.waitForTimeout(50);
    shown = await media(page, where);
  }
  assert.deepEqual(shown, expected, what);
};
const call = (page, what, ...given) =>
  page.evaluate(([name, args]) => window.callShareHarness[name](...args), [what, given]);
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const HELD = ['Unmute Microphone, disabled', 'Turn On Sound, disabled', 'Turn On Camera, disabled'];

try {
  const errors = [];
  for (const { width, userAgent } of [
    { width: 1280 },
    { width: 390 },
    { width: 390, userAgent: ANDROID },
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, userAgent });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/tests/call-share.html`);
    await page.waitForFunction(() => window.callShareHarness !== undefined);
    await call(page, 'mount', false);
    // The user is heard, and the camera is on.
    await call(page, 'report', true, false);
    await page.locator('#view button[aria-label="Turn On Camera"]').click();
    await call(page, 'report', true, true);
    await call(page, 'sent');
    const on = ['Mute Microphone', 'Turn Off Sound', 'Turn Off Camera'];
    await shows(page, 'view', on);

    await call(page, 'hold');
    const notice = page.locator('#view').getByTestId('held-call');
    await notice
      .getByText(
        userAgent
          ? 'It resumes automatically when your phone call ends.'
          : 'This call is on hold until your phone call ends.'
      )
      .waitFor();
    await page.locator('#status').getByTestId('held-call').getByText('Call on hold').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Resume now' }).count(), userAgent ? 0 : 2);
    assert.deepEqual(await call(page, 'sent'), [{ audio_enabled: false, video_enabled: false }]);
    await call(page, 'report', false, false);
    await shows(page, 'view', HELD, 'nothing is on or can be switched');
    await shows(page, 'status', HELD, 'nor in the bar');
    const box = await notice.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `${width}: the notice fits`);
    if (!userAgent) {
      const resume = await notice.getByRole('button', { name: 'Resume now' }).boundingBox();
      assert.ok(resume.x + resume.width <= width, `${width}: and its button`);
    }

    await call(page, 'resume');
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(await call(page, 'sent'), [{ audio_enabled: true, video_enabled: true }]);
    await call(page, 'report', true, true);
    await shows(page, 'view', on, 'all is as it was');
    await shows(page, 'status', on);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('call-held: a held call is silent, says so, and goes on as it was');
} finally {
  await browser.close();
}
