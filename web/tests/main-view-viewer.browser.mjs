// The picture viewer over the whole app on the mock backend: looking closer,
// moving, going from picture to picture and back to the message. The pictures
// are made in `support/mediaFiles.mjs`; where they stand is read as an eye
// would, in pixels of the window.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, message, picture, pictureContent, say } from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

/** Puts pictures of these sizes into the room, side by side, and opens one. */
const viewerOn = async (view, pictures, first = Object.keys(pictures)[0]) => {
  const { page, over } = view;
  const server = await mediaServer(page);
  await view.message(TIDES).waitFor();
  const messages = Object.entries(pictures).map(([name, [w, h]]) => {
    if (w > 0) server.has(name, picture(w, h));
    return message(name, pictureContent(name, { w: w || 300, h: h || 300, size: 1000 }));
  });
  await say(view, ...messages);
  const inMessage = view.timeline.getByTitle(`${first}.png`);
  await inMessage.click();
  // The large one, not its small copy in the strip below.
  const large = over.locator('img').first();
  const button = (label) => over.getByRole('button', { name: label, exact: true });
  await large.waitFor();
  const place = async () => {
    const { x, y, width, height } = await large.boundingBox();
    // Its middle, and its width.
    return [Math.round(x + width / 2), Math.round(y + height / 2), width];
  };
  /** Waits until the picture has stopped moving, and says where it is. */
  const settled = async () => {
    let last = await place();
    for (let still = 0; still < 3; ) {
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(40);
      // eslint-disable-next-line no-await-in-loop
      const next = await place();
      still = next.join() === last.join() ? still + 1 : 0;
      last = next;
    }
    return last;
  };
  /** Waits until this picture is the one shown. */
  const shows = async (name) =>
    eventually(
      () => large.evaluate((one) => (one.complete && one.naturalWidth > 0 ? one.alt : '')),
      `${name}.png`
    );
  await shows(first);
  return {
    server,
    inMessage,
    large,
    button,
    settled,
    shows,
    zoom: (percent) => over.getByText(`${percent}%`, { exact: true }).waitFor(),
  };
};

