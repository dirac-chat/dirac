// The Christmas theme in the whole app, on the mock backend: the tree at the
// foot of the rail that turns it, the snow and the crystal over the tree that
// turns that alone, what they may not change, and their end.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, message, picture, pictureContent, say } from './support/mediaFiles.mjs';

const now = Date.UTC(2026, 11, 24, 15, 0, 0);
const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const on = 'html[data-christmas]';

const tree = (view) => view.button('Christmas theme');
const isOn = (view) => view.page.evaluate(() => 'christmas' in document.documentElement.dataset);
const pressed = (view) => tree(view).getAttribute('aria-pressed');
/** The names of the theme's animations that run now. */
const moving = (view) =>
  view.page.evaluate(() =>
    document
      .getAnimations()
      .filter(({ playState }) => playState === 'running')
      .map((one) => (one instanceof CSSAnimation ? one.animationName : ''))
      .filter((name) => /christmas/i.test(name))
  );

/** Snow falls from here on however slow the machine is, as it does on a quick one. */
const letItSnow = async (view) => {
  const steady = () => Reflect.set(window, 'steadySnow', true);
  await view.context.addInitScript(steady);
  await view.page.evaluate(steady);
};
/** The control of the snow alone, over the tree. */
const crystal = (view) => view.button('Snowfall');
/** What there is of the snow: `flakes`, `heaps` by what they lie on, and whether it is `running`. */
const snowfall = (view) => view.page.evaluate(() => Reflect.get(window, 'snowfall') ?? null);
const snowing = async (view) => (await snowfall(view))?.running ?? false;
/** Waits until the snow has looked at what stands in the window now. */
const looked = async (view) => {
  const { looks } = await snowfall(view);
  // The first look may have begun before; whatever changes leads to the next.
  const change = () => {
    const root = document.getElementById('root');
    root.append('');
    root.lastChild.remove();
  };
  const again = async () => {
    await view.page.evaluate(change);
    return (await snowfall(view)).looks > looks + 1;
  };
  await eventually(again, true, 'the snow looked');
};
/** The places of the window where none can fall: no drawing of the snow is there. */
const bare = (view) =>
  view.page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('[data-snow=fall]')).map((one) =>
      one.getBoundingClientRect()
    );
    const found = [];
    for (let y = 6; y < window.innerHeight; y += 12) {
      for (let x = 6; x < window.innerWidth; x += 12) {
        const snows = boxes.some(
          ({ left, top, right, bottom }) => left <= x && right >= x && top <= y && bottom >= y
        );
        if (!snows) found.push(`${x} ${y}`);
      }
    }
    return found;
  });
/** Everything the snow has put into the page: its drawings, and its marks on other elements. */
const ofSnow = (view) =>
  view.page
    .locator(
      '[data-snow], [data-snow-under], [data-snow-beside], [data-snow-ground], [data-snow-clear]'
    )
    .count();

/** Every element of the app with its place, and each list with how far it is scrolled. */
const layout = (view) =>
  view.page.evaluate(() => {
    const corner = document.querySelector('[data-christmas-tab]').parentElement;
    return (
      Array.from(document.querySelectorAll('#root *'))
        // What moves by itself is the tree, and the snow that lies and falls.
        .filter((element) => !element.closest('[data-christmas-tab] svg, [data-snow]'))
        // The crystal takes its place over the tree from the rail's list.
        .filter((element) => !corner.contains(element) || element.closest('[data-christmas-tab]'))
        .map((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const list = element.matches(
            '[data-testid="rail-scroll"], :has(> [data-testid="rail-scroll"])'
          );
          return [element.tagName, x, y, width, list ? '' : height, element.scrollTop].join(' ');
        })
    );
  });

/** The same once nothing moves by itself any more. */
const atRest = async (view) => {
  let last = await layout(view);
  await eventually(async () => {
    const before = last;
    last = await layout(view);
    return last.join() === before.join();
  }, true);
  return last;
};

/**
 * The hats of the pictures in sight, those of them that something cuts (a
 * box around them that hides what stands out of it), and the text they cover.
 */
