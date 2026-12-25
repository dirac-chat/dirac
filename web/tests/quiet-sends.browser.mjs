// What a message shows while its homeserver refuses it, takes long over it,
// or refuses it for good, in the real app against a real homeserver, behind a
// proxy that misbehaves on demand (`support/faultProxy.mjs`). Everything the
// row showed is recorded from the moment the message is in the timeline: its
// text, its colors and its buttons.
//
// - refused in a burst, then answered slowly: for its first 45 seconds the
//   row says nothing but "Sending…", in a neutral color, with no button, and
//   the message goes out by itself in the same row;
// - still refused 45 seconds after it was sent (by the page's clock, moved on
//   by the suite): that it is not sent yet and why, and a way to cancel, never
//   a failure;
// - refused for good: "Failed to send" at once, with why, Retry and Delete; the
//   message after it is not called failed and says at once what it waits for; one
//   press of Retry sends both;
// - one still being tried again is canceled from its menu;
// - one canceled after its answer was lost, which the homeserver has all the
//   same, is deleted there, once, and stays away, and nothing is said of it;
// - a reaction the homeserver keeps failing at holds no message back, and goes
//   out once it can; one refused for good is gone, and the message says so
//   until that is dismissed, once also for the first picture of a group;
// - a refused deletion of a call, which has no place for that (with hidden
//   events shown), is told in a notice.
//
// The same in every view of the client (`DIRAC_VIEW`, support/views.mjs). It
// needs one account, and a build that takes any homeserver (`config.json`,
// `allowCustomHomeservers`): the proxy has an address of its own. With
// BACKEND_TEST_URL, the web view is what is served there.