await mainViewSuite((check) => {
  check('an enlarged picture moves as far as the pointer', { at }, async (view) => {
    const { page } = view;
    const { large, button, settled, zoom } = await viewerOn(view, { one: [1200, 800] });
    const [x, y, width] = await settled();
    await large.dblclick();
    await zoom(200);
    const enlarged = await settled();
    assert.deepEqual(enlarged.slice(0, 2), [x, y]);
    assert.equal(Math.round((enlarged[2] / width) * 100), 200);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y - 40, { steps: 6 });
    await page.mouse.up();
    assert.deepEqual((await settled()).slice(0, 2), [x + 60, y - 40]);
    // Let go, it stays.
    await page.mouse.move(x - 100, y + 100, { steps: 4 });
    assert.deepEqual((await settled()).slice(0, 2), [x + 60, y - 40]);
    // The other buttons of the mouse hold nothing.
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(x, y, { steps: 4 });
    await page.mouse.up({ button: 'right' });
    assert.deepEqual((await settled()).slice(0, 2), [x + 60, y - 40]);
    // At its own size it stands in the middle again, and stays there.
    await large.dblclick();
    await zoom(100);
    assert.deepEqual((await settled()).slice(0, 3), [x, y, width]);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 4 });
    await page.mouse.up();
    assert.deepEqual((await settled()).slice(0, 2), [x, y]);
    assert.equal(await button('Next image').isDisabled(), true, 'the only picture');
  });

  check('the zoom goes by steps, up to five times and back', { at }, async (view) => {
    const { page } = view;
    const { button, settled, zoom } = await viewerOn(view, { one: [1200, 800] });
    const [x, y] = await settled();
    for (let press = 0; press < 25; press += 1) await button('Zoom In').click();
    await zoom(500);
    for (let press = 0; press < 20; press += 1) await button('Zoom Out').click();
    await zoom(100);
    const [, , width] = await settled();
    // A notch of the wheel is a step.
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -100);
    await zoom(120);
    await page.mouse.wheel(0, 100);
    await zoom(100);
    // A touchpad tells of every little way: as far together, one step.
    for (let part = 0; part < 20; part += 1) await page.mouse.wheel(0, -4);
    await zoom(120);
    await button('Zoom Out').click();
    await zoom(100);
    assert.equal((await settled())[2], width);
  });

  check('the next picture is shown whole', { at }, async (view) => {
    const { page } = view;
    const { large, settled, shows, zoom } = await viewerOn(view, {
      one: [1200, 800],
      two: [900, 600],
    });
    const [x, y] = await settled();
    await large.dblclick();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 90, y + 90, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.press('ArrowRight');
    await shows('two');
    await zoom(100);
    assert.deepEqual((await settled()).slice(0, 2), [x, y]);
  });

  check('a picture that is broken says so, and the others go on', { at }, async (view) => {
    const { page, over } = view;
    const pictures = { one: [1200, 800], hurt: [0, 0], three: [900, 600] };
    const { server, button, shows } = await viewerOn(view, pictures);
    // It starts as a picture does and goes on as none.
    const nonsense = Buffer.concat([picture(10, 10).subarray(0, 8), Buffer.alloc(400, 7)]);
    server.has('hurt', nonsense);
    await page.keyboard.press('ArrowRight');
    const failure = over.getByText('The image could not be loaded.');
    await failure.waitFor();
    assert.equal(await over.locator('img[alt="hurt.png"]').count(), 0, 'no broken picture');
    server.has('hurt', picture(700, 500));
    await button('Next image').click();
    await shows('three');
    assert.equal(await failure.count(), 0);
  });

  check('what the picture is, beside it, and copying it', { at }, async (view) => {
    const { page, over } = view;
    const { button, shows } = await viewerOn(view, { one: [1200, 800], two: [900, 600] });
    await button('Show Metadata').click();
    const panel = over.getByRole('complementary', { name: 'Image metadata' });
    await panel.getByText('1200', { exact: false }).first().waitFor();
    const copy = panel.getByRole('button', { name: 'Copy Name', exact: true });
    // Offered on the line under the pointer.
    await panel.getByText('Name', { exact: true }).hover();
    await copy.click();
    await view.copies('one.png');
    await panel.getByRole('button', { name: 'Copied Name', exact: true }).waitFor();
    // Said for a moment only, and not of the next picture.
    await page.keyboard.press('ArrowRight');
    await shows('two');
    await copy.waitFor();
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('Refused'));
      document.execCommand = () => false;
    });
    await copy.click();
    await page.waitForTimeout(150);
    assert.equal(await copy.count(), 1, 'it does not say that it was copied');
  });

  check(
    'where media waits to be asked for, the strip asks for nothing',
    { at, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      const { page, over, timeline } = view;
      const server = await mediaServer(page);
      await view.message(TIDES).waitFor();
      const names = ['one', 'two', 'three'];
      names.forEach((name) => server.has(name, picture(600, 400)));
      const info = { w: 600, h: 400, size: 1000 };
      await say(view, ...names.map((name) => message(name, pictureContent(name, info))));
      await timeline.getByRole('button', { name: 'View', exact: true }).nth(1).click();
      await timeline.getByTitle('two.png').click();
      const large = over.locator('img').first();
      await large.waitFor();
      const tile = (name) => over.getByRole('button', { name: `${name}.png`, exact: true });
      await tile('two').locator('img').waitFor();
      await page.waitForTimeout(300);
      const others = () => server.asked.filter((one) => !one.startsWith('two'));
      assert.deepEqual(others(), []);
      assert.equal(await tile('one').innerText(), 'one.png', 'the others by their name');
      // One that is chosen there is asked for, and then has its tile too.
      await tile('three').click();
      await tile('three').locator('img').waitFor();
      assert.equal(others().includes('three'), true);
      assert.equal(
        others().some((one) => one.startsWith('one')),
        false
      );
    }
  );
});
