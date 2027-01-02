import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.MOBILE_SURFACES_TEST_BROWSER ?? 'msedge');
const base = process.env.MOBILE_SURFACES_TEST_URL ?? 'http://127.0.0.1:8085';
try {
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await mobileContext.newPage();
  const errors = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  await page.goto(`${base}/tests/mobile-surfaces.html`);
  const drawer = page.locator('[data-vaul-drawer]');
  async function fullScreen(title) {
    await page.getByText(title, { exact: true }).last().waitFor();
    assert.equal(await drawer.count(), 0);
    const bounds = await page
      .getByText(title, { exact: true })
      .last()
      .evaluate((el) => {
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          const rect = node.getBoundingClientRect();
          if (Math.abs(rect.width - innerWidth) < 1 && Math.abs(rect.height - innerHeight) < 1)
            return true;
        }
        return false;
      });
    assert.equal(bounds, true, `${title} should fill the viewport`);
  }
  await page.getByRole('button', { name: 'search', exact: true }).click();
  await fullScreen('Find Rooms');
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'INPUT');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByText('Find Rooms', { exact: true }).waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'join', exact: true }).click();
  await fullScreen('Join with Address');
  await page.locator('input[name="addressInput"]').fill('invalid');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByText('Invalid Address', { exact: true }).waitFor();
  await page.locator('input[name="addressInput"]').fill('#community:test');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByTestId('address').filter({ hasText: '#community:test' }).waitFor();
  await page.getByTestId('location').filter({ hasText: '/opened/' }).waitFor();

  for (const [button, title] of [
    ['create-room', 'Create a room'],
    ['create-space', 'Create a space'],
  ]) {
    await page.getByRole('button', { name: button, exact: true }).click();
    await fullScreen(title);
    await page.evaluate(() => history.back());
    // The page and its box both have the title.
    await page.getByText(title, { exact: true }).last().waitFor({ state: 'detached' });
  }

  await page.getByRole('button', { name: 'topic', exact: true }).click();
  await drawer.waitFor();
  const end = page.getByText('Topic end', { exact: false });
  // The entire long topic must fit in scrollable content, not be clipped by its old modal frame.
  await page.waitForTimeout(350);
  await drawer.evaluate((el) => {
    for (const child of el.querySelectorAll('*'))
      if (child.scrollHeight > child.clientHeight) child.scrollTop = child.scrollHeight;
  });
  await end.waitFor();
  const tailVisible = await drawer.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.textContent.endsWith('Topic end')) {
        const range = document.createRange();
        range.setStart(node, node.textContent.length - 'Topic end'.length);
        range.setEnd(node, node.textContent.length);
        const rect = range.getBoundingClientRect();
        const sheet = el.getBoundingClientRect();
        return rect.top >= sheet.top && rect.bottom <= sheet.bottom;
      }
    }
    return false;
  });
  assert.equal(tailVisible, true, 'long topics must scroll to the final line');
  if (process.env.MOBILE_SURFACES_SCREENSHOT)
    await page.screenshot({ path: process.env.MOBILE_SURFACES_SCREENSHOT });
  await page.evaluate(() => history.back());
  await drawer.waitFor({ state: 'detached' });

  for (const action of ['View Source', 'Report']) {
    await page.getByRole('button', { name: 'menu', exact: true }).click();
    await page.getByRole('button', { name: action, exact: true }).click();
    await page
      .getByText(action === 'Report' ? 'Report Message' : 'Source Code', { exact: true })
      .last()
      .waitFor();
    if (action === 'Report') assert.equal(await drawer.count(), 1, 'report replaces the menu');
    else {
      await fullScreen('Source Code');
      // The event as the server has it, not the timeline's copy of it.
      const source = page.getByText('"origin_server_ts": 1600000000000', { exact: false });
      await source.waitFor();
      const shown = await source.evaluate((el) => el.closest('pre, code, [class]')?.textContent);
      assert.match(shown, /"event_id": "\$message"/);
      assert.match(shown, /"sender": "@other:example.org"/);
      assert.doesNotMatch(shown, /"eventId"/);
    }
    if (action === 'Report') {
      await page.getByRole('textbox', { name: 'Reason', exact: true }).fill('Test reason');
      await page.getByRole('button', { name: 'Report', exact: true }).click();
      await page.getByText('Report sent.').waitFor();
      assert.deepEqual(await page.evaluate(() => window.mobileSurfaceTests.reports), [
        {
          method: 'POST',
          path: '/_matrix/client/v3/rooms/!room%3Aexample.org/report/%24message',
          body: { score: -100, reason: 'Test reason' },
        },
      ]);
    }
    await page.evaluate(() => history.back());
    await drawer.waitFor({ state: 'detached' });
    await page
      .getByText(action === 'Report' ? 'Report Message' : 'Source Code', { exact: true })
      .last()
      .waitFor({ state: 'detached' });
  }

  // A slow device takes its time over the step back that the menu leaves with:
  // what was opened from the menu stays once it has landed.
  await page.evaluate(() => {
    window.history.go = (entries) => {
      delete window.history.go;
      setTimeout(() => window.history.go(entries), 2000);
    };
  });
  await page.getByRole('button', { name: 'menu', exact: true }).click();
  await page.getByRole('button', { name: 'View Source', exact: true }).click();
  await page.waitForTimeout(3000);
  await fullScreen('Source Code');
  await page.evaluate(() => history.back());
  await page.getByText('Source Code', { exact: true }).last().waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'settings', exact: true }).click();
  await page.getByRole('button', { name: 'Open nested confirmation' }).click();
  await page.getByRole('textbox', { name: 'Nested input' }).click();
  assert.equal(
    await page
      .getByRole('textbox', { name: 'Nested input' })
      .evaluate((el) => document.activeElement === el),
    true,
    'nested fields retain keyboard focus'
  );
  await page.getByRole('textbox', { name: 'Nested input' }).fill('Still open');
  await page.getByRole('button', { name: 'Close nested' }).click();
  await drawer.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Open nested confirmation' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  await page.reload();
  await page.getByRole('button', { name: 'pwa', exact: true }).click();
  await drawer.waitFor();
  await page.getByRole('button', { name: 'Not now' }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.ok(await page.evaluate(() => localStorage.getItem('pwa_install_dismissed_at')));

  await page.getByRole('button', { name: 'uia', exact: true }).click();
  await fullScreen('Password');
  const password = page.locator('input[name="passwordInput"]');
  await password.fill('example password');
  assert.equal(await password.evaluate((el) => document.activeElement === el), true);
  const stageWidth = await password.evaluate(
    (el) => el.closest('form')?.getBoundingClientRect().width
  );
  assert.equal(stageWidth, 390, 'authentication form spans the mobile viewport');
  await page.getByRole('button', { name: 'Exit authentication' }).click();
  await password.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'share', exact: true }).click();
  await fullScreen('Share');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByText('Share', { exact: true }).waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);

  for (const mode of ['fullscreen', 'drawer', 'attachment', 'emoji']) {
    await page.goto(`${base}/tests/mobile-surfaces.html?stack=${mode}`);
    await page.getByRole('button', { name: 'Open child', exact: true }).click();
    const input = page.getByRole('textbox', { name: 'Child input', exact: true });
    await input.click();
    assert.equal(
      await input.evaluate((el) => document.activeElement === el),
      true,
      `${mode} child owns focus`
    );
    await page.getByRole('button', { name: 'Open grandchild', exact: true }).click();
    const grandchild = page.getByRole('textbox', { name: 'Grandchild input', exact: true });
    await grandchild.click();
    assert.equal(
      await grandchild.evaluate((el) => document.activeElement === el),
      true,
      `${mode} grandchild owns focus`
    );
    await page.evaluate(() => history.back());
    await grandchild.waitFor({ state: 'detached' });
    await input.click();
    assert.equal(
      await input.evaluate((el) => document.activeElement === el),
      true,
      'Back restores child interaction'
    );
    await page.getByRole('button', { name: 'Close child', exact: true }).click();
    await input.waitFor({ state: 'detached' });
    const parent = page.getByRole('textbox', { name: 'Parent input', exact: true });
    await parent.click();
    assert.equal(
      await parent.evaluate((el) => document.activeElement === el),
      true,
      'parent is preserved and interactive'
    );
    await page.evaluate(() => history.back());
    await page.getByText('Stack closed', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), [], mode);
  }

  await page.evaluate(() => localStorage.clear());
  await page.close();

  // A real router is essential: MemoryRouter hides leftover browser-history entries.
  for (const router of ['browser', 'hash']) {
    const historyPage = await mobileContext.newPage();
    historyPage.on('pageerror', (error) => errors.push(error.message));
    await historyPage.goto(`${base}/tests/mobile-surfaces.html?before=${router}`);
    const before = historyPage.url();
    await historyPage.goto(`${base}/tests/mobile-surfaces.html?router=${router}`);
    const start = historyPage.url();
    await historyPage.getByRole('button', { name: 'join', exact: true }).click();
    await historyPage.locator('input[name="addressInput"]').fill('#community:test');
    await historyPage.getByRole('button', { name: 'Open', exact: true }).click();
    await historyPage.getByTestId('location').filter({ hasText: '/opened/' }).waitFor();
    await historyPage.goBack();
    assert.equal(historyPage.url(), start, 'one Back returns to the original route');
    assert.deepEqual(await historyPage.evaluate(() => window.mockBackend.unhandled()), [], router);
    await historyPage.goBack();
    assert.equal(
      historyPage.url(),
      before,
      'the next Back leaves the route, with no dead surface entries'
    );
    await historyPage.goto(`${base}/tests/mobile-surfaces.html?router=${router}`);
    await historyPage.getByRole('button', { name: 'reset-complete', exact: true }).click();
    await historyPage.locator('[data-vaul-drawer]').waitFor();
    await historyPage.getByRole('button', { name: 'Sign In', exact: true }).click();
    await historyPage.getByTestId('location').filter({ hasText: '/login' }).waitFor();
    assert.deepEqual(await historyPage.evaluate(() => window.mockBackend.unhandled()), [], router);
    await historyPage.close();
  }

  // A sheet spans a phone's screen, also on its side, and stands in the middle
  // of a tablet's, no wider than its rows can be read across.
  for (const { device, viewport, width } of [
    { device: 'Mobile', viewport: { width: 390, height: 844 }, width: 390 },
    { device: 'Mobile', viewport: { width: 844, height: 390 }, width: 844 },
    { device: '', viewport: { width: 1280, height: 800 }, width: 640 },
    { device: '', viewport: { width: 800, height: 1280 }, width: 640 },
  ]) {
    const context = await browser.newContext({
      viewport,
      screen: viewport,
      hasTouch: true,
      userAgent: `Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 ${device} Safari/537.36`,
    });
    const sheetPage = await context.newPage();
    sheetPage.on('pageerror', (error) => errors.push(error.message));
    await sheetPage.goto(`${base}/tests/mobile-surfaces.html`);
    await sheetPage.getByRole('button', { name: 'menu', exact: true }).click();
    const sheet = sheetPage.locator('[data-vaul-drawer]');
    await sheet.waitFor();
    const box = await sheet.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      return { left, width: right - left, beside: window.innerWidth - right };
    });
    assert.equal(box.width, width, `a sheet on ${viewport.width} x ${viewport.height}`);
    assert.equal(box.left, box.beside, 'the sheet is in the middle');
    await context.close();
  }

  // On a large phone on its side a page is a box, in the middle of what the
  // keyboard leaves of the window (`utils/pageStaysPut.ts` says how much).
  {
    const viewport = { width: 956, height: 440 };
    const context = await browser.newContext({
      viewport,
      screen: viewport,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
    });
    const side = await context.newPage();
    side.on('pageerror', (error) => errors.push(error.message));
    await side.goto(`${base}/tests/mobile-surfaces.html?mobile=false`);
    await side.getByRole('button', { name: 'join', exact: true }).click();
    const field = side.locator('input[name="addressInput"]');
    await field.click();
    const stands = () =>
      side.locator('[data-mobile-fullscreen]').evaluate(async (element) => {
        await Promise.all(element.getAnimations().map(({ finished }) => finished));
        const { top, bottom, width } = element.getBoundingClientRect();
        return { top: Math.round(top), bottom: Math.round(bottom), width };
      });
    const before = await stands();
    assert.ok(before.width < viewport.width, 'a box, not the whole window');
    assert.ok(Math.abs(before.top - (viewport.height - before.bottom)) <= 1, 'in the middle');
    const cover = (px) =>
      side.evaluate(
        (value) => document.documentElement.style.setProperty('--keyboard-cover', value),
        `${px}px`
      );
    await cover(232);
    const typing = await stands();
    assert.ok(typing.top >= 0 && typing.bottom <= 208, `above the keyboard: ${typing.bottom}`);
    await field.scrollIntoViewIfNeeded();
    const { y, height } = await field.boundingBox();
    assert.ok(y >= typing.top && y + height <= typing.bottom + 1, 'its field can be seen');
    await cover(0);
    assert.deepEqual(await stands(), before);
    await context.close();
  }

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  desktop.on('pageerror', (error) => errors.push(error.message));
  await desktop.goto(`${base}/tests/mobile-surfaces.html?mobile=false`);
  await desktop.getByRole('button', { name: 'search', exact: true }).click();
  await desktop.getByPlaceholder('Search rooms, direct chats and spaces by name').waitFor();
  assert.equal(await desktop.locator('[data-vaul-drawer]').count(), 0);
  assert.equal(await desktop.evaluate(() => document.activeElement?.tagName), 'INPUT');
  await desktop.keyboard.press('Escape');
  await desktop.getByRole('button', { name: 'topic', exact: true }).click();
  await desktop.getByText('Test topic', { exact: true }).waitFor();
  assert.equal(await desktop.locator('[data-vaul-drawer]').count(), 0);
  assert.deepEqual(await desktop.evaluate(() => window.mockBackend.unhandled()), []);
  assert.deepEqual(errors, []);
  console.log(
    'Mobile full-screen navigation, drawers, message handoff, nested settings, PWA dismissal, and desktop presentation passed.'
  );
} finally {
  await browser.close();
}
