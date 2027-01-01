// A page outlives its backend: the browser ends the worker, a newer build's
// worker takes over from another tab, a Dirac server is started again. What
// the page asks for about a message it still shows, before the new backend has
// told it of its messages, is about that message or is refused; it never
// reaches another one. What was refused is said, the words of an edit stay,
// and everything works once the messages are there.
//
// The first two ways run on the dev server; with `DIRAC_SERVER_BIN` and a
// built web client (`DIRAC_SERVER_WEB`, by default `dist`) the third runs, too.
// `NUMBERS_WAY` (`ended`, `moved` or `server`) runs one alone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { SERVER_SECRET, diracServer, onServerSignIn } from './support/diracServer.mjs';
import { device, eventually } from './support/homeserver.mjs';

const devServer = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  throw new Error('This suite needs a homeserver and two test accounts');
}
const binary = process.env.DIRAC_SERVER_BIN;
const WAYS = ['ended', 'moved', ...(binary ? ['server'] : [])].filter(
  (way) => !process.env.NUMBERS_WAY || process.env.NUMBERS_WAY === way
);
const PROTOCOL_VERSION = Number(
  /export const PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync(new URL('../src/backend/protocol.gen.ts', import.meta.url), 'utf8')
  )[1]
);
const PATIENCE = { timeout: 60_000 };
const SOON = { timeout: 20_000 };

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const browser = await launchBackendBrowser(browserName);

/**
 * In the page: with `numbersTest.hold()` the messages of a room wait on their
 * way from the backend until `letGo()`, as if it were slow to tell of them.
 * Everything else arrives.
 */
const holdMessages = () => {
  const view = /** @type {any} */ (window);
  const subs = new Set();
  let holding = false;
  /** @type {(() => void)[]} */
  let held = [];
  const isOurs = (down) => (down?.t === 'snap' || down?.t === 'diff') && subs.has(down.sub);
  const follow = (up) => {
    if (up?.t === 'sub' && up.stream === 'timeline') subs.add(up.id);
  };
  view.numbersTest = {
    scripts: {},
    answered: 0,
    hold: () => {
      holding = true;
    },
    held: () => held.length,
    letGo: () => {
      holding = false;
      const now = held;
      held = [];
      now.forEach((tell) => tell());
    },
  };
  const RealWorker = window.SharedWorker;
  if (RealWorker) {
    window.SharedWorker = class extends RealWorker {
      constructor(url, options) {
        super(url, options);
        view.numbersTest.scripts[options.name] = new URL(url, window.location.href).href;
        const { port } = this;
        const post = port.postMessage.bind(port);
        port.postMessage = (up, ...rest) => {
          follow(up);
          post(up, ...rest);
        };
        port.addEventListener('message', (event) => {
          if (!holding || !isOurs(event.data)) return;
          event.stopImmediatePropagation();
          held.push(() => port.dispatchEvent(new MessageEvent('message', { data: event.data })));
        });
      }
    };
  }
  const RealSocket = window.WebSocket;
  window.WebSocket = class extends RealSocket {
    constructor(url, protocols) {
      super(url, protocols);
      this.addEventListener('message', (event) => {
        if (!holding || typeof event.data !== 'string' || !event.data.startsWith('[')) return;
        const batch = JSON.parse(event.data);
        const ours = batch.filter(isOurs);
        if (ours.length === 0) return;
        event.stopImmediatePropagation();
        const tell = (downs) =>
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(downs) }));
        held.push(() => tell(ours));
        const others = batch.filter((down) => !isOurs(down));
        if (others.length > 0) tell(others);
      });
    }

    send(data) {
      if (typeof data === 'string' && /^[[{]/.test(data)) [JSON.parse(data)].flat().forEach(follow);
      super.send(data);
    }
  };
};