import assert from 'node:assert/strict';
import { faultProxy } from './support/faultProxy.mjs';
import { device, eventually, goOnUnverified, png, say } from './support/homeserver.mjs';
import { missingFor, openView, viewOfRun } from './support/views.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const view = process.env.BACKEND_TEST_URL && !process.env.DIRAC_VIEW ? 'web' : viewOfRun();
const missing = missingFor(view);
if (!homeserver || accounts.length < 1 || missing.length > 0) {
  console.log(
    `skipped: DIRAC_TEST_HOMESERVER, a DIRAC_TEST_ACCOUNTS entry and ${
      missing.join(', ') || 'nothing else'
    } are not all set`
  );
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const QUIET_MS = 45_000;
const SEND = '/send/';
const ROOM = 'Slipway';

const proxy = await faultProxy(homeserver);
const me = await device(homeserver, accounts[0]);
const room = await me.createRoom({ name: ROOM, preset: 'private_chat' });
await me.send(room, 'before the burst');

const { page, close, tail } = await openView(view, { homeserver: proxy.url, account: accounts[0] });

/** Records, from now on, everything the row of `body` shows, once per change. */
const record = (body) =>
  page.evaluate((text) => {
    const log = { states: [], row: undefined };
    Reflect.set(window, 'sendLog', log);
    const look = () => {
      if (Reflect.get(window, 'sendLog') !== log) return;
      requestAnimationFrame(look);
      const row = Array.from(
        document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
      ).find((item) => item instanceof HTMLElement && item.innerText.includes(text));
      if (!row) return;
      const words = Array.from(row.querySelectorAll('*')).findLast(
        (part) => part.textContent.trim() === text
      );
      const status = row.querySelector('[data-send-state]');
      const line = status?.querySelector('span');
      const state = {
        said: line?.textContent ?? '',
        sending: status?.getAttribute('data-send-state') ?? '',
        color: words ? getComputedStyle(words).color : '',
        lineColor: line ? getComputedStyle(line).color : '',
        buttons: Array.from(status?.querySelectorAll('button') ?? []).map((b) =>
          b.textContent.trim()
        ),
        remounted: !!log.row && log.row !== row,
      };
      log.row = row;
      const key = JSON.stringify(state);
      if (log.last === key) return;
      log.last = key;
      log.states.push({ ...state, at: Date.now() });
    };
    look();
  }, body);
/** @returns {Promise<any[]>} */
const recorded = () => page.evaluate(() => Reflect.get(window, 'sendLog').states);

const row = (text) =>
  page.locator('[data-testid="timeline"] [data-item-id]').filter({ hasText: text }).last();
const status = (text) => row(text).locator('[data-send-state]');
/** What the rows say that stand between the last ones with these texts. */
const rowsBetween = (before, after) =>
  page.locator('[data-testid="timeline"] [data-item-id]').evaluateAll(
    (items, texts) => {
      const said = items.map((item) => item.innerText.trim());
      const [first, last] = texts.map((text) => said.findLastIndex((one) => one.includes(text)));
      return said.slice(first + 1, last);
    },
    [before, after]
  );
/** The events the homeserver has with this text. */
const sentAs = async (body) => {
  const { chunk } = await me.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=30`);
  return chunk.filter((event) => event.content?.body === body);
};
const reached = async (body) => (await sentAs(body)).length;
const refusedSends = (from, fault) =>
  proxy.log.slice(from).filter((entry) => entry.path.includes(SEND) && entry.fault === fault)
    .length;

/** Nothing recorded is a failure, is red, offers Retry or is another row. */
const neverFailed = (states, neutral) => {
  assert.ok(states.length > 0, 'nothing was recorded');
  states.forEach((state) => {
    const what = JSON.stringify(states, null, 1);
    assert.doesNotMatch(state.said, /fail/i, what);
    assert.notEqual(state.sending, 'failed', what);
    assert.equal(state.color, neutral, what);
    assert.ok(!state.buttons.includes('Retry') && !state.buttons.includes('Delete'), what);
    assert.equal(state.remounted, false, what);
  });
};

try {
  await goOnUnverified(page);
  // The page's clock runs, and the suite can move it on.
  await page.clock.install();
  await page.reload();
  await page.getByText(ROOM, { exact: true }).first().click(PATIENCE);
  await row('before the burst').waitFor(PATIENCE);
  const neutral = await row('before the burst').evaluate((item) => {
    const words = Array.from(item.querySelectorAll('*')).findLast(
      (part) => part.textContent.trim() === 'before the burst'
    );
    return getComputedStyle(words).color;
  });

  {
    const text = 'sent in a burst';
    const from = proxy.log.length;
    proxy.faults = { tooManyShare: 1, paths: SEND };
    await record(text);
    const sentAt = await page.evaluate(() => Date.now());
    await say(page, text);
    await status(text).getByText('Sending…', { exact: true }).waitFor(PATIENCE);
    // Refused twice, then answered slowly.
    await eventually(() => refusedSends(from, 'limit') >= 2, PATIENCE);
    proxy.faults = { delayMs: [12_000, 12_000], paths: SEND };
    await eventually(async () => (await reached(text)) === 1, PATIENCE);
    await status(text).waitFor({ state: 'detached', ...PATIENCE });
    proxy.faults = {};
    const states = await recorded();
    neverFailed(states, neutral);
    assert.ok(states.some((state) => state.said === 'Sending…'));
    states
      .filter((state) => state.at - sentAt < QUIET_MS)
      .forEach((state) => {
        assert.ok(['', 'Sending…'].includes(state.said), JSON.stringify(states, null, 1));
        assert.deepEqual(state.buttons, []);
      });
    // Once said, "Sending…" stays until the message is sent.
    const lines = states.map((state) => state.said !== '');
    assert.equal(
      lines.filter((said, index) => said && !lines[index - 1]).length,
      1,
      JSON.stringify(states, null, 1)
    );
    console.log(`${view}: refused, then slow: ${states.map((state) => state.said).join(' | ')}`);
  }

  {
    const text = 'sent into a long burst';
    proxy.faults = { tooManyShare: 1, paths: SEND };
    await record(text);
    await say(page, text);
    await status(text).getByText('Sending…', { exact: true }).waitFor(PATIENCE);
    await page.clock.fastForward(QUIET_MS + 1_000);
    await status(text)
      .getByText(
        /^(Not sent yet|Waiting for your homeserver)\. Your homeserver is busy or limiting requests\. Retrying (at|by) /
      )
      .waitFor(PATIENCE);
    assert.deepEqual(await status(text).getByRole('button').allInnerTexts(), ['Cancel']);
    proxy.faults = {};
    await eventually(async () => (await reached(text)) === 1, { timeout: 120_000 });
    await status(text).waitFor({ state: 'detached', ...PATIENCE });
    const states = await recorded();
    neverFailed(states, neutral);
    states
      .filter((state) => state.said)
      .forEach((state) => {
        assert.match(
          state.said,
          /^(Sending…$|Waiting for your homeserver|Not sent yet\.|Retrying now\.)/
        );
        // The line is in the words' own color, not a warning's.
        assert.equal(state.lineColor, neutral, JSON.stringify(states, null, 1));
      });
    console.log(`${view}: long burst: ${states.map((state) => state.said).join(' | ')}`);
  }

  {
    const text = 'sent where it may not go';
    const behind = 'sent behind it';
    proxy.faults = { forbiddenShare: 1, paths: SEND };
    await record(text);
    await say(page, text);
    await status(text)
      .getByText(/^Failed to send: your homeserver does not let you send this here\./)
      .waitFor(PATIENCE);
    assert.deepEqual(await status(text).getByRole('button').allInnerTexts(), ['Retry', 'Delete']);
    // The words can be there a moment before they are recorded.
    await eventually(async () => (await recorded()).at(-1)?.sending === 'failed');
    const failed = (await recorded()).at(-1);
    assert.notEqual(failed.color, neutral, 'a message given up on is not in the error tone');
    await record(behind);
    await say(page, behind);
    await status(behind)
      .getByText(
        /^(Not sent yet|Waiting for your homeserver|Retrying now)\. An earlier message in this room was not sent/
      )
      .waitFor({ timeout: 10_000 });
    proxy.faults = {};
    await status(text).getByRole('button', { name: 'Retry' }).click();
    await eventually(async () => (await reached(text)) === 1 && (await reached(behind)) === 1, {
      timeout: 120_000,
    });
    await status(behind).waitFor({ state: 'detached', ...PATIENCE });
    neverFailed(await recorded(), neutral);
    console.log(`${view}: given up on, then both sent`);
  }

  {
    const text = 'sent and taken back';
    const from = proxy.log.length;
    proxy.faults = { tooManyShare: 1, paths: SEND };
    await record(text);
    await say(page, text);
    await eventually(() => refusedSends(from, 'limit') >= 1, PATIENCE);
    await status(text).waitFor(PATIENCE);
    await row(text).getByText(text, { exact: true }).click({ button: 'right' });
    await page.getByRole('button', { name: 'Cancel Sending', exact: true }).click(PATIENCE);
    await row(text).waitFor({ state: 'detached', ...PATIENCE });
    proxy.faults = {};
    neverFailed(await recorded(), neutral);
    assert.equal(await reached(text), 0);
    console.log(`${view}: canceled from its menu`);
  }

  {
    const text = 'taken back too late';
    const from = proxy.log.length;
    proxy.faults = { lostAnswerShare: 1, paths: '/send/|/sync' };
    // The sync that waits since before would still bring the message.
    proxy.drop();
    await say(page, text);
    let arrived;
    await eventually(async () => {
      const there = await sentAs(text);
      [arrived] = there;
      return there.length === 1;
    }, PATIENCE);
    await status(text).waitFor(PATIENCE);
    await row(text).getByText(text, { exact: true }).click({ button: 'right' });
    await page.getByRole('button', { name: 'Cancel Sending', exact: true }).click(PATIENCE);
    await row(text).waitFor({ state: 'detached', ...PATIENCE });
    await record(text);
    proxy.faults = {};
    // It had arrived, so it is deleted there, once, for everybody.
    const deletions = () =>
      proxy.log
        .slice(from)
        .filter(({ method, path }) => method === 'PUT' && path.includes('/redact/'));
    const isDeleted = async () => {
      const event = await me.get(`/rooms/${encodeURIComponent(room)}/event/${arrived.event_id}`);
      return event.unsigned?.redacted_because !== undefined;
    };
    await eventually(isDeleted, { timeout: 120_000 });
    // What comes after it shows, so sync has brought the message and its
    // deletion, too: no row comes of them, and nothing is said of the cancel.
    const after = 'after what was taken back';
    await me.send(room, after);
    await row(after).waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_000);
    assert.deepEqual(await recorded(), [], 'it came back, if only for a moment');
    assert.deepEqual(await rowsBetween('sent behind it', after), [], 'a row stands for it');
    assert.equal(await page.getByText(/cancel/i).count(), 0, 'something is said of the cancel');
    assert.deepEqual(
      deletions().map(({ path, status: answer }) => [path.includes(arrived.event_id), answer]),
      [[true, 200]]
    );
    console.log(`${view}: canceled, though it had arrived: deleted, and it stays away`);
  }

  {
    const text = 'before the burst';
    const chip = row(text).locator('[data-reaction-key]');
    const react = async () => {
      await row(text).getByText(text, { exact: true }).hover();
      await row(text).getByRole('button', { name: 'Add reaction' }).click(PATIENCE);
      await page.locator('[data-group-id] [data-emoji-data]').first().click(PATIENCE);
    };
    const from = proxy.log.length;
    proxy.faults = { brokenShare: 1, paths: '/send/m.reaction/' };
    await react();
    await chip.waitFor(PATIENCE);
    await eventually(() => refusedSends(from, 'broken') >= 1, PATIENCE);
    for (const message of ['past the reaction', 'past it again']) {
      await say(page, message);
      await eventually(async () => (await reached(message)) === 1, { timeout: 5_000 });
    }
    proxy.faults = {};
    const reactions = () =>
      proxy.log
        .slice(from)
        .filter((entry) => entry.path.includes('/send/m.reaction/') && entry.status === 200).length;
    await eventually(() => reactions() === 1, { timeout: 90_000 });
    console.log(`${view}: messages pass a reaction the homeserver fails at`);

    await chip.click();
    await chip.waitFor({ state: 'detached', ...PATIENCE });
    proxy.faults = { forbiddenShare: 1, paths: '/send/m.reaction/' };
    await react();
    const note = row(text).locator('[data-dropped-sends]');
    await note
      .getByText('Your reaction was not sent: your homeserver refused it.', { exact: true })
      .waitFor(PATIENCE);
    await chip.waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await page.getByText(/reaction was not sent/).count(), 1, 'told twice');
    await note.getByRole('button', { name: 'Dismiss' }).click();
    await note.waitFor({ state: 'detached', ...PATIENCE });
    proxy.faults = {};
    console.log(`${view}: a refused reaction is told where it was made`);
  }

  {
    // Two pictures in one message: the first has the message's own row.
    for (const [name, color] of [
      ['dock.png', [40, 40, 200]],
      ['pier.png', [200, 200, 40]],
    ]) {
      await me.sendEvent(room, 'm.room.message', {
        msgtype: 'm.image',
        body: name,
        url: await me.upload(png(64, color)),
        info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
      });
    }
    const tiles = page.locator('[data-testid="timeline"] [data-image-tile]');
    await tiles.nth(1).waitFor(PATIENCE);
    proxy.faults = { forbiddenShare: 1, paths: '/send/m.reaction/' };
    await tiles.first().getByRole('button', { name: 'Image options' }).click(PATIENCE);
    await page.getByText('Add Reaction', { exact: true }).click(PATIENCE);
    await page.locator('[data-group-id] [data-emoji-data]').first().click(PATIENCE);
    const note = page.locator('[data-dropped-sends]');
    await note.first().waitFor(PATIENCE);
    assert.equal(await note.count(), 1, 'told twice');
    assert.equal(await tiles.first().locator('[data-dropped-sends]').count(), 1);
    await note.getByRole('button', { name: 'Dismiss' }).click();
    console.log(`${view}: a refused reaction to the first picture of a group is told once`);
  }

  {
    // An event with no place for a line under it, among the hidden ones.
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      localStorage.setItem('settings', JSON.stringify({ ...settings, showHiddenEvents: true }));
    });
    await page.reload();
    await row('past it again').waitFor(PATIENCE);
    await me.sendEvent(room, 'm.call.invite', {
      call_id: 'call',
      party_id: 'party',
      version: '1',
      lifetime: 60_000,
      offer: { type: 'offer', sdp: '' },
    });
    const invite = page.locator('[data-testid="timeline"] [data-item-id]').last();
    await invite.getByText('started a call').first().waitFor(PATIENCE);
    proxy.faults = { forbiddenShare: 1, paths: '/redact/' };
    await invite.click({ button: 'right' });
    await page.getByRole('button', { name: 'Delete', exact: true }).click(PATIENCE);
    await page.locator('form').getByRole('button', { name: 'Delete', exact: true }).click(PATIENCE);
    await page
      .getByText('Something you deleted is still there: your homeserver refused it.')
      .last()
      .waitFor(PATIENCE);
    proxy.faults = {};
    console.log(`${view}: a refused deletion of a call is told in a notice`);
  }
  console.log(`quiet-sends: passed in ${view}`);
} catch (error) {
  const states = await recorded().catch(() => []);
  console.error(`RECORDED ${JSON.stringify(states, null, 1)}`);
  console.error(`PAGE ${(await page.innerText('body').catch(() => '')).slice(-1500)}`);
  console.error(
    `SENDS ${JSON.stringify(proxy.log.filter((e) => /send|redact/.test(e.path)).slice(-10))}`
  );
  console.error(tail().slice(-1500));
  throw error;
} finally {
  await close();
  await proxy.close();
}
