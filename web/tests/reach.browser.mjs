// Whether the pages of the whole app can be read by everybody, on the mock
// backend: with a contrast theme of the system, which takes every background
// and shadow away, with letters twice as large on a phone, with names written
// from right to left, and by whoever does not tell colors apart.
import assert from 'node:assert/strict';
import { lostNames } from './support/largeLetters.mjs';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { openPage, openSettings, settingRow } from './support/openSettings.mjs';
import { decodePng } from './support/png.mjs';

const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const ARABIC = 'غرفة النقاش العامة لمحبي الطيور والطبيعة في المدينة القديمة';

const RESULT = '[data-testid="search-result"]';

const contrast = { screen: { forcedColors: 'active', colorScheme: 'dark' } };
/** Twice as large by the setting "Zoom", on a phone without its touches. */
const LARGE = {
  screen: { viewport: { width: 390, height: 844 } },
  settings: { pageZoom: 200 },
};

/** Whether this browser knows contrast themes; WebKit does not. */
const hasContrast = async (view) => {
  const has = await view.page.evaluate(() => matchMedia('(forced-colors: active)').matches);
  if (!has) console.log('SKIP the rest: this browser has no contrast themes');
  return has;
};

/** How a switch is drawn: its line, its fill, its knob and the tick in it. */
const drawn = (locator) =>
  locator.evaluate((element) => {
    const [track, knob] = [element, element.firstElementChild].map((one) => getComputedStyle(one));
    return {
      line: track.borderTopStyle,
      track: track.backgroundColor,
      knob: knob.backgroundColor,
      tick: getComputedStyle(element.querySelector('svg')).color,
    };
  });
const NOTHING = 'rgba(0, 0, 0, 0)';

const outlineOf = (locator) =>
  locator.evaluate((element) => {
    const { outlineStyle, outlineColor, outlineWidth } = getComputedStyle(element);
    return outlineStyle === 'none' ? 'none' : `${outlineStyle} ${outlineColor} ${outlineWidth}`;
  });

/** What of the page reaches past the window's edge or is squeezed to a few letters. */
const crowded = (area) =>
  area.evaluate((root) => {
    const found = [];
    const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      const { currentNode: node } = words;
      const element = node.parentElement;
      const text = node.nodeValue.trim();
      if (text.length < 4 || !element.checkVisibility()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      if (right - left < 2 || top > window.innerHeight || bottom < 0) continue;
      const cut = getComputedStyle(element).textOverflow === 'ellipsis';
      if (!cut && right > window.innerWidth + 1) found.push(`past the edge: ${text}`);
      const button = element.closest('button')?.getBoundingClientRect();
      if (button && !cut && bottom - top > button.height + 1) found.push(`out of it: ${text}`);
      // Letters under one another.
      if (text.length > 20 && right - left < 80) found.push(`squeezed: ${text}`);
    }
    return found;
  });