/** Puts a new backend under the open page, and waits until it runs. */
const replaceBy = {
  ended: async (page) => {
    const say = (message) =>
      page.evaluate((what) => {
        const channel = new BroadcastChannel('dirac-test-ends');
        channel.postMessage(what);
        channel.close();
      }, message);
    const life = () =>
      page.evaluate(
        () =>
          new Promise((answered) => {
            const channel = new BroadcastChannel('dirac-test-ends');
            const answer = (of) => {
              channel.close();
              answered(of);
            };
            channel.onmessage = ({ data }) => {
              if (data.t === 'here' && data.worker.startsWith('dirac-account')) answer(data);
            };
            channel.postMessage({ t: 'who', worker: 'dirac-account' });
            setTimeout(answer, 1_000);
          })
      );
    const old = await life();
    assert.ok(old, 'the worker answers');
    await say({ t: 'end', worker: old.worker });
    await eventually(async () => {
      const now = await life();
      return now !== undefined && now.life !== old.life;
    }, PATIENCE);
  },
  // Another tab of the browser has a newer build, whose workers tell theirs.
  moved: async (page) => {
    const scripts = await page.evaluate(() => ({
      .../** @type {any} */ (window).numbersTest.scripts,
    }));
    const other = await page.context().newPage();
    await other.goto(`${devServer}/tests/backend.html`);
    await other.evaluate(
      ([names, protocol]) =>
        Object.entries(names).forEach(([name, script]) => {
          const channel = new BroadcastChannel(`dirac-worker-version:${name}`);
          const newer = `${script}${script.includes('?') ? '&' : '?'}newer`;
          channel.postMessage({ build: Number.MAX_SAFE_INTEGER, protocol, script: newer });
          setTimeout(() => channel.close(), 1_000);
        }),
      /** @type {[Record<string, string>, number]} */ ([scripts, PROTOCOL_VERSION])
    );
    await eventually(
      () =>
        page.evaluate(() =>
          Object.entries(/** @type {any} */ (window).numbersTest.scripts).some(
            ([name, script]) => name.startsWith('dirac-account') && script.endsWith('newer')
          )
        ),
      PATIENCE
    );
    await other.close();
  },
  server: async (page, server) => {
    await server.stop();
    await page.getByText('Lost connection to the Dirac server. Reconnecting…').waitFor(PATIENCE);
    await server.start();
    await page
      .getByText('Lost connection to the Dirac server. Reconnecting…')
      .waitFor({ state: 'hidden', ...PATIENCE });
  },
};

