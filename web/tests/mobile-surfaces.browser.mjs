import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const base = process.env.MOBILE_SURFACES_TEST_URL ?? 'http://127.0.0.1:8085';
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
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

  await page.getByRole('button', { name: 'Add Server', exact: true }).click();
  await fullScreen('Add Server');
  await page.locator('input[name="serverInput"]').fill('matrix.org');
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByTestId('location').filter({ hasText: 'matrix.org' }).waitFor();

  for (const [button, title] of [
    ['create-room', 'New Chat Room'],
    ['create-space', 'New Space'],
    ['existing', 'Add Existing'],
    ['Enable', 'Setup Device Verification'],
  ]) {
    await page.getByRole('button', { name: button, exact: true }).click();
    await fullScreen(title);
    await page.evaluate(() => history.back());
    await page.getByText(title, { exact: true }).waitFor({ state: 'detached' });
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
    else await fullScreen('Source Code');
    if (action === 'Report') {
      await page.locator('input[name="reasonInput"]').fill('Test reason');
      await page.getByRole('button', { name: 'Report', exact: true }).click();
      await page.getByText('Message has been reported to server.').waitFor();
      assert.equal(await page.evaluate(() => window.mobileSurfaceTests.reports.length), 1);
    }
    await page.evaluate(() => history.back());
    await drawer.waitFor({ state: 'detached' });
    await page
      .getByText(action === 'Report' ? 'Report Message' : 'Source Code', { exact: true })
      .last()
      .waitFor({ state: 'detached' });
  }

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
  await page.reload();
  await page.getByRole('button', { name: 'pwa', exact: true }).click();
  await drawer.waitFor();
  await page.getByRole('button', { name: 'Not now' }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.ok(await page.evaluate(() => localStorage.getItem('pwa_install_dismissed_at')));

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  desktop.on('pageerror', (error) => errors.push(error.message));
  await desktop.goto(`${base}/tests/mobile-surfaces.html?mobile=false`);
  await desktop.getByRole('button', { name: 'search', exact: true }).click();
  await desktop.getByPlaceholder('Search in Room, DM, and Space names').waitFor();
  assert.equal(await desktop.locator('[data-vaul-drawer]').count(), 0);
  assert.equal(await desktop.evaluate(() => document.activeElement?.tagName), 'INPUT');
  await desktop.keyboard.press('Escape');
  await desktop.getByRole('button', { name: 'topic', exact: true }).click();
  await desktop.getByText('Test topic', { exact: true }).waitFor();
  assert.equal(await desktop.locator('[data-vaul-drawer]').count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    'Mobile full-screen navigation, drawers, message handoff, nested settings, PWA dismissal, and desktop presentation passed.'
  );
} finally {
  await browser.close();
}
