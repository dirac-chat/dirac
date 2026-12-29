import assert from 'node:assert/strict';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';
import { assertStyles, box, freeBeside, paintedOn, styles } from './support/seen.mjs';

const browser = await openHarnessBrowser(process.env.PAGE_PARTS_TEST_BROWSER ?? 'msedge');
const base = process.env.PAGE_PARTS_TEST_URL ?? 'http://127.0.0.1:8086';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const THEMES = ['light', 'dark'];
const NONE = 'rgba(0, 0, 0, 0)';
const errors = [];

/** @typedef {{ width?: number, height?: number, theme?: string, userAgent?: string }} Setup */

const open = async (query, /** @type {Setup} */ setup = {}) => {
  const { width = 1280, height = 900, theme = 'dark', ...options } = setup;
  const page = await browser.newPage({ viewport: { width, height }, ...options });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(`${query}: ${error.message}`));
  await page.goto(`${base}/tests/page-parts.html?theme=${theme}&${query}`);
  await page.locator('#root > *').first().waitFor();
  return page;
};
const theme = (page, name, property) =>
  page.evaluate(([role, prop]) => window.pageParts.themeValue(role, prop), [name, property]);

/** The headers: their height, the room at their sides, the line and the shadow under them. */
const headers = async () => {
  for (const name of THEMES) {
    const page = await open('view=parts', { theme: name });
    const line = {
      borderTopWidth: '0px',
      borderBottomWidth: '1px',
      borderBottomStyle: 'solid',
      borderBottomColor: await theme(page, 'dirac.HeaderLine'),
      boxShadow: await theme(page, 'dirac.HeaderShadow', 'boxShadow'),
    };
    const plain = { borderTopWidth: '0px', borderBottomWidth: '0px', boxShadow: 'none' };
    for (const [id, left, under, text] of /** @type {[string, string, object, string][]} */ ([
      ['nav-header', '12px', plain, 'Background'],
      ['header', '16px', line, 'Surface'],
      ['header-plain', '16px', plain, 'Surface'],
      ['header-balance', '8px', line, 'Surface'],
      ['header-balance-plain', '8px', plain, 'Surface'],
    ])) {
      const header = page.getByTestId(id);
      await assertStyles(`${id} in ${name}`, header, {
        height: '54px',
        flexShrink: '0',
        paddingTop: '0px',
        paddingRight: '8px',
        paddingBottom: '0px',
        paddingLeft: left,
        display: 'flex',
        alignItems: 'center',
        color: await theme(page, `${text}.OnContainer`),
        backgroundColor: NONE,
        ...under,
      });
      assert.equal(await header.evaluate((el) => el.tagName), 'HEADER', id);
    }
    await page.close();
  }

  // The shadow falls on what stands under the header, not behind it.
  const page = await open('view=frame');
  const above = await page.getByTestId('page-header').evaluate((el) => {
    const cover = document.createElement('div');
    cover.style.cssText = 'height:20px;margin-top:-10px;flex-shrink:0;opacity:0.99';
    el.after(cover);
    const { left, bottom } = el.getBoundingClientRect();
    const top = document.elementFromPoint(left + 4, bottom - 4);
    cover.remove();
    return el.contains(top);
  });
  assert.equal(above, true, 'the header stands above what follows it');
  await page.close();
  console.log('headers: height, sides, line and shadow in both themes');
};

/** What a part is given besides its own look reaches its element. */
const passedOn = async () => {
  const page = await open('view=parts');
  for (const id of ['header', 'content-own']) {
    assert.equal(
      await page.getByTestId(id).evaluate((el) => el.classList.contains('own')),
      true,
      `${id} keeps the class it is given`
    );
  }
  await assertStyles('a content with a padding of its own', page.getByTestId('content-own'), {
    paddingTop: '16px',
    paddingBottom: '7px',
  });
  await assertStyles('a section with a padding of its own', page.getByTestId('section-own'), {
    paddingTop: '0px',
    paddingBottom: '40px',
  });
  for (const tag of ['main', 'section', 'article', 'form']) {
    assert.equal(
      await page.getByTestId(`as-${tag}`).evaluate((el) => el.localName),
      tag,
      'a part is the element asked for'
    );
  }
  await page.close();

  const frame = await open('view=frame');
  const refs = await frame.evaluate(() => window.pageParts.refs());
  assert.equal(refs.Page, 'page');
  assert.equal(refs.PageContent, 'page-content');
  assert.equal(refs.PageContentCenter, 'page-center');
  assert.equal(refs.PageHeroSection, 'page-hero-section');
  await frame.close();
  console.log('parts: classes, styles, test ids and refs reach their elements');
};

