import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { readFile } from 'node:fs/promises';
import { fingerOn, inChromium, touchesIn } from './support/touch.mjs';

const browser = await openHarnessBrowser(process.env.TOUCH_TEST_BROWSER ?? 'msedge');
const context = await browser.newContext({
  viewport: { width: 390, height: 700 },
  hasTouch: true,
  isMobile: true,
});
const page = await context.newPage();
await touchesIn(page);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const png = await readFile(new URL('./fixtures/pack-media/small.png', import.meta.url));
await context.route('**/_matrix/**', (route) =>
  route.fulfill({ contentType: 'image/png', body: png })
);
await page.goto(
  `${process.env.TOUCH_TEST_URL ?? 'http://127.0.0.1:8093'}/tests/timeline-touch.html`
);
await page.waitForFunction(() => window.timelineTests);
await page.clock.install();
// Time stands still between the steps: how long a slow machine takes over one is no part of a touch.
await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
const advance = (ms = 550) => page.clock.runFor(ms);
const counts = () => page.evaluate(() => window.timelineTests.counts());
const reset = async () => {
  await page.evaluate(() => {
    window.timelineTests.reset();
    window.fingers = [];
  });
  await page.locator('#image').waitFor();
  await advance(30);
};
const touch = (type, selector = '#text', dx = 0, dy = 0, second = false) =>
  page.evaluate(
    ({ type, selector, dx, dy, second }) => {
      const target = document.querySelector(selector);
      if (type === 'touchstart') {
        const rect = target.getBoundingClientRect();
        const finger = {
          id: second ? 2 : 1,
          target,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
        if (second) window.fingers.push(finger);
        else window.fingers = [finger];
      }
      if (type === 'touchmove') {
        window.fingers[0].x += dx;
        window.fingers[0].y += dy;
      }
      const changed = window.fingers.map((finger) => window.makeTouch(finger));
      const lifted = type === 'touchend' || type === 'touchcancel';
      if (lifted) window.fingers = [];
      target.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: window.touchList(lifted ? [] : changed),
          changedTouches: window.touchList(changed),
        })
      );
    },
    { type, selector, dx, dy, second }
  );
const activate = (type = 'click', selector = '#text', kind = 'touch') =>
  page.evaluate(
    ({ type, selector, kind }) => {
      const init = { bubbles: true, cancelable: true, detail: type === 'click' ? 1 : 0 };
      const event =
        kind === 'legacy'
          ? new MouseEvent(type, init)
          : new PointerEvent(type, { ...init, pointerType: kind });
      return document.querySelector(selector).dispatchEvent(event);
    },
    { type, selector, kind }
  );
const scroll = () =>
  page.evaluate(() => {
    document.querySelector('#timeline').scrollTop += 3;
  });
