// A room opened again shows a link preview it showed before at once, card and
// picture, in the first frame its message is drawn: nothing grows below the
// room's bottom after it was placed there, so the room stays at its bottom
// without having to be put back. The homeserver's preview of the link is
// answered at the worker boundary (the rig's homeservers fetch no previews),
// with a picture uploaded to the homeserver, fetched as any preview picture.
// It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const PATIENCE = { timeout: 60_000 };
const LINK = 'https://harbor.example.org/schedule';
const TITLE = 'Harbor schedule';

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const picture = await friend.upload(png(64, [40, 120, 200]));
const room = async (name, lines) => {
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  const latest = await lines.reduce(async (previous, line) => {
    await previous;
    return friend.send(roomId, line);
  }, Promise.resolve(undefined));
  await me.post(`/rooms/${encodeURIComponent(roomId)}/read_markers`, {
    'm.fully_read': latest,
    'm.read': latest,
  });
  return { roomId, name };
};
const dock = await room('Dock', ['the dock is quiet']);
const pier = await room('Pier', [
  ...Array.from({ length: 12 }, (_, index) => `pier line ${index}\nand another\nand one more`),
  `the times are here ${LINK}`,
]);

const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.route('**/config.json', (route) =>
  route.fulfill({
    json: {
      defaultHomeserver: 0,
      homeserverList: [homeserver],
      allowCustomHomeservers: false,
      hashRouter: { enabled: true, basename: '/' },
    },
  })
);
// The homeserver's preview of the link, answered after a moment as a
// homeserver would; every other request goes through.
await context.addInitScript(
  ([link, title, image]) => {
    const listeners = new WeakMap();
    Reflect.set(window, 'previewAnswers', 0);
    [Worker, MessagePort].forEach((transport) => {
      const handler = Object.getOwnPropertyDescriptor(transport.prototype, 'onmessage');
      Object.defineProperty(transport.prototype, 'onmessage', {
        ...handler,
        set(listener) {
          listeners.set(this, listener);
          handler.set.call(this, listener);
        },
      });
      const send = transport.prototype.postMessage;
      // eslint-disable-next-line no-param-reassign
      transport.prototype.postMessage = function postMessage(message, ...rest) {
        const preview =
          message?.t === 'req' &&
          message.method === 'raw.request' &&
          String(message.params?.path).endsWith('/media/preview_url') &&
          (message.params?.query ?? []).some(([key, value]) => key === 'url' && value === link);
        if (!preview) return send.call(this, message, ...rest);
        setTimeout(() => {
          Reflect.set(window, 'previewAnswers', Reflect.get(window, 'previewAnswers') + 1);
          const result = {
            'og:title': title,
            'og:description': 'Departures and arrivals for the week',
            'og:image': image,
            'og:image:width': 64,
            'og:image:height': 64,
          };
          listeners
            .get(this)
            ?.call(
              this,
              new MessageEvent('message', { data: { t: 'res', id: message.id, ok: true, result } })
            );
        }, 300);
        return undefined;
      };
    });
  },
  [LINK, TITLE, picture]
);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const timeline = page.getByTestId('timeline');
const open = async (target) => {
  await page.locator(`[data-room-id="${target.roomId}"]`).first().click(PATIENCE);
  await page.getByTestId('room-title').getByText(target.name, { exact: true }).waitFor(PATIENCE);
};

try {
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${pier.roomId}"]`).first().waitFor(PATIENCE);

  // First visit: the preview is fetched, its card and picture appear.
  await open(pier);
  const card = timeline.getByTestId('url-previews').filter({ hasText: TITLE });
  await card.waitFor(PATIENCE);
  await card.locator('img').first().waitFor(PATIENCE);
  await open(dock);
  await timeline.getByText('the dock is quiet').first().waitFor(PATIENCE);

  // Every frame of the second visit, from the click: where the link's
  // message is drawn, its card and picture are drawn with it, and nothing
  // below the room's bottom grows once it is there.
  await page.evaluate(() => {
    const frames = [];
    Reflect.set(window, 'revisitFrames', frames);
    const start = performance.now();
    const take = () => {
      const scroll = document.querySelector('[data-testid="timeline"]');
      const row = scroll
        ? Array.from(scroll.querySelectorAll('[data-item-id]')).find((element) =>
            element.textContent?.includes('the times are here')
          )
        : undefined;
      if (scroll && row) {
        const previews = row.querySelector('[data-testid="url-previews"]');
        frames.push({
          card: !!previews && !!previews.textContent?.includes('Harbor schedule'),
          picture: !!previews?.querySelector('img'),
          // From the top of the link's message to the end: older messages may
          // still come in above it.
          height: Math.round(
            scroll.scrollHeight -
              scroll.scrollTop -
              (row.getBoundingClientRect().top - scroll.getBoundingClientRect().top)
          ),
          fromBottom: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
        });
      }
      if (performance.now() - start < 2500) requestAnimationFrame(take);
    };
    requestAnimationFrame(take);
  });
  const answersBefore = await page.evaluate(() => Reflect.get(window, 'previewAnswers'));
  await open(pier);
  await page.waitForTimeout(3000);
  const frames = await page.evaluate(() => Reflect.get(window, 'revisitFrames'));
  assert.ok(frames.length > 0, 'the link message was drawn on the second visit');
  const late = frames.filter((frame) => !frame.card || !frame.picture);
  assert.deepEqual(late, [], 'the card and its picture are drawn with the message');
  const heights = new Set(frames.map((frame) => frame.height));
  assert.equal(heights.size, 1, `nothing grew: ${JSON.stringify([...heights])}`);
  assert.ok(
    frames.every((frame) => frame.fromBottom <= 2),
    `the room stayed at its bottom: ${JSON.stringify(frames.map((frame) => frame.fromBottom))}`
  );
  assert.equal(
    await page.evaluate(() => Reflect.get(window, 'previewAnswers')),
    answersBefore,
    'the preview was not asked for again'
  );
  assert.deepEqual(errors, []);
  console.log(
    `PASS a link preview shown again is drawn with its message (${frames.length} frames)`
  );
} finally {
  await browser.close();
}