/** Side by side on a wide window: the rail, the list, a line, the page. */
const wideFrame = async () => {
  for (const [width, query, column] of /** @type {[number, string, number][]} */ ([
    [1280, '', 256],
    [900, '', 256],
    [751, '', 256],
    [1280, '&nav=300', 222],
    // A page that would like more width does not take it from the list.
    [900, '&wide=1', 256],
  ])) {
    const page = await open(`view=frame${query}`, { width });
    const what = `${width} px${query}`;
    const header = await box(page.getByTestId('nav-header'));
    assert.deepEqual([header.left, header.width], [66, column], `the list at ${what}`);
    if (!query.includes('wide')) {
      const shown = await box(page.getByTestId('page'));
      assert.equal(shown.left, 66 + column + 1, `the page starts after a line at ${what}`);
      assert.equal(shown.right, width, `the page ends at the window at ${what}`);
      assert.equal(shown.height, 900);
      // Content that neither wraps nor shrinks makes the page no larger.
      await page.getByTestId('page-content').evaluate((el) => {
        const block = document.createElement('div');
        block.style.cssText = 'width:3000px;height:3000px';
        el.append(block);
      });
      assert.deepEqual(await box(page.getByTestId('page')), shown, `its content at ${what}`);
    }
    await page.close();
  }

  for (const name of THEMES) {
    const page = await open('view=frame', { theme: name });
    assert.equal(
      await paintedOn(page.getByTestId('nav-header')),
      await theme(page, 'Background.Container'),
      `the list's color in ${name}`
    );
    await assertStyles(`the page in ${name}`, page.getByTestId('page'), {
      backgroundColor: await theme(page, 'Surface.Container'),
      color: await theme(page, 'Surface.OnContainer'),
      display: 'flex',
      flexDirection: 'column',
    });
    const line = await page.evaluate(() => {
      const el = document.elementsFromPoint(322, 450)[0];
      const { borderLeftWidth, borderLeftStyle, borderLeftColor } = getComputedStyle(el);
      return { borderLeftWidth, borderLeftStyle, borderLeftColor };
    });
    assert.deepEqual(
      line,
      {
        borderLeftWidth: '1px',
        borderLeftStyle: 'solid',
        borderLeftColor: await theme(page, 'Background.ContainerLine'),
      },
      `the line between them in ${name}`
    );
    await page.close();
  }
  console.log('wide frame: list, line and page side by side');
};

/** Layered on a phone: the list stands beside the rail, the page over both. */
const phoneFrame = async () => {
  for (const width of [390, 750]) {
    const page = await open('view=frame', { width, height: 844 });
    const nav = page.getByTestId('nav-header');
    await page.waitForFunction(
      () =>
        !document
          .querySelector('[data-testid="client-content"]')
          ?.contains(document.querySelector('[data-testid="nav-header"]'))
    );
    const list = await box(nav);
    // The page keeps a strip of 56 px in sight when it is slid aside.
    assert.deepEqual([list.left, list.right], [66, width - 56], `the list at ${width} px`);
    const shown = await box(page.getByTestId('page'));
    assert.deepEqual([shown.left, shown.width, shown.height], [0, width, 844]);
    assert.equal(await paintedOn(nav), await theme(page, 'Background.Container'));
    assert.equal(
      await paintedOn(page.getByTestId('page-header')),
      await theme(page, 'Surface.Container')
    );
    const seen = (id) =>
      page.getByTestId(id).evaluate((el) => {
        const { left, top } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(left + 20, top + 20));
      });
    assert.equal(await seen('nav-header'), false, 'the page covers the list');
    await page.evaluate(() => window.pageParts.openNav(true));
    await page.waitForFunction(
      () =>
        Math.round(
          document.querySelector('[data-testid="page"]')?.getBoundingClientRect().left ?? 0
        ) ===
        window.innerWidth - 56
    );
    // What is hit at a point can follow the slide a moment later.
    const until = Date.now() + 5_000;
    while (!(await seen('nav-header'))) {
      assert.ok(Date.now() < until, 'the list is there once the page is aside');
    }
    await page.close();
  }
  // What a page brings along stands beside it, not above it.
  const beside = await open('view=frame&wide=1', { width: 390, height: 844 });
  const { left, top } = await box(beside.getByTestId('page'));
  assert.deepEqual([left, top], [3000, 0]);
  await beside.close();
  console.log('phone frame: the list beside the rail, the page over both');
};

