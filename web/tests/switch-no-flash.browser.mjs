// Samples each animation frame during room and space navigation against a test homeserver.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && account && peer, 'set a test homeserver and two test accounts');
const legacy = process.argv.includes('--legacy');
const measure = legacy || process.argv.includes('--measure');
const wait = { timeout: 60_000 };
const editorSelector = '[data-editable-name="RoomInput"]';
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');

async function sample(page, label, action, expected = {}) {
  // Start at the click itself, before the app handles it. rAF reads the DOM the
  // browser is about to paint, including layout effects but before the next paint.
  await page.evaluate((legacyBuild) => {
    const capture = new Promise((resolve) => {
      const start = () => {
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('click', start, true);
        const frames = [];
        const began = performance.now();
        const seen = (selector) =>
          [...document.querySelectorAll(selector)].some((el) => {
            if (!el.checkVisibility({ visibilityProperty: true })) return false;
            const rect = el.getBoundingClientRect();
            const viewport = el.closest('[data-testid="timeline"]')?.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              rect.bottom > (viewport?.top ?? 0) &&
              rect.top < (viewport?.bottom ?? innerHeight)
            );
          });
        const roomTitle = () =>
          document.querySelector('[data-testid="room-title"]') ??
          (legacyBuild
            ? [...document.querySelectorAll('header')].find((header) =>
                /^Switch (Alpha|Bravo|Cold|Encrypted)/.test(header.innerText)
              )
            : undefined);
        const oldComposer = document.querySelector('[data-testid="room-composer"]');
        const oldMembers = document.querySelector('[data-testid="members-drawer"]');
        const oldHeader = roomTitle()?.closest('header');
        const oldRoomList = document.querySelector('[data-testid="space-room-list"]');
        const take = () => {
          const t = Math.round(performance.now() - began);
          const memberTitle = [...document.querySelectorAll('header')]
            .flatMap((header) => header.innerText.split('\n'))
            .find((line) => /^(?:[\d.,]+[kKmM]? )?Members$/.test(line));
          const title =
            roomTitle()?.textContent?.trim() ||
            document.querySelector('[data-testid="space-lobby"] h2')?.textContent?.trim();
          const held = seen('[data-testid="timeline-handoff"]:not(:empty)');
          const placeholder = seen('[data-timeline-loading]') && !held;
          frames.push({
            t,
            title,
            titled: !!title,
            timeline:
              held || placeholder || seen('[data-message-id], [data-item-id], [data-room-intro]'),
            held,
            placeholder,
            composer: seen('[data-editable-name="RoomInput"], [data-testid="room-composer"]'),
            members: legacyBuild ? !!memberTitle : seen('[data-testid="members-drawer"]'),
            memberTitle,
            noMembers: memberTitle === '0 Members',
            roomList: seen('[data-room-id], [data-testid="space-room-list"]'),
            call: seen('[aria-label="Join Call"]'),
            settings: document.body.innerText.includes(legacyBuild ? 'Permissions' : 'Room Access'),
            sameComposer: oldComposer?.isConnected,
            sameMembers: oldMembers?.isConnected,
            sameHeader: oldHeader?.isConnected,
            sameRoomList: oldRoomList?.isConnected,
          });
          if (t < 420) requestAnimationFrame(take);
          else resolve(frames);
        };
        requestAnimationFrame(take);
      };
      const onKey = (event) => {
        if (event.key === 'Escape') start();
      };
      window.addEventListener('click', start, { capture: true });
      window.addEventListener('keydown', onKey, { capture: true });
    });
    Reflect.set(window, 'switchFrames', capture);
  }, legacy);
  await action();
  const frames = await page.evaluate(() => Reflect.get(window, 'switchFrames'));
  assert.ok(frames.length > 1, `${label} must sample several frames`);
  const problems = Object.fromEntries(
    Object.entries(expected).map(([field, value]) => [
      field,
      frames.filter((frame) => frame[field] !== value).length,
    ])
  );
  // Compress unchanged samples into runs, retaining the first frame's timestamp.
  const changes = frames.filter(({ t, ...frame }, i) => {
    if (!i) return true;
    const { t: preceding, ...previous } = frames[i - 1];
    return JSON.stringify(frame) !== JSON.stringify(previous);
  });
  console.log(
    `${label}: ${frames.length} frames; ${JSON.stringify(problems)}; ${JSON.stringify(changes)}`
  );
  if (!measure) {
    Object.entries(problems).forEach(([field, count]) => {
      assert.equal(count, 0, `${label} changed ${field} in ${count} frames`);
    });
  }
  return frames;
}