let passed = 0;
async function check(name, fn) {
  await reset();
  await fn();
  assert.deepEqual(errors, [], 'no browser exceptions');
  passed += 1;
  console.log(`PASS ${name}`);
}
try {
  await check(
    'stationary hold opens once, native menu and release click are swallowed',
    async () => {
      await touch('touchstart');
      await advance();
      await activate('contextmenu');
      await touch('touchend');
      await activate();
      assert.deepEqual(await counts(), { hold: 1 });
    }
  );
  await check('native contextmenu before timer cannot bypass recognition', async () => {
    await touch('touchstart');
    await advance(100);
    await activate('contextmenu');
    assert.deepEqual(await counts(), {});
    await advance();
    assert.deepEqual(await counts(), { hold: 1 });
    await touch('touchend');
  });
  for (const selector of ['#text', '#image', '#avatar', '#link-child', '#reaction']) {
    await check(`drag-pause-release cannot activate ${selector}`, async () => {
      await touch('touchstart', selector);
      await touch('touchmove', selector, 0, 20);
      await advance(1600);
      await activate('contextmenu', selector);
      await touch('touchend', selector);
      await activate('contextmenu', selector, 'legacy');
      await activate('click', selector);
      assert.deepEqual(await counts(), {});
    });
  }
  for (const selector of ['#text', '#image', '#reaction']) {
    await check(`scroll below finger threshold cancels ${selector}`, async () => {
      await touch('touchstart', selector);
      await scroll();
      await advance(1600);
      await touch('touchend', selector);
      await activate('click', selector);
      await activate('contextmenu', selector);
      assert.deepEqual(await counts(), {});
    });
    await check(`touch stopping momentum stays cancelled ${selector}`, async () => {
      await scroll();
      await advance(20);
      await touch('touchstart', selector);
      await advance(1600);
      await touch('touchend', selector);
      await activate('click', selector);
      await activate('contextmenu', selector);
      assert.deepEqual(await counts(), {});
    });
  }
  await check(
    'new image tap after cancelled drag opens actual ImageContent viewer callback',
    async () => {
      await touch('touchstart', '#image');
      await touch('touchmove', '#image', 20);
      await touch('touchend', '#image');
      await touch('touchstart', '#image');
      await touch('touchend', '#image');
      await activate('click', '#image');
      assert.deepEqual(await counts(), { image: 1 });
    }
  );
  await check('hold on image opens message action only', async () => {
    await touch('touchstart', '#image');
    await advance();
    await touch('touchend', '#image');
    await activate('click', '#image');
    assert.deepEqual(await counts(), { hold: 1 });
  });
  await check('reaction hold opens inspection once without toggling or message menu', async () => {
    await touch('touchstart', '#reaction');
    await advance();
    await activate('contextmenu', '#reaction');
    await touch('touchend', '#reaction');
    await activate('click', '#reaction');
    assert.deepEqual(await counts(), { inspect: 1 });
  });
  await check('fresh taps on interactive children remain usable', async () => {
    for (const selector of ['#reaction', '#avatar', '#link-child']) {
      await touch('touchstart', selector);
      await touch('touchend', selector);
      await activate('click', selector);
    }
    assert.deepEqual(await counts(), { reaction: 1, avatar: 1, link: 1 });
  });
  await check('nested link keeps native context menu without message action', async () => {
    await touch('touchstart', '#link-child');
    await advance();
    assert.equal(await activate('contextmenu', '#link-child'), true);
    await touch('touchend', '#link-child');
    assert.deepEqual(await counts(), {});
  });
  await check('second finger outside row cancels', async () => {
    await touch('touchstart');
    await touch('touchstart', '#spacer', 0, 0, true);
    await advance();
    await touch('touchend');
    await activate('contextmenu');
    assert.deepEqual(await counts(), {});
  });
  await check('touchcancel and delayed legacy contextmenu cannot open', async () => {
    await touch('touchstart');
    await touch('touchcancel');
    await advance();
    await activate('contextmenu', '#text', 'legacy');
    assert.deepEqual(await counts(), {});
  });
  for (const action of ['identity', 'remove', 'disable']) {
    await check(`${action} cancels pending hold`, async () => {
      await touch('touchstart');
      await page.evaluate((action) => window.timelineTests.mutate(action), action);
      await advance();
      assert.deepEqual(await counts(), {});
    });
  }
  await check('pagination layout shift cancels even without scroll event', async () => {
    await touch('touchstart', '#image');
    await page.evaluate(() => {
      document.querySelector('#spacer').style.height = '30px';
    });
    await advance();
    await touch('touchend', '#image');
    await activate('click', '#image');
    assert.deepEqual(await counts(), {});
  });
  await check('horizontal nested scroll cancels pending hold', async () => {
    await touch('touchstart');
    // Native scroll delivery follows a compositor frame, independently of the
    // fake JS clock used to advance the hold deadline: wait for the event
    // itself. The page's capturing listeners have run by the time the
    // scroller's own one does.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const nested = document.querySelector('#nested');
          nested.addEventListener('scroll', resolve, { once: true });
          nested.scrollLeft = 5;
        })
    );
    await advance();
    await touch('touchend');
    await activate('contextmenu');
    assert.deepEqual(await counts(), {});
  });
  await check('mouse and keyboard activation survive prior cancelled touch', async () => {
    await touch('touchstart', '#avatar');
    await touch('touchmove', '#avatar', 20);
    await touch('touchend', '#avatar');
    await page.locator('#avatar').click();
    await page.locator('#avatar').focus();
    await page.keyboard.press('Enter');
    await page.locator('#text').click({ button: 'right' });
    assert.deepEqual(await counts(), { avatar: 2, menu: 1 });
  });
  // A finger of Chromium's own exercises the browser's touch -> click and pan
  // paths, which the events that stand for one elsewhere do not take.
  const finger = await fingerOn(page);
  const trusted = async (name, fn) => {
    if (inChromium(page)) await check(name, fn);
    else console.log(`SKIP ${name}: it needs Chromium`);
  };
  await trusted('cancelled double tap cannot trigger reply', async () => {
    const box = await page.locator('#text').boundingBox();
    const x = box.x + 40;
    const y = box.y + 30;
    for (let tap = 0; tap < 2; tap += 1) {
      await finger('touchStart', [x, y]);
      await page.evaluate(() =>
        document.querySelector('#timeline').dispatchEvent(new Event('scroll'))
      );
      await finger('touchEnd');
      await advance(50);
    }
    assert.deepEqual(await counts(), {});
    await page.locator('#text').dblclick();
    assert.equal((await counts()).reply, 1);
  });
  await check('trusted touch tap opens image', async () => {
    await page.locator('#image').tap();
    assert.deepEqual(await counts(), { image: 1 });
  });
  await trusted('trusted native pan then hold does not open image or drawer', async () => {
    const box = await page.locator('#image').boundingBox();
    const x = box.x + 40;
    const y = box.y + 70;
    await finger('touchStart', [x, y]);
    for (let step = 1; step <= 5; step += 1) {
      await finger('touchMove', [x, y - step * 15]);
      await advance(30);
    }
    await advance(1000);
    await finger('touchEnd');
    await advance();
    assert.deepEqual(await counts(), {});
  });
  await check(
    'successful hold release cannot dismiss or activate the actual portal drawer',
    async () => {
      await page.evaluate(() => window.timelineTests.portal());
      const box = await page.locator('#text').boundingBox();
      await finger('touchStart', [box.x + 30, box.y + 30]);
      await advance(700);
      await page.locator('#drawer-action').waitFor();
      await finger('touchEnd');
      await advance(300);
      assert.deepEqual(await counts(), { hold: 1 });
      assert.equal(await page.locator('#drawer-action').isVisible(), true);
      await page.locator('#drawer-action').tap();
      assert.equal((await counts())['drawer-action'], 1);
    }
  );
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log(`${passed} timeline touch checks passed.`);
} finally {
  await browser.close();
}