/** Going to another page of the same frame keeps what stands in it. */
const kept = async () => {
  for (const width of [1280, 390]) {
    const page = await open('view=frame', { width });
    const scroller = page.locator('[data-scroll-ref]');
    await scroller.evaluate((el) => {
      el.scrollTop = 200;
    });
    const before = await page.evaluate(() => ({ ...window.pageParts.mounts }));
    await page.evaluate(() => window.pageParts.go('/home/other-room'));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.deepEqual(await page.evaluate(() => window.pageParts.mounts), before, `${width} px`);
    assert.equal(await scroller.evaluate((el) => el.scrollTop), 200);
    await page.close();
  }
  console.log('frame: neither the list nor the page starts over on a new address');
};

/** What stands where, and on which color, for one frame to be compared with another. */
const arrangement = (page) =>
  page.evaluate(async () => {
    // A line is lower in the font that stands in while the app's own loads.
    await document.fonts.ready;
    const ids = [
      'client-layout',
      'client-rail',
      'client-content',
      'nav-header',
      'nav-content',
      'page',
      'page-header',
      'page-scroll',
      'page-content',
      'page-center',
    ];
    return ids.map((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (!el) return [id];
      const { left, top, width, height } = el.getBoundingClientRect();
      const { backgroundColor, color, transform } = getComputedStyle(el);
      const inert = !!el.closest('[inert]');
      return [id, left, top, width, height, backgroundColor, color, transform, inert];
    });
  });

/**
 * A window that crosses the width of a phone, as when a tablet is turned: the
 * list and the page stay as they are, and stand as if opened at that width.
 */
const crossed = async () => {
  const PHONE = { width: 700, height: 900 };
  const TABLET = { width: 900, height: 900 };
  const opened = async (size) => {
    const page = await open('view=frame&filled', size);
    assert.deepEqual(
      await page.evaluate(() => window.pageParts.mounts),
      { nav: 1, page: 1 },
      `the list and the page start once at ${size.width} px`
    );
    const seen = await arrangement(page);
    await page.close();
    return seen;
  };
  const expected = new Map([
    [PHONE, await opened(PHONE)],
    [TABLET, await opened(TABLET)],
  ]);
  const cross = async (page, size) => {
    await page.setViewportSize(size);
    await page.getByTestId('client-content').waitFor({
      state: size === PHONE ? 'attached' : 'detached',
    });
  };
  const slidTo = (page, left) =>
    page.waitForFunction((x) => {
      const shown = document.querySelector('[data-testid="page"]')?.getBoundingClientRect();
      return shown && Math.round(shown.left) === x;
    }, left);

  for (const view of ['frame', 'routed']) {
    for (const [from, to] of [
      [PHONE, TABLET],
      [TABLET, PHONE],
    ]) {
      const page = await open(`view=${view}&filled`, from);
      const what = `${view}, from ${from.width} to ${to.width} px`;
      const parts = [page.locator('[data-scroll-ref]'), page.getByTestId('page-scroll')];
      if (from === PHONE) {
        await page.evaluate(() => window.pageParts.openNav(true));
        await slidTo(page, PHONE.width - 56);
      }
      await page.getByLabel('Filter').fill('typed in the list');
      if (from === PHONE) {
        await page.evaluate(() => window.pageParts.openNav(false));
        await slidTo(page, 0);
      }
      await page.getByLabel('Message').fill('typed on the page');
      await parts[0].evaluate((el) => {
        el.scrollTop = 210;
      });
      await parts[1].evaluate((el) => {
        el.scrollTop = 1230;
      });
      const same = async (when) => {
        assert.deepEqual(
          await page.evaluate(() => window.pageParts.mounts),
          { nav: 1, page: 1 },
          `nothing starts over ${when}`
        );
        const tops = await Promise.all(parts.map((part) => part.evaluate((el) => el.scrollTop)));
        assert.deepEqual(tops, [210, 1230], `the scroll positions ${when}`);
        assert.equal(await page.getByLabel('Filter').inputValue(), 'typed in the list', when);
        assert.equal(await page.getByLabel('Message').inputValue(), 'typed on the page', when);
        assert.equal(
          await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
          'Message',
          `the focus ${when}`
        );
      };
      await cross(page, to);
      await same(`(${what})`);
      await cross(page, from);
      await same(`(${what} and back)`);
      await cross(page, to);
      await parts[0].evaluate((el) => {
        el.scrollTop = 0;
      });
      await parts[1].evaluate((el) => {
        el.scrollTop = 0;
      });
      assert.deepEqual(await arrangement(page), expected.get(to), `the arrangement: ${what}`);
      // Nor does an address gone to afterwards start anything over.
      await page.evaluate(() => window.pageParts.go('/home/other-room'));
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      assert.deepEqual(await page.evaluate(() => window.pageParts.mounts), { nav: 1, page: 1 });
      await page.close();
    }
  }

  // The layers of a phone work where the window became one, and leave nothing
  // behind where it no longer is: an open list, the dim, the closing by a link.
  const page = await open('view=frame&filled', TABLET);
  const scrim = page.getByRole('button', { name: 'Close navigation', exact: true });
  assert.equal(await scrim.count(), 0);
  await page.evaluate(() => window.pageParts.openNav(true));
  await cross(page, PHONE);
  await slidTo(page, 0);
  await page.evaluate(() => window.pageParts.openNav(true));
  await slidTo(page, PHONE.width - 56);
  await scrim.click();
  await slidTo(page, 0);
  const openList = async () => {
    await page.evaluate(() => window.pageParts.openNav(true));
    await slidTo(page, PHONE.width - 56);
  };
  const clickLink = () =>
    page
      .getByTestId('room')
      .first()
      .evaluate((el) => {
        const link = document.createElement('a');
        el.append(link);
        link.click();
        link.remove();
      });
  await openList();
  await clickLink();
  await slidTo(page, 0);
  await openList();
  await cross(page, TABLET);
  assert.deepEqual(await arrangement(page), expected.get(TABLET), 'widened with the list open');
  assert.equal(await scrim.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.pageParts.mounts), { nav: 1, page: 1 });
  await page.close();
  console.log('crossing 750 px: state, scrolling, text and focus stay, and the layout is right');
};