const run = async (way) => {
  const server =
    way === 'server'
      ? await diracServer({
          binary,
          web: resolve(process.env.DIRAC_SERVER_WEB ?? 'dist'),
          port: Number(process.env.SERVER_TEST_PORT ?? 8097),
        })
      : undefined;
  const base = server?.base ?? devServer;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await server?.start();
    await context.addInitScript(holdMessages);
    const me = await device(homeserver, accounts[0]);
    const friend = await device(homeserver, accounts[1]);
    const title = `Numbers ${way} ${Date.now().toString(36)}`;
    const roomId = await me.createRoom({ name: title, preset: 'public_chat' });
    await friend.join(roomId);
    for (let n = 1; n <= 50; n += 1) await me.send(roomId, `Note ${n}`);
    const sent = {};
    for (const name of ['To react to', 'To edit', 'To delete']) {
      sent[name] = await me.send(roomId, name);
    }
    await friend.sendEvent(roomId, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: sent['To react to'], key: '🍋' },
    });
    for (let n = 51; n <= 53; n += 1) await me.send(roomId, `Note ${n}`);

    const page = await context.newPage();
    if (server) {
      await page.goto(`${base}/`);
      await page.waitForURL(onServerSignIn, PATIENCE);
      await page.locator('input[name="secret"]').fill(SERVER_SECRET);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(/#\/login\//, PATIENCE);
    }
    await page.addLocatorHandler(page.getByTestId('verify-later'), () =>
      page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined)
    );
    await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
    await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    const openRoom = () =>
      page
        .locator(`[data-room-id="${roomId}"]:not([data-testid])`)
        .getByText(title)
        .click(PATIENCE);
    await openRoom();
    const timeline = page.getByTestId('timeline');
    const message = (text) => timeline.getByText(text, { exact: true }).first();
    await message('Note 53').waitFor(PATIENCE);

    // These come while the room is open: a backend that starts now reads the
    // newest messages, so what it counts as its first ones are others.
    for (let n = 54; n <= 59; n += 1) await me.send(roomId, `Note ${n}`);
    await message('Note 59').waitFor(PATIENCE);
    const chip = timeline.locator('[data-reaction-key="🍋"]');
    await chip.waitFor(PATIENCE);

    /** What was done to messages, by this account, as the homeserver has it. */
    const done = async () => {
      const events = await me.latest(roomId, 40);
      const names = Object.fromEntries(Object.entries(sent).map(([name, id]) => [id, name]));
      const of = (id) => names[id] ?? 'ANOTHER MESSAGE';
      return events
        .filter(({ sender }) => sender === me.userId)
        .flatMap(({ type, redacts, content }) => {
          const related = content['m.relates_to'];
          if (type === 'm.room.redaction') return [`deleted: ${of(redacts ?? content.redacts)}`];
          if (type === 'm.reaction' && related) return [`reacted: ${of(related.event_id)}`];
          if (related?.rel_type === 'm.replace') return [`edited: ${of(related.event_id)}`];
          return [];
        })
        .sort();
    };

    // An edit half written, and the question whether to delete another one.
    const windows = page.locator('#portalContainer');
    const menuOf = async (text, action) => {
      await message(text).click({ button: 'right' });
      await windows.getByRole('button', { name: action, exact: true }).click(SOON);
    };
    await menuOf('To edit', 'Edit Message');
    const box = timeline.locator('[data-slate-editor]');
    await box.waitFor(SOON);
    await box.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' and more');
    await menuOf('To delete', 'Delete');
    const question = page.getByText('You can’t undo this.');
    await question.waitFor(SOON);
    const confirm = windows.getByRole('button', { name: 'Delete', exact: true }).last();

    await page.evaluate(() => /** @type {any} */ (window).numbersTest.hold());
    await replaceBy[way](page, server);
    await eventually(
      () => page.evaluate(() => /** @type {any} */ (window).numbersTest.held() > 0),
      PATIENCE
    );
    assert.deepEqual(await done(), [], 'nothing is done yet');

    // All three are asked of the new backend, about what the page still shows.
    /** Whether it is said, without failing yet: what reached the homeserver says more. */
    const said = (text) =>
      text.waitFor({ timeout: 10_000 }).then(
        () => true,
        () => false
      );
    await confirm.click();
    const notDeleted = await said(page.getByText('Couldn’t delete the message. Try again.'));
    if (await question.isVisible()) {
      await windows.getByRole('button', { name: 'Close', exact: true }).click();
    }
    await question.waitFor({ state: 'hidden', ...SOON });
    await timeline.getByText('Save', { exact: true }).click();
    const notSaved = await said(timeline.getByText('Failed to save edit'));
    const wordsKept = (await box.isVisible()) && /To edit and more/.test(await box.innerText());
    await chip.click();
    const notReacted = await said(page.getByText(/^Your reaction was not sent/));
    await page.waitForTimeout(1_000);
    assert.deepEqual(await done(), [], 'what was refused changes no message');
    assert.deepEqual(
      { notDeleted, notSaved, wordsKept, notReacted },
      { notDeleted: true, notSaved: true, wordsKept: true, notReacted: true }
    );

    // The messages are there: the words still are, and all of it works, also
    // in a window that was open all along.
    await menuOf('To delete', 'Delete');
    await question.waitFor(SOON);
    await page.evaluate(() => /** @type {any} */ (window).numbersTest.letGo());
    await page.waitForTimeout(1_000);
    await confirm.click();
    await question.waitFor({ state: 'hidden', ...SOON });
    // The edit waits for its room to be opened again.
    await page.goto(`${base}/#/home/`);
    await openRoom();
    await box.waitFor(SOON);
    assert.match(await box.innerText(), /To edit and more/, 'the words of the edit stay');
    await timeline.getByText('Save', { exact: true }).click();
    await message('To edit and more').waitFor(SOON);
    await chip.click();
    const all = ['deleted: To delete', 'edited: To edit', 'reacted: To react to'];
    await eventually(async () => (await done()).length >= all.length, SOON);
    assert.deepEqual(await done(), all);
    console.log(`passed: ${way}`);
  } catch (error) {
    if (server) console.error(server.tail());
    const shown = context.pages()[0];
    await shown?.screenshot({ path: `tests/message-numbers-${way}.png` }).catch(() => undefined);
    throw error;
  } finally {
    await context.close();
    await server?.remove();
  }
};

const failures = [];
for (const way of WAYS) {
  try {
    await run(way);
  } catch (error) {
    failures.push(way);
    console.error(`FAILED: ${way}`, error);
  }
}
await browser.close();
if (failures.length > 0) process.exit(1);
