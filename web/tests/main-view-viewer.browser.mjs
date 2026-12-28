// The picture viewer over the whole app on the mock backend: looking closer,
// moving, going from picture to picture and back to the message. The pictures
// are made in `support/mediaFiles.mjs`; where they stand is read as an eye
// would, in pixels of the window.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, message, picture, pictureContent, say } from './support/mediaFiles.mjs';
import { fingerOn } from './support/touch.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

/** Says that the picture is about where it should be, and as wide. */
const near = (seen, wanted, what) =>
  seen.forEach((value, index) =>
    assert.ok(Math.abs(value - wanted[index]) < 1.5, `${what}: ${seen} instead of ${wanted}`)
  );

/**
 * Tells `on` what WebKit tells of a pinch on a touchpad, made up: no other
 * browser tells it, and no test can move a touchpad's fingers. Says whether
 * the browser was kept from zooming the page.
 */
const tellPinch = (on, type, scale, point) =>
  on.evaluate(
    (one, event) =>
      !one.dispatchEvent(
        Object.assign(new Event(event.type, { bubbles: true, cancelable: true }), event.told)
      ),
    { type, told: { scale, clientX: point[0], clientY: point[1] } }
  );

/** Puts pictures of these sizes into the room, side by side, and opens one. */
const viewerOn = async (view, pictures, first = Object.keys(pictures)[0]) => {
  const { page } = view;
  // On a phone it is a page of its own.
  const over = view.over.or(page.getByRole('dialog', { name: 'Attachment' }));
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
  /** The same two frames from now: what follows a hand does not come after it. */
  const now = () =>
    large.evaluate(
      (one) =>
        new Promise((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const box = one.getBoundingClientRect();
              resolve([box.x + box.width / 2, box.y + box.height / 2, box.width]);
            })
          );
        })
    );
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
    now,
    shows,
    zoom: (percent) =>
      over
        .getByRole('button', { name: `Toggle zoom, currently ${percent}%`, exact: true })
        .waitFor(),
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

  check('from picture to picture, and back to the message', { at }, async (view) => {
    const { page, over, timeline } = view;
    const pictures = { one: [1200, 800], two: [400, 900], three: [900, 600] };
    const { server, inMessage, large, button, shows } = await viewerOn(view, pictures, 'two');
    const place = await inMessage.boundingBox();
    // Keys, the sides of the picture, and the strip below.
    await page.keyboard.press('ArrowLeft');
    await shows('one');
    assert.equal(await button('Previous image').isDisabled(), true);
    await page.keyboard.press('ArrowLeft');
    await button('Next image').click();
    await shows('two');
    await button('three.png').click();
    await shows('three');
    assert.equal(await button('three.png').getAttribute('aria-current'), 'true');
    assert.equal(await button('Next image').isDisabled(), true);
    // The one before stays until the next is there.
    server.has('late', picture(500, 500));
    const release = server.holds('late');
    await say(view, message('late', pictureContent('late', { w: 500, h: 500 })));
    await button('late.png').waitFor();
    await page.keyboard.press('ArrowRight');
    await over.getByText('Loading image...').waitFor();
    assert.equal(await large.getAttribute('alt'), 'three.png');
    release();
    await shows('late');
    // One that is deleted meanwhile is not shown on.
    await view.world('remove', '!harbor:example.org', '$late');
    await large.waitFor({ state: 'detached' });

    for (const leave of [
      () => page.keyboard.press('Escape'),
      () => button('Close image viewer').click(),
      () => page.mouse.click(20, 400),
    ]) {
      await inMessage.click();
      await shows('two');
      await leave();
      await large.waitFor({ state: 'detached' });
      assert.deepEqual(await inMessage.boundingBox(), place, 'the messages stand where they were');
    }
    await view.sees(timeline);
  });

  check('a picture that is gone can be tried again', { at }, async (view) => {
    const { over } = view;
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    // The message has its small copy, and the picture itself is lost.
    server.has('thumb', picture(300, 200));
    server.refuses('one', 404);
    await say(
      view,
      message(
        'one',
        pictureContent('one', {
          w: 600,
          h: 400,
          size: 1000,
          thumbnail_url: 'mxc://example.org/thumb',
          thumbnail_info: { mimetype: 'image/png', w: 300, h: 200 },
        })
      )
    );
    await view.timeline.getByTitle('one.png').click();
    await over.getByText('The image could not be loaded.').waitFor();
    server.has('one', picture(600, 400));
    await over.getByRole('button', { name: 'Try again', exact: true }).click();
    await over.getByText('The image could not be loaded.').waitFor({ state: 'detached' });
    await eventually(
      () =>
        over
          .locator('img')
          .first()
          .evaluate((one) => one.naturalWidth),
      600
    );
  });

  /** The buttons above the picture, from left to right, as they are called. */
  const above = async (view) => {
    const header = view.page.locator('header', {
      has: view.page.getByRole('button', { name: 'Zoom In', exact: true }),
    });
    const buttons = await header.getByRole('button').all();
    return Promise.all(
      buttons.map(async (one) => (await one.getAttribute('aria-label')) ?? (await one.innerText()))
    );
  };

  check('what stands above a picture, and what of it is remembered', { at }, async (view) => {
    const { page, over } = view;
    const { inMessage, large, button, shows, zoom } = await viewerOn(view, {
      one: [1200, 800],
      two: [900, 600],
    });
    await over.locator('header').getByText('one.png', { exact: true }).waitFor();
    assert.deepEqual(await above(view), [
      'Close image viewer',
      'Zoom Out',
      'Toggle zoom, currently 100%',
      'Zoom In',
      'Hide Gallery',
      'Show Metadata',
      'Download',
    ]);
    // The percentage goes to twice the size, and from anywhere else back to one.
    await over.locator('header').getByText('100%', { exact: true }).click();
    await zoom(200);
    await button('Zoom In').click();
    await button('Toggle zoom, currently 220%').click();
    await zoom(100);
    await button('Zoom Out').click();
    await zoom(80);
    await button('Toggle zoom, currently 80%').click();
    await zoom(100);
    await button('Hide Gallery').click();
    await button('two.png').waitFor({ state: 'detached' });
    await button('Show Metadata').click();
    await over.getByRole('complementary', { name: 'Image metadata' }).waitFor();
    await button('Zoom In').click();
    await zoom(120);
    await page.keyboard.press('Escape');
    await large.waitFor({ state: 'detached' });
    await inMessage.click();
    await shows('one');
    await zoom(100);
    assert.deepEqual((await above(view)).slice(4), ['Show Gallery', 'Hide Metadata', 'Download']);
    await over.getByRole('complementary', { name: 'Image metadata' }).waitFor();
    assert.equal(await button('two.png').count(), 0);
  });

  check('on a phone the same buttons are icons with a name', { at, phone: true }, async (view) => {
    const { button, large, shows, zoom } = await viewerOn(view, {
      one: [1200, 800],
      two: [900, 600],
    });
    assert.deepEqual(await above(view), [
      'Close image viewer',
      'Zoom Out',
      'Toggle zoom, currently 100%',
      'Zoom In',
      'Hide gallery',
      'Show metadata',
      'Download image',
    ]);
    // In one row, none smaller than it was or over another.
    // Measured one after another: once more if the row moved meanwhile.
    const middle = ({ y, height }) => y + height / 2;
    let boxes = [];
    await eventually(async () => {
      boxes = await Promise.all((await above(view)).map((name) => button(name).boundingBox()));
      return boxes.every((box) => Math.abs(middle(box) - middle(boxes[0])) < 1.5);
    }, true);
    boxes.forEach((box, index) => {
      assert.ok(box.width > 33.5 && box.height > 33.5, `${index}: ${box.width} by ${box.height}`);
      const next = boxes[index + 1];
      if (next) assert.ok(box.x + box.width <= next.x + 0.5, `${index} beside the next`);
    });
    // Where they do not fit, those for the zoom stand in a row of their own below.
    const { page } = view;
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 300, height: wide.height });
    const under = async (name) => {
      const [box, close] = await Promise.all(
        [name, 'Close image viewer'].map((one) => button(one).boundingBox())
      );
      return box.y >= close.y + close.height - 1;
    };
    await eventually(() => under('Zoom In'), true);
    assert.equal(await under('Zoom Out'), true);
    assert.equal(await under('Download image'), false);
    await page.setViewportSize(wide);
    await eventually(() => under('Zoom In'), false);
    await button('Toggle zoom, currently 100%').tap();
    await zoom(200);
    await button('Toggle zoom, currently 200%').tap();
    await zoom(100);
    await button('Hide gallery').tap();
    await button('Show gallery').tap();
    await button('two.png').tap();
    await shows('two');
    await button('Close image viewer').tap();
    await large.waitFor({ state: 'detached' });
  });

  [
    [100, 'Download'],
    [125, 'Download'],
    [150, 'Download image'],
  ].forEach(([pageZoom, download]) =>
    check(
      `the buttons go by the room there is at the text size: ${pageZoom} %`,
      { at, settings: { pageZoom }, screen: { viewport: { width: 1100, height: 900 } } },
      async (view) => {
        const { button } = await viewerOn(view, { one: [1200, 800] });
        assert.equal((await above(view)).at(-1), download);
        const { x, width } = await button(download).boundingBox();
        assert.ok(x + width <= 1100, 'in the window');
      }
    )
  );

  check('Download saves the picture that was sent', { at }, async (view) => {
    const { page } = view;
    const { button } = await viewerOn(view, { one: [1200, 800] });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      button('Download').click(),
    ]);
    assert.match(download.suggestedFilename(), /^one.*\.png$/);
    const chunks = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).equals(picture(1200, 800)), true);
  });

  check('a covered picture stays covered in the viewer', { at }, async (view) => {
    const { page, over } = view;
    const server = await mediaServer(page);
    await view.message(TIDES).waitFor();
    server.has('one', picture(600, 400));
    server.has('secret', picture(600, 400));
    const spoiler = { 'page.codeberg.everypizza.msc4193.spoiler': true };
    const info = { w: 600, h: 400, size: 1000 };
    await say(
      view,
      message('one', pictureContent('one', info)),
      message('secret', pictureContent('secret', info, spoiler))
    );
    await view.timeline.getByTitle('one.png').click();
    await over.locator('img').first().waitFor();
    await page.keyboard.press('ArrowRight');
    const reveal = over.getByRole('button', { name: 'Reveal', exact: true });
    await reveal.waitFor();
    const covered = () =>
      over
        .locator('img')
        .first()
        .evaluate((one) => getComputedStyle(one).filter);
    assert.match(await covered(), /blur/);
    await reveal.click();
    assert.equal(await covered(), 'none');
    await page.keyboard.press('Escape');
    // The message agrees.
    await view.timeline.getByTitle('secret.png').hover();
    await view.timeline.getByRole('button', { name: 'Re-hide', exact: true }).waitFor();
    assert.equal(await view.timeline.getByText('Spoiler', { exact: true }).count(), 0);
  });

  check('by finger: closer, aside, and on to the next', { at, phone: true }, async (view) => {
    const { page } = view;
    const pictures = { one: [1200, 800], two: [900, 600] };
    const { inMessage, settled, shows, zoom } = await viewerOn(view, pictures);
    const touch = await fingerOn(page);
    const swipe = async ([x, y], [toX, toY]) => {
      await touch('touchStart', [x, y]);
      for (let step = 1; step <= 5; step += 1) {
        await touch('touchMove', [x + ((toX - x) * step) / 5, y + ((toY - y) * step) / 5]);
      }
      await touch('touchEnd');
    };
    const [x, y] = await settled();
    // The fingers are at whole pixels, the middle of the picture may be between two.
    const middleAt = async (...wanted) => {
      const seen = await settled();
      assert.ok(
        wanted.every((value, index) => Math.abs(seen[index] - value) <= 1),
        `${seen.slice(0, 2)} instead of ${wanted}`
      );
    };
    // Two fingers drawn apart, twice as far.
    await touch('touchStart', [x - 40, y], [x + 40, y]);
    for (const way of [50, 60, 70, 80]) await touch('touchMove', [x - way, y], [x + way, y]);
    await touch('touchEnd');
    await zoom(200);
    await middleAt(x, y);
    // One finger moves it, as far as the finger goes.
    await swipe([x, y], [x + 40, y + 30]);
    await middleAt(x + 40, y + 30);
    await shows('one');
    // Together again it is whole, and a finger turns to the next.
    await touch('touchStart', [x - 80, y], [x + 80, y]);
    for (const way of [70, 60, 50, 40]) await touch('touchMove', [x - way, y], [x + way, y]);
    await touch('touchEnd');
    await zoom(100);
    await swipe([x + 100, y], [x - 100, y]);
    await shows('two');
    await swipe([x - 100, y], [x + 100, y]);
    await shows('one');
    // Back leads to the message, not out of the room.
    await page.goBack();
    await view.sees(inMessage);
    await page.getByRole('dialog', { name: 'Attachment' }).waitFor({ state: 'detached' });
  });

  check('two fingers hold the picture where they are', { at, phone: true }, async (view) => {
    const { page } = view;
    const { settled, now, shows, zoom } = await viewerOn(view, {
      one: [1200, 800],
      two: [900, 600],
    });
    const touch = await fingerOn(page);
    const [x, y, width] = await settled();
    /** Where the picture is once the point `from` of it is at `to`, `times` as large. */
    const held = (seen, from, to, times) => [
      to[0] + (seen[0] - from[0]) * times,
      to[1] + (seen[1] - from[1]) * times,
      seen[2] * times,
    ];
    const around = (middle, way, turn = 0) => [
      [middle[0] - way, middle[1] - turn],
      [middle[0] + way, middle[1] + turn],
    ];

    // Beside its middle, apart and aside at once, with a turn.
    const first = [x + 50, y + 30];
    const start = [x, y, width];
    await touch('touchStart', ...around(first, 40));
    for (const step of [1, 2, 3, 4, 5]) {
      const middle = [first[0] - 6 * step, first[1] + 4 * step];
      const [way, turn] = [40 + 8 * step, 5 * step];
      await touch('touchMove', ...around(middle, way, turn));
      const times = Math.hypot(way, turn) / 40;
      near(await now(), held(start, first, middle, times), `step ${step}`);
    }
    const large1 = await now();
    await touch('touchEnd');
    near(await settled(), large1, 'let go, it stays');

    // Put down again elsewhere, nothing jumps, and it is held there.
    const second = [x - 30, y - 20];
    await touch('touchStart', ...around(second, 60));
    near(await now(), large1, 'taken again');
    await touch('touchMove', ...around(second, 45));
    near(await now(), held(large1, second, second, 0.75), 'smaller');

    // One finger moves it as soon as it is alone, and turns to no other picture.
    await touch('touchEnd');
    await touch('touchStart', [x, y], [x + 60, y]);
    const [, , wide] = await now();
    const back = (60 * width) / wide;
    await touch('touchMove', [x, y], [x + back, y]);
    await touch('touchEnd');
    await zoom(100);
    near(await settled(), start, 'whole again');
    await shows('one');
  });

  check('a pinch on a touchpad goes about the pointer', { at }, async (view) => {
    const { page } = view;
    const { large, button, settled, now, zoom } = await viewerOn(view, { one: [1200, 800] });
    const [x, y, width] = await settled();
    const pointer = [x + 120, y - 60];
    const about = (times) => [x - 120 * (times - 1), y + 60 * (times - 1), width * times];
    assert.ok(await tellPinch(large, 'gesturestart', 1, pointer), 'the page is not zoomed');
    for (const scale of [1.2, 1.5, 2.1, 1.7]) {
      assert.ok(await tellPinch(large, 'gesturechange', scale, pointer), 'the page is not zoomed');
      near(await now(), about(scale), `${scale} times`);
    }
    await tellPinch(large, 'gestureend', 1.7, pointer);
    near(await settled(), about(1.7), 'let go, it stays');
    // The next pinch goes on from there, up to five times, and back.
    await tellPinch(large, 'gesturestart', 1, pointer);
    await tellPinch(large, 'gesturechange', 9, pointer);
    await zoom(500);
    // A step from just below that ends there.
    await tellPinch(large, 'gesturechange', 4.9 / 1.7, pointer);
    await zoom(490);
    await button('Zoom In').click();
    await zoom(500);
    await tellPinch(large, 'gesturechange', 1 / 1.7, pointer);
    await tellPinch(large, 'gestureend', 1 / 1.7, pointer);
    await zoom(100);
    near(await settled(), [x, y, width], 'whole again');

    // Beside the picture's own part of the window it is the browser's.
    const elsewhere = page.locator('body');
    assert.equal(await tellPinch(elsewhere, 'gesturestart', 1, pointer), false);
    assert.equal(await tellPinch(elsewhere, 'gesturechange', 2, pointer), false);
    assert.equal(await tellPinch(elsewhere, 'gestureend', 2, pointer), false);
    near(await settled(), [x, y, width], 'left alone');
  });

  // Fingers on glass are told as touches, and the same once more in this way.
  check('a pinch told beside the touches counts once', { at, phone: true }, async (view) => {
    const { page } = view;
    const { large, settled, now } = await viewerOn(view, { one: [1200, 800] });
    const [x, y, width] = await settled();
    const touch = await fingerOn(page);
    await touch('touchStart', [x - 40, y], [x + 40, y]);
    assert.ok(
      await tellPinch(large, 'gesturestart', 1, [x, y]),
      'the page is not zoomed by fingers either'
    );
    await touch('touchMove', [x - 60, y], [x + 60, y]);
    await tellPinch(large, 'gesturechange', 3, [x, y]);
    near(await now(), [x, y, width * 1.5], 'as far as the fingers');
    await touch('touchEnd');
    await tellPinch(large, 'gestureend', 3, [x, y]);
    near(await settled(), [x, y, width * 1.5], 'and so it stays');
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