/** The list under its header: the room around the rows, and its scrolling. */
const list = async () => {
  const page = await open('view=frame');
  const content = page.getByTestId('nav-content');
  await assertStyles('the list', content, {
    paddingTop: '8px',
    paddingRight: '0px',
    paddingBottom: '32px',
    paddingLeft: '8px',
  });
  const scroller = page.locator('[data-scroll-ref]');
  assert.equal(await scroller.count(), 1, 'the ref is given the element that scrolls');
  const { top, bottom, left, right } = await box(scroller);
  assert.deepEqual([top, bottom, left, right], [54, 900, 66, 322]);
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const last = await box(page.getByTestId('room').last());
  assert.equal(last.bottom, 900 - 32, 'the last row stops short of the end');
  assert.equal((await box(page.getByTestId('nav-header'))).top, 0, 'the header stays');
  await page.close();

  const short = await open('view=frame&rooms=2');
  assert.equal((await box(short.getByTestId('nav-content'))).bottom, 900, 'a short list fills');
  await short.close();
  console.log('list: padding, scrolling and the ref to what scrolls');
};

/** The content of a page: its margins, its widest width, and the hero. */
const content = async () => {
  // Beside the 16 px at its left, and what is kept free for the bar at its right.
  for (const [width, room] of [
    [390, 374],
    [900, 561],
    [1280, 941],
    [1600, 1261],
  ]) {
    const page = await open('view=frame', { width });
    await assertStyles(`the content at ${width} px`, page.getByTestId('page-content'), {
      paddingTop: '16px',
      paddingRight: '0px',
      paddingBottom: '100px',
      paddingLeft: '16px',
    });
    const outer = await box(page.getByTestId('page-content'));
    const middle = await box(page.getByTestId('page-center'));
    const inner = await box(page.getByTestId('page-hero-section'));
    const center = Math.min(964, room - (await freeBeside(page.getByTestId('page-center'))));
    assert.equal(middle.width, center, `the center at ${width} px`);
    assert.equal(inner.width, Math.min(466, center), `the section at ${width} px`);
    const centered = (part, from, to) =>
      assert.ok(Math.abs(part.left - from - (to - part.right)) < 0.1, `centered at ${width} px`);
    centered(middle, outer.left + 16, outer.right);
    centered(inner, middle.left, middle.right);
    await page.close();
  }

  const page = await open('view=frame');
  await assertStyles('the hero section', page.getByTestId('page-hero-section'), {
    paddingTop: '40px',
    paddingRight: '0px',
    paddingBottom: '40px',
    paddingLeft: '0px',
  });
  const section = await box(page.getByTestId('page-hero-section'));
  const icon = await box(page.getByTestId('hero-icon'));
  const title = page.getByText('Create Room', { exact: true });
  const line = page.getByText('Build a room', { exact: true });
  const children = await box(page.getByTestId('hero-children'));
  const middle = (section.left + section.right) / 2;
  assert.equal(icon.top, section.top + 40);
  assert.equal((icon.left + icon.right) / 2, middle, 'the icon is centered');
  assert.equal((await box(title)).top, icon.bottom + 16);
  assert.equal((await box(line)).top, (await box(title)).bottom + 8);
  assert.equal(children.top, (await box(line)).bottom + 16);
  assert.deepEqual([children.left, children.width], [section.left, 466]);
  await assertStyles('the title', title, {
    fontSize: '25px',
    lineHeight: '30px',
    fontWeight: '600',
    textAlign: 'center',
    opacity: '1',
  });
  await assertStyles('the line under it', line, {
    fontSize: '15px',
    lineHeight: '22px',
    fontWeight: '400',
    textAlign: 'center',
    opacity: '0.9',
  });
  const heading = page.getByRole('heading', { level: 2 });
  assert.equal(await heading.count(), 1, 'the hero is one heading');
  assert.equal((await heading.textContent())?.startsWith('Create Room'), true);
  await page.close();
  console.log('content: margins, widest widths and the hero');
};

