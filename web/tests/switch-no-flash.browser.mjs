// Samples each animation frame during room and space navigation against a test homeserver.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { installSwitchControls } from './support/switchControls.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && account && peer, 'set a test homeserver and two test accounts');
const legacy = process.argv.includes('--legacy');
const measure = legacy || process.argv.includes('--measure');
const wait = { timeout: 60_000 };
const editorSelector = '[data-editable-name="RoomInput"]';
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium', {
  everyFrame: true,
});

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
        const oldRoomList = document.querySelector(
          '[data-testid="space-room-list"], [data-testid="home-room-list"]'
        );
        const take = () => {
          const t = Math.round(performance.now() - began);
          const memberTitle = [...document.querySelectorAll('header')]
            .flatMap((header) => header.innerText.split('\n'))
            .find((line) => /^(?:[\d.,]+[kKmM]? )?Members$/.test(line));
          const title =
            roomTitle()?.textContent?.trim() ||
            document.querySelector('[data-testid="browse-rooms"] h2')?.textContent?.trim();
          const held = seen('[data-testid="timeline-handoff"]:not(:empty)');
          const placeholder = seen('[data-timeline-loading]') && !held;
          const timelineText =
            document.querySelector('[data-testid="timeline"]')?.textContent ?? '';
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
            jumpToUnread: [...document.querySelectorAll('button')].some(
              (button) => button.textContent === 'Jump to Unread'
            ),
            limitedHistory:
              !held &&
              !placeholder &&
              timelineText.includes('History after the marker') &&
              !timelineText.includes('History marker'),
            roomList: seen('[data-room-id], [data-testid="space-room-list"]'),
            call: seen('[aria-label="Join Call"]'),
            notificationsLoading: seen('[data-testid="notifications-loading"]'),
            invitesWaiting: seen('[data-testid="inbox-invites"] [data-waiting]'),
            newChatForm: seen('[data-testid="new-chat"]'),
            settings: legacyBuild
              ? document.body.innerText.includes('Permissions')
              : !!document.querySelector('[data-testid="settings"]'),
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

async function interactDuringHold(target) {
  const outcome = await target.evaluate(
    (rowElement) =>
      new Promise((resolve) => {
        const began = performance.now();
        const link = rowElement.closest('a');
        link?.focus();
        rowElement.click();
        const keyDown = (element, key, code, modifiers = {}) =>
          element.dispatchEvent(
            new KeyboardEvent('keydown', {
              key,
              code,
              bubbles: true,
              cancelable: true,
              ...modifiers,
            })
          );
        const inspect = () => {
          const overlay = document.querySelector('[data-testid="timeline-handoff"]:not(:empty)');
          const editor = document.querySelector('[data-editable-name="RoomInput"]');
          const send = document.querySelector('button[aria-label="Send"][aria-disabled="false"]');
          const title = document.querySelector('[data-testid="room-title"]')?.textContent;
          if (!overlay || !editor || !send || title !== 'Switch Cold') {
            if (performance.now() - began < 1500) requestAnimationFrame(inspect);
            else resolve(undefined);
            return;
          }
          const bounds = overlay.getBoundingClientRect();
          const hit = document.elementFromPoint(
            bounds.left + bounds.width / 2,
            bounds.top + bounds.height / 2
          );
          const files = new DataTransfer();
          files.items.add(new File(['test content'], 'held-timeline.txt', { type: 'text/plain' }));
          const paste = new ClipboardEvent('paste', {
            clipboardData: files,
            bubbles: true,
            cancelable: true,
          });
          hit.dispatchEvent(paste);
          keyDown(document.activeElement, 'v', 'KeyV', { ctrlKey: true });
          const pasteLeftFocus = document.activeElement !== editor;
          const drag = (type) =>
            !hit.dispatchEvent(
              new DragEvent(type, {
                dataTransfer: files,
                bubbles: true,
                cancelable: true,
              })
            );
          const dragStartBlocked = drag('dragstart');
          const dropBlocked = drag('dragenter') && drag('dragover') && drag('drop');
          keyDown(document.activeElement, 'T', 'KeyT');
          const typeAnywhereFocused = document.activeElement === editor;
          keyDown(document.activeElement, 'Escape', 'Escape');
          const escapeFocused = document.activeElement === editor;
          document.addEventListener(
            'keydown',
            (event) => {
              if (event.key === 'Enter') {
                Reflect.set(window, 'switchSubmitWhileHeld', {
                  held: overlay.childElementCount > 0,
                  text: editor.textContent,
                  fileStaged: !!document.querySelector('[data-testid="upload-board"]'),
                });
              }
            },
            { once: true, capture: true }
          );
          resolve({
            hitOverlay: hit === overlay,
            pasteBlocked: paste.defaultPrevented,
            pasteLeftFocus,
            dragStartBlocked,
            dropBlocked,
            escapeFocused,
            typeAnywhereFocused,
            outgoingTimeline: overlay.textContent.includes('Bravo marker'),
          });
        };
        requestAnimationFrame(inspect);
      })
  );
  assert.deepEqual(outcome, {
    hitOverlay: true,
    pasteBlocked: true,
    pasteLeftFocus: true,
    dragStartBlocked: true,
    dropBlocked: true,
    escapeFocused: true,
    typeAnywhereFocused: true,
    outgoingTimeline: true,
  });
  const page = target.page();
  await page.keyboard.insertText('Typed after the switch');
  await page.keyboard.press('Enter');
  const submission = await page.evaluate(() => Reflect.get(window, 'switchSubmitWhileHeld'));
  assert.ok(submission?.held, 'Enter was pressed before the held timeline expired');
  assert.match(submission.text, /Typed after the switch/);
  assert.equal(submission.fileStaged, false, 'paste and drag staged no file before Enter');
}

try {
  const me = await device(homeserver, account);
  const friend = await device(homeserver, peer);
  const makeRoom = (name, options = {}) =>
    me.createRoom({ name, preset: 'public_chat', ...options });
  const a = await makeRoom('Switch Alpha');
  const b = await makeRoom('Switch Bravo');
  const cold = await makeRoom('Switch Cold');
  const encrypted = await makeRoom('Switch Encrypted', {
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  const s1 = await makeRoom('Switch Space One', { creation_content: { type: 'm.space' } });
  const s2 = await makeRoom('Switch Space Two', { creation_content: { type: 'm.space' } });
  const s1Room = await makeRoom('First Space Room');
  const s2Room = await makeRoom('Second Space Room');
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
  // A direct chat, listed in Home beside its rooms.
  let chat;
  if (!legacy) {
    chat = await me.createRoom({
      name: 'Switch Chat',
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [friend.userId],
    });
    await friend.join(chat);
    const direct = (await me.getAccountData('m.direct').catch(() => null)) ?? {};
    await me.setAccountData('m.direct', {
      ...direct,
      [friend.userId]: [...(direct[friend.userId] ?? []), chat],
    });
    await friend.send(chat, 'Chat marker');
    const invitation = await friend.createRoom({ name: 'Switch Invite', preset: 'private_chat' });
    await friend.invite(invitation, me.userId);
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
  await friend.join(cold);
  const oldCold = await friend.send(cold, 'Cold last read');
  await me.post(`/rooms/${encodeURIComponent(cold)}/read_markers`, {
    'm.fully_read': oldCold,
    'm.read': oldCold,
  });
  await Promise.all([me.send(b, 'Bravo marker'), friend.send(cold, 'Cold marker')]);

  let historyFixture;
  if (!measure) {
    // Set the read position before login so the initial account sync knows
    // both the marker and the unread message that follows it.
    const historyRoom = await makeRoom('Switch History');
    await friend.join(historyRoom);
    const marker = await friend.send(historyRoom, 'History marker');
    await me.post(`/rooms/${encodeURIComponent(historyRoom)}/read_markers`, {
      'm.fully_read': marker,
      'm.read': marker,
    });
    await friend.send(historyRoom, 'History after the marker');
    historyFixture = { historyRoom, marker };
  }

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
    if (!measure) await context.addInitScript(installSwitchControls);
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
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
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
  await composer.click();
  const title = page.getByTestId('room-title');
  if (!measure) {
    await page.evaluate(() => {
      const overlay = document.querySelector('[data-testid="timeline-handoff"]');
      const count = { additions: 0 };
      Reflect.set(window, 'warmHandoff', count);
      const observer = new MutationObserver((records) => {
        count.additions += records.reduce((sum, record) => sum + record.addedNodes.length, 0);
      });
      observer.observe(overlay, { childList: true });
    });
    assert.equal(await title.getAttribute('aria-live'), 'polite');
    assert.equal(await title.getAttribute('aria-atomic'), 'true');
    assert.equal(
      await page.locator('[aria-live="polite"]').filter({ hasText: 'Switch Alpha' }).count(),
      1
    );
  }
  await sample(page, 'warm room, members open', () => bRow.click(), {
    ...expectRoom,
    members: true,
    ...(measure ? {} : { sameMembers: true }),
  });
  await message(page, 'Bravo marker').waitFor(wait);
  const warmFocus = await page.evaluate(() => ({
    composer: document.activeElement?.getAttribute('data-editable-name') === 'RoomInput',
    roomLink: !!document.activeElement?.closest('a')?.textContent?.includes('Switch Bravo'),
  }));
  console.log(`Desktop focus after clicking the warm destination: ${JSON.stringify(warmFocus)}`);
  if (!measure) {
    assert.deepEqual(warmFocus, { composer: false, roomLink: true });
    assert.equal(await page.evaluate(() => Reflect.get(window, 'warmHandoff').additions), 0);
    assert.equal(await title.innerText(), 'Switch Bravo');
  }
  if (!legacy) await page.getByRole('button', { name: 'Join Call', exact: true }).waitFor(wait);
  if (!measure) {
    await composer.fill('Draft before the switch');
    await page.evaluate((id) => {
      Reflect.get(window, 'switchHold')(id);
      Reflect.get(window, 'switchWatchPaint')('Cold marker');
    }, cold);
  }
  const coldTarget = row(page, cold, 'Switch Cold');
  const coldFrames = await sample(
    page,
    'cold room with call in the previous room, members open',
    () => (measure ? coldTarget.click() : interactDuringHold(coldTarget)),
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
    const readsInCold = () =>
      page.evaluate(
        (id) =>
          Reflect.get(window, 'switchReadRequests').filter((request) => request.roomId === id),
        cold
      );
    assert.deepEqual(
      await readsInCold(),
      [],
      'the held timeline and placeholder send no read action'
    );
    assert.equal(
      (
        await me.get(
          `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
            cold
          )}/account_data/m.fully_read`
        )
      ).event_id,
      oldCold
    );
    assert.equal(
      await page.getByTestId('upload-board').count(),
      0,
      'drag and paste over the copy stage no files'
    );
    await eventually(
      async () =>
        (await me.latest(cold)).some((event) => event.content?.body === 'Typed after the switch'),
      wait
    );
    assert.ok(
      !(await me.latest(b)).some((event) => event.content?.body === 'Typed after the switch')
    );
    await page.evaluate((id) => Reflect.get(window, 'switchRelease')(id), cold);
    await eventually(
      async () => (await readsInCold()).some((request) => request.method === 'room.markRead'),
      wait
    );
    assert.ok(
      (await readsInCold()).every((request) => request.seen),
      'read actions follow a frame with the destination visible'
    );
    await openRoom(bRow, 'Bravo marker');
    assert.equal(await composer.innerText(), 'Draft before the switch');
    await openRoom(coldTarget, 'Cold marker');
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
  await sample(page, 'room to room, members closed', () => aRow.click(), expectRoom);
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

  if (!legacy) {
    // Home holds the rooms, the direct chats and the notifications in one
    // list, which stays on screen while its sections change.
    const inHome = { noMembers: false, roomList: true, ...(measure ? {} : { sameRoomList: true }) };
    const chatRow = row(page, chat, 'Switch Chat');
    await sample(page, 'room to direct chat', () => chatRow.click(), { ...expectRoom, ...inHome });
    await message(page, 'Chat marker').waitFor(wait);
    const notifications = page
      .getByTestId('home-room-list')
      .getByRole('link', { name: 'Notifications', exact: true });
    await sample(page, 'direct chat to notifications', () => notifications.click(), inHome);
    await page.getByRole('heading', { name: 'Notifications', exact: true }).waitFor(wait);
    const invites = page.getByTestId('home-room-list').getByRole('link', { name: /^Invites/ });
    await sample(page, 'notifications to invites', () => invites.click(), {
      ...inHome,
      invitesWaiting: false,
    });
    await page.getByText('Switch Invite', { exact: true }).waitFor(wait);
    await sample(page, 'invites to direct chat', () => chatRow.click(), inHome);
    await message(page, 'Chat marker').waitFor(wait);
    // Links followed from a room. Each is clicked, as a link in a message is.
    const follow = (hash) =>
      page.evaluate((target) => {
        const link = document.createElement('a');
        link.href = target;
        document.body.append(link);
        link.click();
        link.remove();
      }, hash);
    // A person's link, with a chat that exists: the chat opens, never the
    // form that starts one.
    await sample(
      page,
      'person link to an existing chat',
      () => follow(`#/home/new-chat/?userId=${encodeURIComponent(friend.userId)}`),
      {
        newChatForm: false,
        noMembers: false,
      }
    );
    await page.getByTestId('timeline').waitFor(wait);
    await openRoom(bRow, 'Bravo marker');
  }

  const more = legacy
    ? legacyRoomHeader(page).getByRole('button').last()
    : page.getByRole('button', { name: 'More options', exact: true }).first();
  await more.click();
  const settings = page.getByRole('button', { name: 'Room Settings', exact: true });
  await sample(page, 'room to settings', () => settings.click(), { noMembers: false });
  await (legacy ? page.getByText('Permissions', { exact: true }) : page.getByTestId('settings'))
    .first()
    .waitFor(wait);
  await sample(page, 'settings to room', () => page.keyboard.press('Escape'), { noMembers: false });
  await composer.waitFor(wait);

  const s1Tab = page.locator(`[data-id="${s1}"]`).first();
  const s2Tab = page.locator(`[data-id="${s2}"]`).first();
  const homeTab = legacy ? page.getByRole('button').first() : page.getByTestId('home-tab');
  await s1Tab.waitFor(wait);
  // The preference also controls the member list on a space's page.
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

  if (!legacy) {
    const follow = (hash) =>
      page.evaluate((target) => {
        const link = document.createElement('a');
        link.href = target;
        document.body.append(link);
        link.click();
        link.remove();
      }, hash);
    await openRoom(bRow, 'Bravo marker');
    // An old link to a room of a space: the room is on screen all along while
    // its address moves into the space.
    await sample(
      page,
      'old link to a room of a space',
      () => follow(`#/direct/${encodeURIComponent(s1Room)}/`),
      {
        timeline: true,
        noMembers: false,
      }
    );
    await page.waitForURL(new RegExp(encodeURIComponent(s1)), wait);
    await follow('#/home/');
    await openRoom(bRow, 'Bravo marker');
  }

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
  if (!measure) {
    const abandoned = await makeRoom('Switch Abandoned');
    await me.send(abandoned, 'Abandoned marker');
    await page.evaluate((id) => Reflect.get(window, 'switchHold')(id), abandoned);
    await row(page, abandoned, 'Switch Abandoned').click(wait);
    await page.waitForFunction((id) => Reflect.get(window, 'switchPending')(id), abandoned);
    await composer.waitFor(wait);
    await page.keyboard.press('Escape');
    assert.ok(
      await composer.evaluate((el) => document.activeElement === el),
      'Escape focuses the destination editor while history is pending'
    );
    await openRoom(aRow, 'Alpha marker');
    await page.evaluate((id) => Reflect.get(window, 'switchRelease')(id), abandoned);
    const readsInAbandoned = () =>
      page.evaluate(
        (id) =>
          Reflect.get(window, 'switchReadRequests').filter((request) => request.roomId === id),
        abandoned
      );
    // Reopening now uses the released snapshot, but Escape from the
    // abandoned visit must not apply to this visit.
    await openRoom(row(page, abandoned, 'Switch Abandoned'), 'Abandoned marker');
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        })
    );
    assert.ok(!(await readsInAbandoned()).some((request) => request.method === 'room.markRead'));
  }
  if (historyFixture) {
    const { historyRoom, marker } = historyFixture;
    await page.evaluate(
      ({ id, markerId }) => Reflect.get(window, 'switchSplitHistory')(id, markerId),
      { id: historyRoom, markerId: marker }
    );
    const historyFrames = await sample(
      page,
      'two snapshots before deciding Jump to Unread',
      () => row(page, historyRoom, 'Switch History').click(wait),
      { jumpToUnread: false }
    );
    assert.ok(
      historyFrames.some((frame) => frame.limitedHistory),
      'the first snapshot was on screen without the marker'
    );
    await message(page, 'History marker').waitFor(wait);
    await page.waitForFunction(() => Reflect.get(window, 'switchHistorySnapshots')() === 2);
    assert.ok(
      await page.evaluate(() => Reflect.get(window, 'switchHistoryHasUnread')()),
      'the marker and definitive unread count were known during the split'
    );
    // A near marker offers no jump even after history has settled.
    await page.waitForFunction(
      (id) =>
        Reflect.get(window, 'switchReadRequests').some(
          (request) => request.method === 'timeline.markRead' && request.roomId === id
        ),
      historyRoom,
      { timeout: 5000 }
    );
    assert.equal(await page.getByText('Jump to Unread', { exact: true }).count(), 0);
  }
  await page.context().close();
  console.log('Room and space frame sampling and room-scoped composer checks complete.');
} finally {
  await browser.close();
}