mainViewSuite((check) => {
  check('a contrast theme shows which switch is on', contrast, async (view) => {
    if (!(await hasContrast(view))) return;
    await openSettings(view.page, 'Messages');
    const switches = view.page.getByTestId('settings').getByRole('switch');
    const on = switches.and(view.page.locator('[aria-checked=true]')).first();
    const off = switches.and(view.page.locator('[aria-checked=false]')).first();
    const [isOn, isOff] = [await drawn(on), await drawn(off)];
    assert.equal(isOff.tick, NOTHING, 'no tick in one that is off');
    assert.notEqual(isOn.tick, NOTHING, 'a tick in one that is on');
    assert.notEqual(isOn.track, isOff.track, 'filled when it is on');
    for (const one of [isOn, isOff]) {
      assert.equal(one.line, 'solid', 'a line around it');
      assert.notEqual(one.knob, one.track, 'its knob');
      assert.notEqual(one.tick, one.knob, 'a tick that shows on the knob');
    }
  });

  check('a contrast theme shows what notifies, and what is chosen', contrast, async (view) => {
    if (!(await hasContrast(view))) return;
    const settings = await openSettings(view.page, 'Notifications');
    const line = settings.getByRole('radiogroup', { name: /Direct messages/ });
    const dots = await line.getByRole('radio').evaluateAll((radios) =>
      radios.map((radio) => {
        const { borderTopStyle, backgroundColor } = getComputedStyle(radio.firstElementChild);
        return [radio.getAttribute('aria-checked'), borderTopStyle, backgroundColor];
      })
    );
    const chosen = dots.filter(([checked]) => checked === 'true');
    const others = dots.filter(([checked]) => checked === 'false');
    assert.equal(chosen.length, 1);
    assert.ok(others.length > 1);
    assert.ok(dots.every(([, ring]) => ring === 'solid'));
    others.forEach(([, , fill]) => assert.notEqual(fill, chosen[0][2]));

    await openPage(view.page, 'Messages');
    const [sends, line2] = await settingRow(view.page, 'enterKey').getByRole('radio').all();
    const [first, second] = [await outlineOf(sends), await outlineOf(line2)];
    assert.notEqual(first, second, 'the chosen one of two');
    // The focus shows on the chosen one too.
    const chosenOne = first === 'none' ? line2 : sends;
    const plain = await outlineOf(chosenOne);
    await view.page.keyboard.press('Shift');
    await chosenOne.focus();
    await eventually(async () => (await outlineOf(chosenOne)) !== plain, true, 'its focus');
  });

  check(
    'a contrast theme gives buttons an edge, and another one with the focus',
    { ...contrast, at: '/home/search/?term=the' },
    async (view) => {
      if (!(await hasContrast(view))) return;
      const { page } = view;
      const last = view.button('Filters');
      // A chip, and a button.
      for (const name of ['Clear', 'Filters']) {
        const button = view.button(name);
        await button.waitFor();
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        const plain = await outlineOf(button);
        assert.match(plain, /^solid .* 1px$/, name);
        await page.keyboard.press('Shift');
        await button.focus();
        const focused = await outlineOf(button);
        assert.match(focused, /^solid .* 3px$/, `${name} with the focus`);
      }
      // Only there: nothing is drawn around them in the app's own themes.
      await last.blur();
      await page.emulateMedia({ forcedColors: 'none' });
      assert.equal(await outlineOf(last), 'none');
    }
  );

  check(
    'with large letters nothing of Notifications is squeezed or cut off',
    { ...LARGE, at: '/home/notifications/' },
    async (view) => {
      const page = view.page.getByTestId('inbox-notifications');
      await page.getByRole('button', { name: 'Mark all as read' }).waitFor();
      assert.deepEqual(await crowded(page), []);
      await view.world('refuse', 'notifications.list', 'The homeserver could not be reached.');
      await view.button('Refresh').click();
      await page.getByRole('alert').waitFor();
      assert.deepEqual(await crowded(page), []);
    }
  );

  check(
    'with large letters nothing of Message Search is squeezed or covered',
    { ...LARGE, at: '/home/search/' },
    async (view) => {
      const { page } = view;
      const field = page.getByRole('textbox', { name: 'Search for keyword' });
      await field.waitFor();
      const back = await view.button('Back').boundingBox();
      const title = await page.getByText('Message Search', { exact: true }).last().boundingBox();
      assert.ok(title.x >= back.x + back.width, 'the title stands beside the way back');
      const filters = page.getByTestId('search-page-filters');
      assert.deepEqual(await crowded(filters), []);
      /** What stands in the field is on one line in it. */
      const inField = (button) =>
        button.evaluate((one) => {
          const [inner, outer] = [one, one.closest('[data-ui-after]')].map((box) =>
            box.getBoundingClientRect()
          );
          return inner.top >= outer.top && inner.bottom <= outer.bottom;
        });
      assert.equal(await inField(view.button('Enter')), true);
      await field.fill('the');
      await field.press('Enter');
      const results = page.getByTestId('search-result');
      await results.first().waitFor();
      assert.equal(await inField(view.button('Clear')), true);
      assert.deepEqual(await lostNames(page.locator('body'), `${RESULT} [class*=Username]`), []);
      const covered = await results.evaluateAll((all) =>
        all.filter((one) => {
          const [time, open] = [one.querySelector('time'), one.querySelector('[data-event-id]')];
          const [a, b] = [time, open].map((part) => part.getBoundingClientRect());
          return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
        })
      );
      assert.equal(covered.length, 0, 'the time and "Open"');
    }
  );

  check(
    'a name written from right to left is cut at its end',
    { world: [['addRoom', { roomId: '!birds:example.org', name: ARABIC, membership: 'joined' }]] },
    async (view) => {
      const inList = view.page.getByRole('link', { name: ARABIC });
      const name = inList.getByText(ARABIC).first();
      await name.waitFor();
      const howCut = (element) => {
        const range = document.createRange();
        const text = element.firstChild;
        const inside = (at) => {
          range.setStart(text, at);
          range.setEnd(text, at + 1);
          const { left, right } = range.getBoundingClientRect();
          const box = element.getBoundingClientRect();
          return left >= box.left - 1 && right <= box.right + 1;
        };
        return {
          cut: element.scrollWidth > element.clientWidth,
          first: inside(0),
          last: inside(text.length - 1),
        };
      };
      const atItsEnd = { cut: true, first: true, last: false };
      assert.deepEqual(await name.evaluate(howCut), atItsEnd);

      // So is the one after "To", where one invites people to the room.
      await inList.click();
      await view.button('More options').first().click();
      await view.choose('Invite');
      const invites = view.page.getByRole('dialog', { name: 'Invite people' });
      await view.page.setViewportSize({ width: 390, height: 844 });
      await invites.waitFor();
      const whereto = invites.getByText(ARABIC).last();
      await whereto.evaluate((element) => {
        element.closest('header').style.maxWidth = '300px';
      });
      assert.deepEqual(await whereto.evaluate(howCut), atItsEnd);
    }
  );

  check(
    'who is there shows without telling colors apart',
    { at: `/home/${HARBOR}` },
    async (view) => {
      // The list of members marks nobody as offline: a profile does.
      const states = { [ADA]: 'online', [CLEO]: 'unavailable', [BRAM]: 'offline' };
      await view.world('setPresence', states, { [BRAM]: 'Asleep' });
      const shapeOf = async (word) => {
        const dot = view.page.getByRole('img', { name: word, exact: true }).first();
        await dot.waitFor();
        return dot.evaluate((one) => getComputedStyle(one).backgroundImage);
      };
      const shapes = [await shapeOf('Online'), await shapeOf('Away')];
      await view.page.locator(`button[data-user-id="${BRAM}"][aria-pressed]`).click();
      shapes.push(await shapeOf('Offline'));
      assert.equal(new Set(shapes).size, 3, shapes.join('\n'));
    }
  );

  check('a contrast theme shows a whole frame around the open account', contrast, async (view) => {
    if (!(await hasContrast(view))) return;
    const tile = view.page.locator('[data-selected=true][aria-current]').first();
    await tile.waitFor();
    // The picture of the tile lies over what is drawn within it.
    const { x, y, width } = await tile.boundingBox();
    const clip = { x: Math.round(x + width / 3), y: Math.round(y) - 6, width: 1, height: 12 };
    const color = await tile.evaluate((one) => getComputedStyle(one).outlineColor);
    const { data, channels, height } = decodePng(await view.page.screenshot({ clip }));
    const seen = Array.from(
      { length: height },
      (_, at) => `rgb(${data.subarray(at * channels, at * channels + 3).join(', ')})`
    );
    assert.ok(seen.includes(color), `${color} among ${seen.join(' ')}`);
  });

  check(
    'with letters of the usual size the button of a notice stays beside its words',
    { ...LARGE, settings: {}, at: '/home/notifications/' },
    async (view) => {
      await view.world('refuse', 'notifications.list', 'The homeserver could not be reached.');
      await view.button('Refresh').click();
      const words = view.page.getByRole('alert');
      await words.waitFor();
      const [a, b] = [await words.boundingBox(), await view.button('Try again').boundingBox()];
      assert.ok(b.x >= a.x + a.width && b.y < a.y + a.height, JSON.stringify([a, b]));
    }
  );

  check(
    'a contrast theme shows what a field is for once, not twice',
    { ...contrast, at: `/home/${HARBOR}` },
    async (view) => {
      if (!(await hasContrast(view))) return;
      // The words drawn over the field stand for its own, which are not seen.
      const field = view.page.getByRole('textbox', { name: 'Search messages' });
      await field.waitFor();
      const own = await field.evaluate((input) => {
        const { color, opacity } = getComputedStyle(input, '::placeholder');
        return { color, opacity };
      });
      assert.ok(own.opacity === '0' || own.color === NOTHING, JSON.stringify(own));
    }
  );

  /** Tells from now on what comes in by moving. */
  const watchMoves = (page) =>
    page.evaluate(() => {
      const moved = [];
      Object.assign(window, { moved });
      const moves = (animation) =>
        animation.effect.getKeyframes().some(({ transform }) => transform && transform !== 'none');
      document.addEventListener('animationstart', ({ target, animationName }) => {
        if (!(target instanceof Element) || !target.getAnimations().some(moves)) return;
        moved.push(`${target.getAttribute('role') ?? target.className}: ${animationName}`);
      });
    });
  [
    ['a dialog and a tip', false],
    ['a sheet', true],
  ].forEach(([what, phone]) =>
    check(
      `${what} does not move for whoever wants less motion`,
      { phone, at: `/home/${HARBOR}`, screen: { reducedMotion: 'reduce' } },
      async (view) => {
        const { page } = view;
        const face = view.timeline.getByRole('button', { name: /^Profile of / }).first();
        await face.waitFor();
        await watchMoves(page);
        if (phone) {
          await face.tap();
          const sheet = page.locator('[data-vaul-drawer]');
          await sheet.waitFor();
          await page.keyboard.press('Escape');
          await sheet.waitFor({ state: 'detached' });
        } else {
          const more = view.button('More options').first();
          await more.hover();
          await page.getByText('More Options').first().waitFor();
          await more.click();
          await page.getByRole('button', { name: 'Leave Room', exact: true }).click();
          await page.getByRole('dialog').waitFor();
        }
        const moved = await page.evaluate(async () => {
          for (let frames = 0; frames < 3; frames += 1) await new Promise(requestAnimationFrame);
          return /** @type {any} */ (window).moved;
        });
        assert.deepEqual(moved, []);
      }
    )
  );

  check(
    'a contrast theme shows whom the arrow keys are at',
    {
      ...contrast,
      at: '/home/!birds:example.org',
      // Nobody is in it yet: everybody can be picked.
      world: [['addRoom', { roomId: '!birds:example.org', name: 'Birds', membership: 'joined' }]],
    },
    async (view) => {
      if (!(await hasContrast(view))) return;
      // Where several people are picked, being picked is what is told of each.
      await view.button('More options').first().click();
      await view.choose('Invite');
      const people = view.page.getByRole('option');
      await people.nth(1).waitFor();
      assert.equal(await people.first().getAttribute('aria-selected'), 'false');
      await view.page.getByRole('combobox').press('ArrowDown');
      const at = view.page.locator('[role=option][data-active=true]');
      await at.waitFor();
      assert.equal(await at.getAttribute('aria-selected'), 'false', 'not picked');
      await eventually(async () => (await outlineOf(at)) !== 'none', true, 'its frame');
      const framed = await people.evaluateAll(
        (all) => all.filter((one) => getComputedStyle(one).outlineStyle !== 'none').length
      );
      assert.equal(framed, 1, 'the others have none');
    }
  );
});