const heroEmpty = async () => {
  for (const name of THEMES) {
    const page = await open('view=parts', { theme: name });
    const card = page.locator('[data-testid="hero-empty"] > *');
    await assertStyles(`the empty hero in ${name}`, card, {
      width: '600px',
      height: '450px',
      minHeight: '450px',
      paddingTop: '16px',
      paddingLeft: '16px',
      borderTopLeftRadius: '8px',
      borderBottomRightRadius: '8px',
      borderTopWidth: '0px',
      backgroundColor: await theme(page, 'SurfaceVariant.Container'),
      color: await theme(page, 'SurfaceVariant.OnContainer'),
    });
    const frame = await box(card);
    const first = await box(page.getByTestId('empty-first'));
    const second = await box(page.getByTestId('empty-second'));
    assert.equal(second.top - first.bottom, 8);
    assert.ok(Math.abs(first.top - frame.top - (frame.bottom - second.bottom)) < 0.1);
    assert.ok(Math.abs(first.left - frame.left - (frame.right - first.right)) < 0.1);
    assert.equal(
      await paintedOn(page.getByTestId('splash')),
      await theme(page, 'Background.Container'),
      `the page color of the splash in ${name}`
    );
    assert.equal(
      (await styles(page.getByTestId('splash'), 'backgroundImage')).backgroundImage,
      'none'
    );
    await page.close();
  }
  console.log('empty hero and splash: size, middle and colors in both themes');
};

/** A crash stays in its part of the frame, and a new address tries again. */
const crashes = async () => {
  for (const width of [1280, 390]) {
    const page = await open('view=frame', { width });
    const said = (what) => page.getByText(`${what} couldn't be displayed`, { exact: true });
    await page.evaluate(() => window.pageParts.crash('page'));
    await said('This page').waitFor();
    assert.equal(await page.getByTestId('nav-header').count(), 1, 'the list stays');
    assert.equal(await said('Navigation').count(), 0);
    assert.equal(
      await paintedOn(page.locator('[role="alert"]')),
      await theme(page, 'Background.Container'),
      `the color under the message at ${width} px`
    );
    await page.evaluate(() => {
      window.pageParts.crash(undefined);
      window.pageParts.go('/home/other-room');
    });
    await page.getByTestId('page').waitFor();
    assert.equal(await said('This page').count(), 0);

    await page.evaluate(() => window.pageParts.crash('nav'));
    await said('Navigation').waitFor({ state: 'attached' });
    assert.equal(await page.getByTestId('page').count(), 1, 'the page stays');
    const alert = await box(page.locator('[role="alert"]'));
    assert.deepEqual(
      [alert.left, alert.width],
      width === 390 ? [66, 268] : [66, 256],
      'the message keeps the width of the list'
    );
    await page.evaluate(() => window.pageParts.crash(undefined));
    // On a phone the list is out of reach until the page is aside.
    await page.evaluate(() => window.pageParts.openNav(true));
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.getByTestId('nav-header').waitFor();
    assert.equal(await said('Navigation').count(), 0);
    await page.close();
  }
  console.log('crashes: the list and the page each say so in their own place');
};