const hats = (view) =>
  view.page.evaluate(() => {
    const all = [];
    const cut = [];
    const covered = [];
    const lines = [];
    const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(words.currentNode);
      for (const box of range.getClientRects()) {
        if (box.width > 0) lines.push({ box, node: words.currentNode });
      }
    }
    document.querySelectorAll('body *').forEach((element) => {
      const hat = getComputedStyle(element, '::after');
      if (hat.getPropertyValue('--christmas-hat') !== 'worn') return;
      const frame = element.getBoundingClientRect();
      const left = frame.left + parseFloat(hat.left);
      const top = frame.top + parseFloat(hat.top);
      const box = {
        left,
        top,
        right: left + parseFloat(hat.width),
        bottom: top + parseFloat(hat.height),
      };
      const boxes = [];
      for (let up = element; up && up !== document.body; up = up.parentElement) {
        if (getComputedStyle(up).overflow !== 'visible') boxes.push(up.getBoundingClientRect());
      }
      // A picture scrolled out of its list takes its hat along.
      if (boxes.some((clip) => frame.top < clip.top || frame.bottom > clip.bottom)) return;
      const name = element.closest('[data-testid="timeline"]') ? 'message' : 'profile';
      all.push(name);
      if (
        boxes.some(
          (clip) =>
            box.left < clip.left ||
            box.top < clip.top ||
            box.right > clip.right ||
            box.bottom > clip.bottom
        )
      ) {
        cut.push(name);
      }
      // A profile lies over the messages itself.
      const near = element.closest('[data-testid="timeline"]') ?? element.parentElement;
      lines.forEach(({ box: line, node }) => {
        if (element.contains(node) || !near?.contains(node)) return;
        if (
          line.left < box.right &&
          line.right > box.left &&
          line.top < box.bottom &&
          line.bottom > box.top
        ) {
          covered.push(node.nodeValue);
        }
      });
    });
    return { all, cut, covered };
  });

