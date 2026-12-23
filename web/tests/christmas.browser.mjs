// The Christmas theme in the whole app, on the mock backend: the tree at the
// foot of the rail that turns it, what it may not change, and its end.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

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

/** Every element of the app with its place, and each list with how far it is scrolled. */
const layout = (view) =>
  view.page.evaluate(() =>
    Array.from(document.querySelectorAll('#root *'))
      // What moves by itself is the tree alone.
      .filter((element) => !element.closest('[data-christmas-tab] svg'))
      .map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [element.tagName, x, y, width, height, element.scrollTop].join(' ');
      })
  );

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
      const greeting = page.locator('[data-christmas-tab][data-hello=true]');
      await view.message('See you at the pier').waitFor();
      await page.waitForTimeout(1500);
      assert.equal(await greeting.count(), 0, 'not behind the room');
      await view.button('Back').tap();
      await greeting.waitFor();
      await tree(view).tap();
      await page.locator(on).waitFor({ state: 'attached' });
      assert.equal(await view.over.getByText('Christmas theme').count(), 0, 'no tooltip by touch');
    }
  );

  check(
    'with reduced motion nothing moves',
    { now, screen: { reducedMotion: 'reduce' } },
    async (view) => {
      const { page } = view;
      await view.openRoom('Harbor Plans');
      await tree(view).click();
      await page.locator(on).waitFor({ state: 'attached' });
      for (let look = 0; look < 12; look += 1) {
        assert.deepEqual(await moving(view), []);
        assert.equal(await page.getByTestId('christmas-flurry').isVisible(), false);
        await page.waitForTimeout(100);
      }
      assert.ok((await hats(view)).all.length > 0, 'the hats are there');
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
        const before = await layout(view);
        await turn();
        await page.waitForTimeout(150);
        assert.equal(await isOn(view), true);
        assert.deepEqual(await layout(view), before, 'on');
        await turn();
        await page.waitForTimeout(150);
        assert.deepEqual(await layout(view), before, 'off again');
        const fresh = await page.evaluate(
          () =>
            Array.from(document.querySelectorAll('#root *')).filter(
              (element) => !element.hasAttribute('data-same')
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
    }
  );

  check(
    'an app left open over midnight goes back by itself',
    // A slow machine needs a while to get as far as the midnight.
    { now: Date.UTC(2026, 11, 26, 23, 59, 35) },
    async (view) => {
      await tree(view).click();
      await view.openRoom('Harbor Plans');
      await view.sees(view.message('See you at the pier'));
      assert.equal(await isOn(view), true);
      await tree(view).waitFor({ state: 'detached', timeout: 40_000 });
      assert.equal(await isOn(view), false);
      await view.sees(view.message('See you at the pier'), 'and the room stays');
    }
  );
});