/** The stylesheet under everything: text, links, controls. */
const baseStyles = async () => {
  for (const name of THEMES) {
    const page = await open('view=base', { theme: name });
    await assertStyles('the window', page.locator('html'), { overflow: 'hidden', height: '900px' });
    await assertStyles('the body', page.locator('body'), {
      marginTop: '0px',
      marginLeft: '0px',
      paddingTop: '0px',
      height: '900px',
      fontFamily: 'InterVariable, Twemoji, sans-serif',
      fontSize: '16px',
      fontWeight: '400',
      fontVariantLigatures: 'no-contextual',
    });
    const link = page.getByRole('link', { name: 'A link' });
    await assertStyles(`a link in ${name}`, link, {
      color: await theme(page, 'dirac.Link'),
      textDecorationLine: 'none',
    });
    await link.hover();
    assert.equal((await styles(link, 'textDecorationLine')).textDecorationLine, 'underline');
    await page.close();
  }

  const page = await open('view=base');
  await assertStyles('bold text', page.locator('b'), { fontWeight: '500' });
  const inherited = {
    marginTop: '0px',
    paddingTop: '0px',
    paddingLeft: '0px',
    borderTopWidth: '0px',
    backgroundColor: NONE,
    color: 'rgb(1, 2, 3)',
    fontFamily: 'InterVariable, Twemoji, sans-serif',
    fontSize: '20px',
    fontWeight: '700',
    lineHeight: '30px',
    letterSpacing: '1px',
    boxSizing: 'border-box',
  };
  await assertStyles('a button', page.getByRole('button', { name: 'A button' }), {
    ...inherited,
    maxWidth: '100%',
    textAlign: 'start',
  });
  await assertStyles('a text area', page.getByLabel('Area'), { ...inherited, appearance: 'none' });
  await assertStyles('a text field', page.locator('#field'), { appearance: 'none' });
  await assertStyles('a checkbox', page.getByLabel('Check'), { appearance: 'none' });
  await assertStyles('sound without controls', page.getByTestId('audio-bare'), { display: 'none' });
  assert.equal(await page.getByTestId('audio-controls').isVisible(), true);
  await assertStyles('a touched element', page.locator('a').first(), {
    // Firefox has no such highlight.
    ...(browser.browserType().name() === 'firefox' ? {} : { webkitTapHighlightColor: NONE }),
  });
  // The app's own emoji font, not the system's.
  await assertStyles('emoji', page.getByTestId('emoji'), { fontFamily: 'Twemoji' });
  await page.evaluate(() => document.fonts.load('20px Twemoji', '😀'));
  assert.equal(await page.evaluate(() => document.fonts.check('20px Twemoji', '😀')), true);
  assert.equal(
    await page.evaluate(
      () => [...document.fonts].find((font) => /Twemoji/.test(font.family))?.status
    ),
    'loaded'
  );
  await page.close();
  console.log('base: text, links, controls and the emoji font');
};