await mainViewSuite((check) => {
  check('the tree stands in the lower left corner and turns the theme', { now }, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    assert.equal(await isOn(view), false, 'off until it is turned on');
    assert.equal(await pressed(view), 'false');
    const { x, y, width, height } = await tree(view).boundingBox();
    assert.ok(x + width <= 66 && y + height <= 800 && y > 800 - 66, 'in the corner');

    await tree(view).hover();
    await view.over.getByText('Christmas theme', { exact: true }).waitFor();
    await tree(view).click();
    await page.locator(on).waitFor({ state: 'attached' });
    assert.equal(await pressed(view), 'true');
    const snow = page.getByTestId('christmas-flurry');
    await snow.waitFor({ state: 'attached' });
    // What is under the snow is used as ever.
    await view.row('Garden Club').click();
    await view.sees(view.message('Rain is due tonight'));

    await tree(view).focus();
    await page.keyboard.press('Enter');
    assert.equal(await isOn(view), false, 'off at once');
    assert.equal(await pressed(view), 'false');
    assert.equal(await snow.count(), 0, 'and the snow with it');
  });

  check('it is kept over a reload, and in every tab at once', { now }, async (view) => {
    const { page, context } = view;
    await tree(view).click();
    await page.reload();
    await tree(view).waitFor();
    assert.deepEqual([await isOn(view), await pressed(view)], [true, 'true']);
    assert.equal(await page.getByTestId('christmas-flurry').count(), 0, 'no snow at a start');

    const other = await context.newPage();
    await other.goto(page.url());
    const itsTree = other.getByRole('button', { name: 'Christmas theme', exact: true });
    await itsTree.waitFor();
    assert.equal(await other.locator(on).count(), 1);
    await itsTree.click();
    await eventually(() => isOn(view), false, 'turned off in the other tab');
    await eventually(() => pressed(view), 'false');
    await tree(view).click();
    await other.locator(on).waitFor({ state: 'attached' });
    assert.equal(
      await other.getByTestId('christmas-flurry').count(),
      0,
      'snow where it is pressed'
    );
    await other.close();
  });

  check('it snows with the theme, and the crystal turns that alone', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    const loaded = [];
    page.on('request', (request) => {
      if (/snowfall/i.test(request.url())) loaded.push(request.url());
    });
    await page.reload();
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await page.waitForTimeout(500);
    assert.deepEqual([await crystal(view).count(), await ofSnow(view), loaded], [0, 0, []]);

    await tree(view).click();
    await crystal(view).waitFor();
    assert.ok(loaded.length > 0, 'loaded with the theme');
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'true', 'on by itself');
    // Under the pointer the tree stands a little to the right.
    await page.mouse.move(700, 5);
    const boxes = () => Promise.all([crystal(view), tree(view)].map((one) => one.boundingBox()));
    await eventually(async () => {
      const [own, its] = await boxes();
      return [own.x - its.x, own.width - its.width, own.height - its.height];
    }, [0, 0, 0]);
    const [above, under] = await boxes();
    assert.ok(above.y + above.height <= under.y && under.y - above.y < 60, 'right above it');
    await crystal(view).hover();
    await view.over.getByText('Snowfall', { exact: true }).waitFor();
    await eventually(async () => {
      const { flakes, heaps, running } = (await snowfall(view)) ?? {};
      return [flakes > 20, heaps?.composer, heaps?.header > 0, running];
    }, [true, 1, true, true]);

    await crystal(view).click();
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
    assert.ok((await ofSnow(view)) > 0, 'it melts, and is not cut off');
    await eventually(() => ofSnow(view), 0);
    assert.equal(await snowfall(view), null);
    assert.equal(await isOn(view), true, 'the theme stays');

    await crystal(view).focus();
    await page.keyboard.press('Enter');
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'true');
    await eventually(() => snowing(view), true);
    await page.keyboard.press('Space');
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
    // Turned on again before it was gone, it goes on.
    await page.keyboard.press('Space');
    await page.waitForTimeout(6000);
    assert.equal(await snowing(view), true);

    await tree(view).click();
    assert.equal(await crystal(view).count(), 0, 'gone with the theme');
    await eventually(() => ofSnow(view), 0, 'and leaves nothing behind');
    assert.equal(await snowfall(view), null);
  });

  check('where the snow was turned off it stays off, in every tab', { now }, async (view) => {
    const { page, context } = view;
    await letItSnow(view);
    await tree(view).click();
    await crystal(view).click();
    await page.reload();
    await crystal(view).waitFor();
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
    await page.waitForTimeout(600);
    assert.deepEqual([await isOn(view), await ofSnow(view)], [true, 0]);

    const other = await context.newPage();
    await other.goto(page.url());
    const its = other.getByRole('button', { name: 'Snowfall', exact: true });
    await its.click();
    await eventually(() => crystal(view).getAttribute('aria-pressed'), 'true');
    await other.close();
    await page.bringToFront();
    await eventually(() => snowing(view), true);
    // The theme turned off and on again does not turn on what was off.
    await crystal(view).click();
    await tree(view).click();
    await tree(view).click();
    assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
  });

  check('the snow is behind everything, and nothing is under it', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    // What answers to a press at each of so many places, all over the window.
    const answers = () =>
      page.evaluate(() => {
        const found = [];
        for (let y = 4; y < window.innerHeight; y += 12) {
          for (let x = 4; x < window.innerWidth; x += 16) {
            const element = document.elementFromPoint(x, y);
            if (element?.closest('[data-snow]')) found.push(`snow at ${x} ${y}`);
            // The crystal takes its place over the tree.
            else if (x > 66 || y < window.innerHeight - 130) {
              found.push(`${x} ${y} ${element?.getAttribute('data-place')}`);
            }
          }
        }
        return found;
      });
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      document.querySelectorAll('#root *').forEach((element, index) => {
        element.setAttribute('data-place', String(index));
      });
    });
    const before = await answers();
    await tree(view).evaluate((button) => button.click());
    await eventually(async () => (await snowfall(view))?.heaps.composer, 1);
    assert.deepEqual(await answers(), before);

    const words = view.message('See you at the pier');
    const { x, y, width, height } = await words.boundingBox();
    await page.mouse.move(x + 1, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width - 1, y + height / 2, { steps: 8 });
    await page.mouse.up();
    assert.equal(
      await page.evaluate(() => window.getSelection().toString().trim()),
      'See you at the pier'
    );
    await page.keyboard.press('Escape');
    // A press on the snow over the message box goes to the message there.
    const box = await view.composer.boundingBox();
    await page.mouse.click(box.x + 200, box.y - 16);
    await view.composer.click();
    await page.keyboard.type('It snows');
    await page.keyboard.press('Enter');
    await view.sees(view.message('It snows'));
    assert.equal(await page.locator('[data-snow]:not([aria-hidden=true])').count(), 0);
  });

  check('snow lies on what stands there, and goes with it', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    const server = await mediaServer(page);
    server.has('berth', picture(480, 300));
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await say(view, message('berth', pictureContent('berth', { w: 480, h: 300 })));
    await tree(view).click();
    await page.mouse.move(700, 5);
    await eventually(async () => {
      const { heaps } = (await snowfall(view)) ?? {};
      return [heaps?.composer, heaps?.card, heaps?.tile > 0, heaps?.line > 0];
    }, [1, 1, true, true]);
    // It moves with the message it lies on, as the browser moves that.
    const off = () =>
      page.evaluate(() => {
        const row = document.querySelector('[data-testid=timeline] [data-snow]:not(canvas)');
        const card = Array.from(document.querySelectorAll('[data-testid=timeline] [data-item-id]'))
          .filter((one) => one.querySelector(':scope > [data-snow]'))
          .at(-1);
        const heap = card?.querySelector(':scope > [data-snow] g').getBoundingClientRect();
        const image = card?.querySelector('img')?.getBoundingClientRect();
        return row && heap && image ? Math.round(heap.bottom - image.top) : null;
      });
    const place = await off();
    assert.notEqual(place, null);
    await view.wheel(-120);
    await page.waitForTimeout(400);
    assert.equal(await off(), place);
    await view.wheel(600);

    await view.world('remove', HARBOR, '$berth');
    await eventually(async () => (await snowfall(view)).heaps.card ?? 0, 0, 'the picture is gone');
    await view.row('Garden Club').click();
    await view.sees(view.message('Rain is due tonight'));
    await eventually(async () => (await snowfall(view)).heaps.composer, 1, 'in the next room');
    await page.evaluate(() => {
      window.location.hash = '/home/';
    });
    await page.getByTestId('start-page').waitFor();
    await eventually(
      async () => (await snowfall(view)).heaps.composer ?? 0,
      0,
      'none without a box'
    );
    assert.equal(await snowing(view), true);
  });

  for (const { name, ...options } of [{ name: 'wide' }, { name: 'phone', phone: true }]) {
    check(
      `it snows all over the window, and goes on behind a sheet (${name})`,
      { now, at: `/home/${HARBOR}/`, ...options },
      async (view) => {
        const { page } = view;
        await letItSnow(view);
        await view.sees(view.message('See you at the pier'));
        await tree(view).evaluate((button) => button.click());
        // Under the message box as well, where it says who has read this far: nobody yet.
        await eventually(() => bare(view), [], 'no place without');
        const drawings = page.locator('[data-snow=fall]');
        const all = await drawings.count();
        await drawings.evaluateAll((ones) =>
          ones.forEach((one) => one.setAttribute('data-same', ''))
        );

        await page.getByRole('button', { name: 'Invite Member' }).click();
        await page.getByRole('dialog', { name: 'Invite people' }).waitFor();
        await looked(view);
        assert.deepEqual(await bare(view), [], 'behind it');
        assert.equal(await page.locator('[data-snow=fall][data-same]').count(), all, 'the same');
      }
    );
  }

  check('the snow keeps no layer of the app in sight', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    await view.openRoom('Harbor Plans');
    await tree(view).click();
    await eventually(async () => (await snowfall(view))?.heaps.composer, 1);
    const snowIn = (layer) => layer.locator('[data-snow]').count();

    // What shows the room before while one opens is hidden once nothing is in it.
    const before = page.getByTestId('timeline-handoff');
    await before.evaluate((layer) => layer.append('the room before'));
    await looked(view);
    assert.equal(await snowIn(before), 0, 'none in what stands in for a moment');
    await before.evaluate((layer) => layer.replaceChildren());
    assert.equal(await before.isVisible(), false);

    // Any other layer like it, emptied when the snow has found it and not yet drawn in it.
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent =
        '#layer { position: absolute; inset: 0; z-index: 2; background: rgb(9 9 9); } #layer:empty { display: none; }';
      document.head.append(style);
      const layer = document.createElement('div');
      layer.id = 'layer';
      layer.append('something');
      const { postMessage } = MessagePort.prototype;
      let parts = 0;
      MessagePort.prototype.postMessage = function post(...args) {
        // It measures in two tasks, and asks for each of them with this word.
        if (args[0] === 0) parts += 1;
        if (parts === 2) layer.replaceChildren();
        return postMessage.apply(this, args);
      };
      document.querySelector('[data-testid=timeline-handoff]').parentElement.append(layer);
    });
    const layer = page.locator('#layer');
    await eventually(() => layer.evaluate((one) => one.textContent), '', 'emptied');
    await looked(view);
    assert.equal(await layer.isVisible(), false, 'emptied between two tasks');

    // With snow in it, and all else taken out.
    await layer.evaluate((one) => one.append('something'));
    await eventually(async () => (await snowIn(layer)) > 0, true, 'a layer that stays gets snow');
    assert.equal(
      await layer.evaluate((one) => {
        one.lastChild.remove();
        return new Promise((resolve) => {
          requestAnimationFrame(() => resolve(getComputedStyle(one).display));
        });
      }),
      'none',
      'gone in the same frame'
    );

    for (const [room, text] of [
      ['Garden Club', 'Rain is due tonight'],
      ['Harbor Plans', 'See you at the pier'],
    ]) {
      await view.row(room).click();
      await page.waitForTimeout(600);
      await view.sees(view.message(text));
    }
  });

  check('however long one scrolls, the snow stays bounded', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    await tree(view).click();
    await view.row('Trail Notes').click();
    await view.sees(view.message('Trail note 260'));
    await eventually(() => snowing(view), true);
    let most = 0;
    let drawn = 0;
    for (let turn = 0; turn < 24; turn += 1) {
      await view.wheel(turn < 14 ? -900 : 1200);
      await page.waitForTimeout(90);
      const { flakes, crumbs, heaps } = await snowfall(view);
      assert.ok(flakes <= 1400 && crumbs <= 220, `${flakes} flakes, ${crumbs} crumbs`);
      most = Math.max(
        most,
        Object.values(heaps).reduce((sum, count) => sum + count, 0)
      );
      drawn = Math.max(drawn, await page.locator('[data-snow]').count());
    }
    assert.ok(most < 80, `${most} heaps`);
    assert.ok(drawn < 60, `${drawn} drawings`);
  });

  check('nothing falls while nobody sees it', { now }, async (view) => {
    const { page } = view;
    await letItSnow(view);
    const server = await mediaServer(page);
    server.has('berth', picture(1200, 900));
    await view.openRoom('Harbor Plans');
    await say(view, message('berth', pictureContent('berth', { w: 1200, h: 900 })));
    await tree(view).click();
    await eventually(() => snowing(view), true);
    const show = (state) =>
      page.evaluate((to) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => to });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await show('hidden');
    assert.equal(await snowing(view), false, 'hidden');
    await page.waitForTimeout(300);
    assert.equal(await snowing(view), false);
    await show('visible');
    assert.equal(await snowing(view), true);

    // So many minutes go by at once.
    const wait = (minutes) =>
      page.evaluate((by) => {
        const time = performance.now.bind(performance);
        performance.now = () => time() + by * 60_000;
      }, minutes);
    await page.mouse.move(700, 5);
    await wait(4);
    await page.waitForTimeout(3000);
    assert.equal(await snowing(view), true, 'while one reads');
    await wait(4);
    await eventually(() => snowing(view), false, 'left alone');
    await page.mouse.move(710, 5);
    await eventually(() => snowing(view), true, 'and back');
    await view.inUse(false);
    await wait(2);
    await eventually(() => snowing(view), false, 'in another window for a while');
    await view.inUse(true);
    await eventually(() => snowing(view), true);

    await view.timeline.getByRole('button', { name: /berth/ }).first().click();
    await view.over.locator('img').first().waitFor();
    await eventually(() => snowing(view), false, 'behind a picture over the window');
    await page.keyboard.press('Escape');
    await eventually(() => snowing(view), true);
  });

  check(
    'none falls behind a page that fills a phone',
    { now, phone: true, at: `/home/${HARBOR}/` },
    async (view) => {
      const { page } = view;
      await letItSnow(view);
      await view.sees(view.message('See you at the pier'));
      await tree(view).evaluate((button) => button.click());
      await eventually(() => snowing(view), true);
      await view.button('More options').click();
      await page.getByRole('button', { name: 'Room Settings', exact: true }).click();
      await page.locator('[data-mobile-fullscreen]').waitFor();
      await eventually(() => snowing(view), false);
      await page.keyboard.press('Escape');
      await eventually(() => snowing(view), true, 'and on once it is closed');
    }
  );

  check(
    'without a graphics card the snow only lies',
    {
      now,
      // WebKit on Linux, which names no card and has the snow cost the most.
      screen: {
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      },
    },
    async (view) => {
      const { page } = view;
      await page.evaluate(() => {
        const { getContext } = HTMLCanvasElement.prototype;
        HTMLCanvasElement.prototype.getContext = function asked(kind, ...more) {
          if (kind !== 'webgl2') return getContext.call(this, kind, ...more);
          const RENDERER = 1;
          const MAX_SAMPLES = 2;
          const getParameter = (name) => (name === MAX_SAMPLES ? 4 : 'Apple GPU');
          return { RENDERER, MAX_SAMPLES, getExtension: () => null, getParameter };
        };
      });
      await view.openRoom('Harbor Plans');
      await tree(view).click();
      const lying = page.locator('[data-snow=lying] path:not([d=""])');
      await eventually(async () => (await lying.count()) > 0, true);
      await page.waitForTimeout(300);
      assert.equal(await snowing(view), false);
      assert.equal(await page.locator('[data-snow=fall]').count(), 0);
      await crystal(view).click();
      await eventually(() => ofSnow(view), 0, 'and is taken away like any other');
    }
  );

  check('it greets once after a start, and then nothing moves', { now }, async (view) => {
    const { page } = view;
    // A greeting is over within seconds, on a busy machine before one could
    // look: the page notes each from its start, with what moved in it.
    await page.addInitScript(() => {
      /** @type {number[]} */
      const greetings = [];
      Reflect.set(window, 'greetings', greetings);
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (target instanceof HTMLElement && target.dataset.hello === 'true') {
            greetings.push(target.getAnimations({ subtree: true }).length);
          }
        }
      }).observe(document, { attributes: true, attributeFilter: ['data-hello'], subtree: true });
    });
    const greetings = () => page.evaluate(() => Reflect.get(window, 'greetings'));
    await page.reload();
    await eventually(async () => (await greetings()).length, 1, 'greetings');
    const [moved] = await greetings();
    assert.ok(moved > 0, 'nothing moved in the greeting');
    await page.locator('[data-christmas-tab][data-hello=true]').waitFor({ state: 'detached' });
    await eventually(() => moving(view), []);
    await view.openRoom('Harbor Plans');
    await page.waitForTimeout(1200);
    assert.deepEqual(await greetings(), [moved], 'not again');

    await tree(view).click();
    await page.mouse.move(700, 5);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.getByTestId('christmas-flurry').waitFor({ state: 'detached' });
    await eventually(() => moving(view), [], 'an idle window with the theme');
  });

  check(
    'on a phone it greets once the rail is in sight',
    { now, phone: true, at: `/home/${HARBOR}/` },
    async (view) => {
      const { page } = view;
      await letItSnow(view);
      const greeting = page.locator('[data-christmas-tab][data-hello=true]');
      await view.message('See you at the pier').waitFor();
      await page.waitForTimeout(1500);
      assert.equal(await greeting.count(), 0, 'not behind the room');
      await view.button('Back').tap();
      await greeting.waitFor();
      await tree(view).tap();
      await page.locator(on).waitFor({ state: 'attached' });
      assert.equal(await view.over.getByText('Christmas theme').count(), 0, 'no tooltip by touch');

      await view.sees(crystal(view));
      await eventually(() => snowing(view), true);
      await crystal(view).tap();
      assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
      assert.equal(await view.over.getByText('Snowfall').count(), 0, 'no tooltip by touch');
      await eventually(() => ofSnow(view), 0);
      assert.equal(await isOn(view), true);
    }
  );

  check(
    'with reduced motion nothing moves',
    { now, screen: { reducedMotion: 'reduce' } },
    async (view) => {
      const { page } = view;
      await letItSnow(view);
      await view.openRoom('Harbor Plans');
      await tree(view).click();
      await page.locator(on).waitFor({ state: 'attached' });
      for (let look = 0; look < 12; look += 1) {
        assert.deepEqual(await moving(view), []);
        assert.equal(await page.getByTestId('christmas-flurry').isVisible(), false);
        await page.waitForTimeout(100);
      }
      assert.ok((await hats(view)).all.length > 0, 'the hats are there');
      const lying = () =>
        page
          .locator('[data-snow=lying] path')
          .evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
      const before = await lying();
      assert.ok(before.some(Boolean), 'snow lies');
      await page.mouse.move(400, 700);
      await page.waitForTimeout(400);
      assert.deepEqual(await lying(), before, 'as it is');
      assert.equal(await snowing(view), false);
      assert.equal(await page.locator('[data-snow=fall]').count(), 0, 'and none falls');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await eventually(() => snowing(view), true, 'until it may');
    }
  );

  for (const { name, ...options } of [
    { name: 'wide' },
    { name: 'compact', settings: { messageLayout: 1 } },
    { name: 'phone', phone: true },
  ]) {
    check(
      `turning it moves no line and remounts nothing (${name})`,
      { now, ...options },
      async (view) => {
        const { page } = view;
        await view.row('Trail Notes').click();
        await view.sees(view.message('Trail note 260'));
        if (name !== 'phone') await view.wheel(-700);
        await view.settled('Trail note');
        await page.evaluate(() => {
          document.querySelectorAll('#root *').forEach((element) => {
            element.setAttribute('data-same', '');
          });
        });
        const turn = () => tree(view).evaluate((button) => button.click());
        const before = await atRest(view);
        await turn();
        await eventually(async () => (await snowfall(view))?.heaps.composer, 1, 'snow lies');
        assert.equal(await isOn(view), true);
        assert.deepEqual(await layout(view), before, 'on');
        await turn();
        await page.waitForTimeout(150);
        assert.deepEqual(await layout(view), before, 'off again');
        const fresh = await page.evaluate(
          () =>
            Array.from(document.querySelectorAll('#root *')).filter(
              (element) => !element.hasAttribute('data-same') && !element.closest('[data-snow]')
            ).length
        );
        assert.equal(fresh, 0, 'the same elements');
      }
    );
  }

  for (const { name, ...options } of [
    { name: 'wide' },
    { name: 'closest rows', settings: { messageSpacing: '0' } },
    { name: 'phone', phone: true },
  ]) {
    check(`every hat is whole, and over no text (${name})`, { now, ...options }, async (view) => {
      const { page } = view;
      await view.world('push', HARBOR, {
        id: '$oak',
        sender: ADA,
        text: 'Oak or pine?',
        threadRoot: '$survey',
      });
      await tree(view).evaluate((button) => button.click());
      const whole = async (kind, what) => {
        const { all, cut, covered } = await hats(view);
        assert.ok(all.includes(kind), `${what}: ${all}`);
        assert.deepEqual(cut, [], what);
        assert.deepEqual(covered, [], `text under a hat ${what}`);
      };
      await view.row('Harbor Plans').click();
      await view.sees(view.message('See you at the pier'));
      await whole('message', 'at the end');
      await view.timeline.evaluate((timeline) => {
        const scroll = [timeline, ...timeline.querySelectorAll('*')].find(
          (element) => element.scrollHeight > element.clientHeight + 1 && element.scrollTop > 0
        );
        scroll?.scrollTo(0, 0);
      });
      await view.sees(view.message('The dock survey is back'));
      await whole('message', 'at the start of the room');

      await view.timeline.getByRole('button', { name: 'Ada Quill' }).first().click();
      await page.getByRole('button', { name: /mutual rooms/ }).waitFor();
      await page.waitForTimeout(400);
      await whole('profile', 'on a profile');
      await page.keyboard.press('Escape');

      if (name === 'phone') return;
      // The first message of a thread stands right under the thread's name.
      await view.button('The dock survey is back Oak or pine?').click();
      await page.getByText('Oak or pine?', { exact: true }).last().waitFor();
      await page.waitForTimeout(300);
      await whole('message', 'in a thread');
    });
  }

  check(
    'in a low window it stays in reach',
    { now, screen: { viewport: { width: 1000, height: 260 } } },
    async (view) => {
      await view.sees(tree(view));
      await view.sees(view.button('Settings'));
      await tree(view).click();
      assert.equal(await isOn(view), true);
      await view.sees(crystal(view));
      await view.sees(tree(view));
      await crystal(view).click();
      assert.equal(await crystal(view).getAttribute('aria-pressed'), 'false');
      await view.sees(view.button('Settings'));
    }
  );

  check(
    'the page of a new account is a landscape, that of others is not',
    { now },
    async (view) => {
      const { page } = view;
      const start = page.getByTestId('start-page');
      const under = start.locator('header + *');
      /** The pictures behind the page's words. */
      const scenes = () =>
        under.evaluate((one) =>
          [one, ...one.querySelectorAll('*')]
            .flatMap((part) =>
              [null, '::before', '::after'].map((of) => getComputedStyle(part, of))
            )
            .filter(({ backgroundImage }) => backgroundImage.includes('url('))
            .map(({ backgroundImage }) => backgroundImage.slice(0, 40))
        );
      await start.locator('[data-room]').first().waitFor();
      assert.deepEqual(await scenes(), []);
      await tree(view).click();
      await page.locator(on).waitFor({ state: 'attached' });
      assert.deepEqual(await scenes(), [], 'quiet behind the rooms');

      const ids = [
        'ada',
        'attic',
        'dov',
        'garden',
        'harbor',
        'kilns',
        'ledger',
        'looms',
        'notices',
      ];
      await Promise.all([...ids, 'trail'].map((id) => view.world('forget', `!${id}:example.org`)));
      const welcome = start.getByRole('heading', { name: 'Welcome to Dirac' });
      await welcome.waitFor();
      assert.notDeepEqual(await scenes(), []);
      const { all, cut, covered } = await hats(view);
      assert.equal(all.length, 1, 'a hat on the logo');
      assert.deepEqual([cut, covered], [[], []]);
      const before = await welcome.boundingBox();
      await tree(view).click();
      await page.locator(on).waitFor({ state: 'detached' });
      assert.deepEqual(await welcome.boundingBox(), before, 'no line moves');
      assert.deepEqual(await scenes(), []);
    }
  );

  const stored = (view) =>
    view.context.addInitScript(() => localStorage.setItem('dirac-christmas', 'on'));

  check(
    'after 26 December there is neither tree nor theme',
    { now: Date.UTC(2026, 11, 27) },
    async (view) => {
      await stored(view);
      await view.page.reload();
      await view.button('Settings').waitFor();
      await view.openRoom('Harbor Plans');
      await view.sees(view.message('See you at the pier'));
      assert.equal(await tree(view).count(), 0);
      assert.equal(await isOn(view), false);
      assert.deepEqual((await hats(view)).all, []);
      assert.deepEqual([await crystal(view).count(), await ofSnow(view)], [0, 0], 'nor snow');
    }
  );

  check(
    'an app left open over midnight goes back by itself',
    // A slow machine needs a while to get as far as the midnight.
    { now: Date.UTC(2026, 11, 26, 23, 59, 35) },
    async (view) => {
      await letItSnow(view);
      await tree(view).click();
      await view.openRoom('Harbor Plans');
      await view.sees(view.message('See you at the pier'));
      assert.equal(await isOn(view), true);
      await eventually(() => snowing(view), true);
      await tree(view).waitFor({ state: 'detached', timeout: 40_000 });
      assert.equal(await isOn(view), false);
      assert.equal(await crystal(view).count(), 0);
      await view.sees(view.message('See you at the pier'), 'and the room stays');
      await eventually(() => ofSnow(view), 0, 'the snow melts');
    }
  );
});