try {
  const me = await device(homeserver, account);
  const friend = await device(homeserver, peer);
  const makeRoom = (name, options = {}) =>
    me.createRoom({ name, preset: 'public_chat', ...options });
  const [a, b, cold, encrypted, s1, s2] = await Promise.all([
    makeRoom('Switch Alpha'),
    makeRoom('Switch Bravo'),
    makeRoom('Switch Cold'),
    makeRoom('Switch Encrypted', {
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ],
    }),
    makeRoom('Switch Space One', { creation_content: { type: 'm.space' } }),
    makeRoom('Switch Space Two', { creation_content: { type: 'm.space' } }),
  ]);
  const [s1Room, s2Room] = await Promise.all([
    makeRoom('First Space Room'),
    makeRoom('Second Space Room'),
  ]);
  await Promise.all([
    friend.join(a),
    friend.join(s1),
    me.setState(s1, 'm.space.child', s1Room, { via: [me.server] }),
    me.setState(s2, 'm.space.child', s2Room, { via: [me.server] }),
  ]);
  if (!legacy) {
    await me.setState(b, 'org.matrix.msc3401.call.member', `_${me.userId}_METRICS_m.call`, {
      application: 'm.call',
      scope: 'm.room',
      call_id: '',
      device_id: 'METRICS',
      expires: 3600000,
      focus_active: { type: 'livekit', focus_selection: 'oldest_membership' },
      foci_preferred: [],
    });
  }
  const root = await friend.send(a, 'Alpha marker');
  await friend.sendEvent(a, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Thread marker',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
  });
  await Promise.all([me.send(b, 'Bravo marker'), me.send(cold, 'Cold marker')]);

  const open = async (viewport) => {
    const context = await browser.newContext({ viewport });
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
    if (!legacy) {
      await context.addInitScript(() => {
        const queued = new Map();
        const holds = new Set();
        Reflect.set(window, 'switchHold', (key) => holds.add(key));
        Reflect.set(window, 'switchPending', (key) => queued.has(key));
        Reflect.set(window, 'switchRelease', (key) => {
          holds.delete(key);
          queued.get(key)?.forEach((send) => send());
          queued.delete(key);
        });
        for (const transport of [Worker, MessagePort]) {
          const send = transport.prototype.postMessage;
          transport.prototype.postMessage = function postMessage(message, ...rest) {
            const key =
              message?.t === 'sub' && message.stream === 'timeline'
                ? message.params.roomId
                : message?.method;
            if (holds.has(key)) {
              if (!queued.has(key)) queued.set(key, []);
              queued.get(key).push(() => send.call(this, message, ...rest));
              return;
            }
            send.call(this, message, ...rest);
          };
        }
      });
    }
    const page = await context.newPage();
    await keepLinkPreviewsOff(page);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    const username = page.locator('input[name="usernameInput"]');
    await username.waitFor(wait).catch(async (error) => {
      console.error('Login form unavailable', await page.locator('body').innerText(), pageErrors);
      throw error;
    });
    await username.fill(account.user);
    await page.locator('input[name="passwordInput"]').fill(account.password);
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    return page;
  };
  const page = await open({ width: 1440, height: 900 });
  const row = (p, id, name) =>
    p
      .locator(`a[href*="${encodeURIComponent(id)}"], [data-room-id="${id}"]`)
      .getByText(name, { exact: true })
      .first();
  const aRow = row(page, a, 'Switch Alpha');
  const bRow = row(page, b, 'Switch Bravo');
  const composer = page.locator(editorSelector);
  const message = (p, text) =>
    p.locator('[data-message-id], [data-item-id]').filter({ hasText: text }).first();
  const openRoom = async (target, text, p = page) => {
    await target.click(wait);
    await message(p, text).waitFor(wait);
  };
  const legacyRoomHeader = (p) =>
    p
      .locator('header')
      .filter({
        has: p.getByText(/^Switch (Alpha|Bravo|Cold|Encrypted)$/),
      })
      .last();
  const memberButton = legacy
    ? legacyRoomHeader(page).getByRole('button').nth(-2)
    : page.getByRole('button', { name: 'Members', exact: true });
  const toggleMembers = async (open) => {
    const shown = legacy
      ? (await page.getByText(/^\d+ Members$/).count()) > 0
      : (await memberButton.getAttribute('aria-pressed')) === 'true';
    if (open !== shown) await memberButton.click();
  };
  const members = page.getByTestId('members-drawer');
  const expectRoom = {
    timeline: true,
    composer: true,
    noMembers: false,
    ...(legacy ? {} : { titled: true }),
    ...(measure ? {} : { sameComposer: true, sameHeader: true }),
  };
  await openRoom(bRow, 'Bravo marker');
  await openRoom(aRow, 'Alpha marker');
  await toggleMembers(true);
  if (!legacy) await members.getByText('2 Members', { exact: true }).waitFor(wait);
  await sample(page, 'warm room, members open', () => bRow.click(), {
    ...expectRoom,
    members: true,
    ...(measure ? {} : { sameMembers: true }),
  });
  await message(page, 'Bravo marker').waitFor(wait);
  if (!legacy) await page.getByRole('button', { name: 'Join Call', exact: true }).waitFor(wait);
  if (!measure) await page.evaluate((id) => Reflect.get(window, 'switchHold')(id), cold);
  const coldFrames = await sample(
    page,
    'cold room with call in the previous room, members open',
    () => row(page, cold, 'Switch Cold').click(),
    { ...expectRoom, members: true }
  );
  if (!measure) {
    assert.ok(
      coldFrames.some((frame) => frame.held),
      'the outgoing timeline is held'
    );
    assert.ok(
      coldFrames.some((frame) => frame.placeholder),
      'the held frame expires into a placeholder'
    );
    assert.ok(
      !coldFrames.at(-1).held,
      'the placeholder replaces the frame before the backend responds'
    );
    await page.evaluate((id) => Reflect.get(window, 'switchRelease')(id), cold);
  }
  await message(page, 'Cold marker').waitFor(wait);
  await toggleMembers(false);
  await sample(
    page,
    'encrypted room, members closed',
    () => row(page, encrypted, 'Switch Encrypted').click(),
    expectRoom
  );
  await composer.waitFor(wait);
  await sample(page, 'warm room, members closed', () => aRow.click(), expectRoom);
  await message(page, 'Alpha marker').waitFor(wait);

  const thread = page
    .locator(`[data-thread-root="${root}"]`)
    .or(page.getByText(/1 repl(?:y|ies)/i))
    .first();
  if (!legacy || (await thread.count())) {
    await thread.waitFor(wait);
    await thread.click();
    await message(page, 'Thread marker').waitFor(wait);
    await sample(page, 'thread to room', () => bRow.click(), expectRoom);
    await message(page, 'Bravo marker').waitFor(wait);
  } else console.log('thread: no thread entry found');

  const more = legacy
    ? legacyRoomHeader(page).getByRole('button').last()
    : page.getByRole('button', { name: 'More options', exact: true }).first();
  await more.click();
  const settings = page.getByRole('button', { name: 'Room Settings', exact: true });
  await sample(page, 'room to settings', () => settings.click(), { noMembers: false });
  await page.getByText(legacy ? 'Permissions' : 'Room Access', { exact: true }).waitFor(wait);
  await sample(page, 'settings to room', () => page.keyboard.press('Escape'), { noMembers: false });
  await composer.waitFor(wait);

  const s1Tab = page.locator(`[data-id="${s1}"]`).first();
  const s2Tab = page.locator(`[data-id="${s2}"]`).first();
  const homeTab = legacy ? page.getByRole('button').first() : page.getByTestId('home-tab');
  await s1Tab.waitFor(wait);
  // The preference also controls the member list on a space's lobby.
  await toggleMembers(true);
  await sample(page, 'Home to space', () => s1Tab.click(), { noMembers: false });
  if (!legacy) await members.getByText('2 Members', { exact: true }).waitFor(wait);
  await row(page, s1Room, 'First Space Room').waitFor(wait);
  await sample(page, 'space to space', () => s2Tab.click(), {
    noMembers: false,
    ...(legacy ? {} : { members: true, titled: true, roomList: true }),
    ...(measure ? {} : { sameMembers: true, sameRoomList: true }),
  });
  await row(page, s2Room, 'Second Space Room').waitFor(wait);
  await sample(page, 'space to Home', () => homeTab.click(), { noMembers: false });

  {
    const phone = await open({ width: 390, height: 844 });
    await openRoom(row(phone, a, 'Switch Alpha'), 'Alpha marker', phone);
    const back = legacy
      ? legacyRoomHeader(phone).getByRole('button').first()
      : phone.getByRole('button', { name: 'Back', exact: true });
    await back.click();
    await sample(phone, 'phone width', () => row(phone, cold, 'Switch Cold').click(), {
      timeline: true,
      composer: true,
      noMembers: false,
    });
    await message(phone, 'Cold marker').waitFor(wait);
    await phone.context().close();
  }

  if (!measure) {
    await openRoom(bRow, 'Bravo marker');
    await composer.fill('Draft Bravo');
    await openRoom(aRow, 'Alpha marker');
    const alpha = message(page, 'Alpha marker');
    await alpha.hover();
    await alpha.getByRole('button', { name: 'Reply', exact: true }).click();
    await composer.fill('Draft Alpha');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach', exact: true }).click();
    await (
      await chooser
    ).setFiles({
      name: 'alpha-only.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Alpha attachment'),
    });
    await page.getByText('alpha-only.txt', { exact: true }).waitFor(wait);
    await openRoom(bRow, 'Bravo marker');
    assert.equal(await composer.innerText(), 'Draft Bravo');
    assert.equal(await page.getByRole('button', { name: 'Cancel reply' }).count(), 0);
    assert.equal(await page.getByText('alpha-only.txt', { exact: true }).count(), 0);
    await openRoom(aRow, 'Alpha marker');
    assert.equal(await composer.innerText(), 'Draft Alpha');
    await page.getByRole('button', { name: 'Cancel reply' }).waitFor(wait);
    await page.getByText('alpha-only.txt', { exact: true }).waitFor(wait);
    await page.getByRole('button', { name: 'Cancel Upload', exact: true }).click();
    // Complete a queued send after its composer has been replaced.
    await page.evaluate(() => Reflect.get(window, 'switchHold')('timeline.send'));
    await composer.press('Enter');
    await page.waitForFunction(() => Reflect.get(window, 'switchPending')('timeline.send'));
    await openRoom(bRow, 'Bravo marker');
    await page.evaluate(() => Reflect.get(window, 'switchRelease')('timeline.send'));
    await eventually(
      async () =>
        (await friend.latest(a)).some((event) => event.content?.body?.includes('Draft Alpha')),
      wait
    );
    assert.equal(await composer.innerText(), 'Draft Bravo');
    assert.ok(!(await me.latest(b)).some((event) => event.content?.body?.includes('Draft Alpha')));
  }
  await page.context().close();
  console.log('Room and space frame sampling and room-scoped composer checks complete.');
} finally {
  await browser.close();
}