/** The edges the app keeps clear of, by platform. */
const edges = async () => {
  const insets = (page) =>
    page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText =
        'position:fixed;padding:var(--safe-area-top) var(--safe-area-right) var(--safe-area-bottom) var(--safe-area-left);margin-top:var(--window-inset-top)';
      document.body.append(probe);
      const { padding, marginTop } = getComputedStyle(probe);
      probe.remove();
      const root = getComputedStyle(document.getElementById('root') ?? document.body).padding;
      return { safe: padding, window: marginTop, root };
    });
  const display = async (page, sides) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: sides });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  };
  const bars = (page, sides) =>
    page.evaluate((given) => {
      Object.entries(given).forEach(([name, value]) =>
        document.documentElement.style.setProperty(`--android-${name}`, value)
      );
    }, sides);

  // Playwright gives a page a display with a cutout in Chromium only.
  const cutouts = isChromium(browser);
  if (!cutouts) console.log('SKIP the insets of the display: they need Chromium');
  const plain = await open('view=base');
  assert.deepEqual(await insets(plain), { safe: '0px', window: '0px', root: '0px' });
  if (cutouts) {
    await display(plain, { top: 40, right: 10, bottom: 20, left: 12 });
    // The root element keeps clear of every edge, as on an iPad.
    assert.deepEqual(await insets(plain), {
      safe: '40px 10px 20px 12px',
      window: '40px',
      root: '40px 10px 20px 12px',
    });
    await bars(plain, { 'inset-top': '90px' });
    assert.equal((await insets(plain)).window, '40px', 'the bars are the Android app’s alone');
  }
  await plain.close();

  if (cutouts) {
    // Around columns side by side it leaves the edge below to them.
    const columns = await open('view=frame');
    await display(columns, { top: 40, right: 10, bottom: 20, left: 12 });
    assert.equal((await insets(columns)).root, '40px 10px 0px 12px');
    await columns.close();
  }

  const android = await open('view=base', { userAgent: ANDROID });
  assert.deepEqual(await insets(android), { safe: '0px', window: '0px', root: '0px' });
  await bars(android, {
    'inset-top': '24px',
    'inset-right': '48px',
    'inset-bottom': '16px',
    'inset-left': '2px',
  });
  assert.deepEqual(await insets(android), {
    safe: '24px 48px 16px 2px',
    window: '24px',
    root: '24px 48px 16px 2px',
  });
  if (cutouts) {
    // The larger of the bars and the display cutout, side by side.
    await display(android, { top: 40, right: 10, bottom: 20, left: 12 });
    assert.equal((await insets(android)).safe, '40px 48px 20px 12px');
    // With the keyboard open nothing is left of the cutout below.
    await bars(android, { 'cutout-bottom-scale': '0', 'inset-bottom': '0px' });
    assert.equal((await insets(android)).safe, '40px 48px 0px 12px');
  }
  // Locking the page's scroll writes a padding on the body, not on the root.
  await android.evaluate(() => {
    document.body.style.paddingTop = '0px';
  });
  assert.equal((await insets(android)).root, cutouts ? '40px 48px 0px 12px' : '24px 48px 16px 2px');
  await assertStyles('the root element', android.locator('#root'), {
    width: '1280px',
    height: '900px',
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
  });
  await android.close();
  console.log('edges: insets of the display and the Android bars');
};

/** In the app of an iPhone or iPad a list runs on under the home bar, and nowhere else. */
const runningOn = async () => {
  if (!isChromium(browser)) {
    console.log('SKIP lists that run on: they need the insets of a display, and so Chromium');
    return;
  }
  const HOME_BAR = 34;
  const [height, edge] = [900, 900 - HOME_BAR];
  for (const width of [1280, 390]) {
    // eslint-disable-next-line no-await-in-loop
    const page = await open('view=frame', { width, height });
    // eslint-disable-next-line no-await-in-loop
    const cdp = await page.context().newCDPSession(page);
    // eslint-disable-next-line no-await-in-loop
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: HOME_BAR } });
    /** Where the list ends, and its last row once it is scrolled as far as it goes. */
    const ends = () =>
      page.evaluate(async () => {
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
        const list = document.querySelector('[data-scroll-ref]');
        list.scrollTop = list.scrollHeight;
        const rows = list.querySelectorAll('[data-testid="room"]');
        const bottom = (element) => Math.round(element.getBoundingClientRect().bottom);
        return { list: bottom(list), row: bottom(rows[rows.length - 1]) };
      });
    const cover = (px) =>
      page.evaluate((given) => {
        document.documentElement.style.setProperty('--keyboard-cover', given);
      }, px);

    // eslint-disable-next-line no-await-in-loop
    const elsewhere = await ends();
    assert.equal(elsewhere.list, edge, `${width}: elsewhere it ends above the bar`);
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate(() => {
      document.body.dataset.listsRunOn = '';
    });
    // eslint-disable-next-line no-await-in-loop
    const app = await ends();
    assert.equal(app.list, height, `${width}: it reaches the window's edge`);
    assert.equal(app.row, elsewhere.row, `${width}: its last row rests where it did`);
    // eslint-disable-next-line no-await-in-loop
    await cover('400px');
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await ends()).list, height - 400, `${width}: over a keyboard it ends`);
    // eslint-disable-next-line no-await-in-loop
    await page.close();
  }
  console.log('lists that run on under the home bar');
};

/** On Android the strips at the edges take the color of the page shown. */
const stripColor = async () => {
  const strip = (page) =>
    page.evaluate(() => document.body.style.getPropertyValue('--app-android-safe-area-background'));
  const android = await open('view=frame', { userAgent: ANDROID });
  assert.equal(await paintedOn(android.locator('body')), await theme(android, 'Surface.Container'));
  await android.evaluate(() => window.pageParts.showPage(false));
  await android.getByTestId('page').waitFor({ state: 'detached' });
  // The strip's color is taken back once React is done with the page.
  await android.waitForFunction(
    () => !document.body.style.getPropertyValue('--app-android-safe-area-background')
  );
  assert.equal(await strip(android), '', 'nothing is left of a page that is gone');
  assert.equal(
    await paintedOn(android.locator('body')),
    await theme(android, 'Background.Container')
  );
  await android.close();

  // The layers of a phone color the strips as well: with the list open they are
  // the list's, and once the window is wider the page's again.
  const turned = await open('view=frame', { userAgent: ANDROID, width: 700 });
  const painted = async (role, when) => {
    const expected = await theme(turned, role);
    await turned.waitForFunction(
      (color) => getComputedStyle(document.body).backgroundColor === color,
      expected
    );
    assert.equal(await paintedOn(turned.locator('body')), expected, when);
  };
  await painted('Surface.Container', 'a page on a phone');
  await turned.evaluate(() => window.pageParts.openNav(true));
  await painted('Background.Container', 'the list on a phone');
  await turned.setViewportSize({ width: 900, height: 700 });
  await turned.getByTestId('client-content').waitFor({ state: 'detached' });
  await painted('Surface.Container', 'the page once the window is wider');
  await turned.evaluate(() => window.pageParts.showPage(false));
  await painted('Background.Container', 'no page');
  assert.equal(await strip(turned), '');
  await turned.close();

  const plain = await open('view=frame');
  assert.equal(await strip(plain), '');
  await plain.close();
  console.log('strips: the color of the page shown, on Android alone');
};

const modals = async () => {
  const wide = await open('view=modals&modal=wide');
  const seen = await box(wide.getByTestId('modal'));
  assert.deepEqual([seen.width, seen.height], [1088, 810], '85 and 90 hundredths of the window');
  await wide.setViewportSize({ width: 1000, height: 600 });
  const smaller = await box(wide.getByTestId('modal'));
  assert.deepEqual([smaller.width, smaller.height], [850, 600], 'a low window is filled');
  await wide.close();

  for (const [width, height] of [
    [390, 844],
    [1280, 900],
  ]) {
    const full = await open('view=modals&modal=full', { width, height });
    const modal = full.getByTestId('modal');
    const whole = await box(modal);
    assert.deepEqual([whole.left, whole.top, whole.right, whole.bottom], [0, 0, width, height]);
    await assertStyles('the full screen', modal, {
      borderTopLeftRadius: '0px',
      borderBottomRightRadius: '0px',
    });
    await full.evaluate(() => {
      Object.entries({ top: 24, right: 6, bottom: 16, left: 4 }).forEach(([side, size]) =>
        document.documentElement.style.setProperty(`--safe-area-${side}`, `${size}px`)
      );
    });
    const padded = await box(modal);
    assert.deepEqual([padded.width, padded.height], [width, height], 'it reaches the edges');
    const body = await box(full.getByTestId('modal-body'));
    assert.deepEqual(
      [body.left, body.top, body.right, body.bottom],
      [4, 24, width - 6, height - 16],
      'what it shows keeps clear of them'
    );
    await full.close();
  }
  console.log('modals: the wide frame and the full screen');
};

try {
  await Promise.all([headers(), passedOn(), wideFrame(), phoneFrame()]);
  await Promise.all([kept(), list(), content(), heroEmpty()]);
  await Promise.all([
    crashes(),
    baseStyles(),
    edges(),
    stripColor(),
    runningOn(),
    modals(),
    crossed(),
  ]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
