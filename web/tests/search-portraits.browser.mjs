// Search draws the pictures of the senders in each account's results, even
// for a room whose timeline was never opened in this browser session.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  png,
  say,
  signInPrompt,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const errors = [];
const checks = [];
let page;

const imageReady = (image) => image.complete && image.naturalWidth > 0;
const accountIsOpen = (account) =>
  page.waitForFunction((id) => document.documentElement.dataset.account === id, account, PATIENCE);

const login = async (form, { user, password }) => {
  await form.locator('input[name="usernameInput"]').fill(user);
  await form.locator('input[name="passwordInput"]').fill(password);
  await form.getByRole('button', { name: 'Login', exact: true }).click();
};

const openRoom = async (room) => {
  await page.locator(`[data-room-id="${room.id}"]:not([data-testid])`).first().click(PATIENCE);
  await page.getByTestId('room-title').getByText(room.name, { exact: true }).waitFor(PATIENCE);
};

const openSearch = async (encrypted) => {
  await page.getByTestId('search-tab').click(PATIENCE);
  await page
    .getByRole('tab', {
      name: encrypted ? 'Encrypted Channels' : 'Unencrypted Channels',
      exact: true,
    })
    .click(PATIENCE);
};

const roomResults = (room) =>
  page
    .locator(`[data-testid="search-result-group"][data-room-id="${room.id}"]`)
    .getByTestId('search-result');

const assertPortraits = async (room, phase, { search = true } = {}) => {
  const rows = roomResults(room);
  if (search) {
    const input = page.locator('input[name="searchInput"]');
    await input.fill(room.term, PATIENCE);
    await eventually(async () => {
      await input.press('Enter');
      try {
        await rows.nth(room.messages.length - 1).waitFor({ timeout: 2_000 });
        return (await rows.count()) === room.messages.length;
      } catch {
        return false;
      }
    }, PATIENCE);
  } else {
    await eventually(async () => (await rows.count()) === room.messages.length, PATIENCE);
  }
  for (const { body, portrait, name } of room.messages) {
    const row = rows.filter({ hasText: body });
    await row.scrollIntoViewIfNeeded(PATIENCE);
    if (name) await row.getByText(name, { exact: true }).waitFor(PATIENCE);
    const avatar = row.locator('img[data-image-loaded]');
    if (portrait) {
      try {
        await avatar.waitFor({ timeout: 3_000 });
        assert.ok(await avatar.evaluate(imageReady));
      } catch {
        checks.push(`${phase} / ${room.name} / ${body}: portrait missing`);
        if (process.env.ROOM_TEST_SCREENSHOT) {
          await page.screenshot({ path: `${process.env.ROOM_TEST_SCREENSHOT}-${room.term}.png` });
        }
        continue;
      }
    } else {
      assert.equal(await avatar.count(), 0, `${phase} / ${body} has no portrait`);
      assert.ok(await row.locator('svg').first().isVisible());
    }
  }
};

try {
  const [first, second, departed, noPortrait] = await Promise.all(
    accounts.slice(0, 4).map((account) => device(homeserver, account))
  );
  await Promise.all(
    [first, second, departed].map(async (sender, i) => {
      await sender.setAvatar(await sender.upload(png(96, [55 + i * 75, 120, 185 - i * 75])));
    })
  );
  const firstName = 'Ines Varga';
  const secondName = 'Marta Quill';
  const departureName = 'Ola Finch';
  const name = (sender, displayname) =>
    sender.put(`/profile/${encodeURIComponent(sender.userId)}/displayname`, { displayname });
  await Promise.all([
    name(first, firstName),
    name(second, secondName),
    name(departed, departureName),
  ]);

  const makeRoom = async (name, term, encrypted) => {
    const id = await first.createRoom({
      name,
      preset: 'public_chat',
      ...(encrypted && {
        initial_state: [
          {
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          },
        ],
      }),
    });
    await Promise.all([second.join(id), noPortrait.join(id)]);
    return { id, name, term, encrypted };
  };
  const harbor = await makeRoom('Harbor', 'lantern', false);
  const pier = await makeRoom('Pier', 'anchor', false);
  const vault = await makeRoom('Vault', 'compass', true);
  const cellar = await makeRoom('Cellar', 'barrel', true);
  const encryptedMessage = (body) => ({
    ...vault,
    term: body.split(' ')[0],
    messages: [{ body, portrait: true }],
  });
  const seed = async (room, term = room.term, confirmIndexed = undefined) => {
    const messages = [];
    const send = async (sender, suffix, portrait, name = undefined) => {
      const body = `${term} ${suffix}`;
      await sender.send(room.id, body);
      await confirmIndexed?.(body);
      messages.push({ body, portrait, name });
    };
    await departed.join(room.id);
    await send(first, 'one', true, firstName);
    await send(second, 'two', true, secondName);
    await send(departed, 'three', true, departureName);
    await departed.post(`/rooms/${encodeURIComponent(room.id)}/leave`, {});
    await send(noPortrait, 'four', false);
    return { ...room, term, messages };
  };
  const plainRooms = await Promise.all([seed(harbor), seed(pier)]);
  // The matches in Pier precede the messages a fresh sign-in gets in its
  // initial sync, so that its recent timeline need not know these senders.
  for (let index = 0; index < 30; index += 1) {
    await first.send(pier.id, `Pier log entry ${index + 1}`);
  }
  const seedIndexed = async (room, term = room.term) => {
    await openSearch(true);
    const input = page.locator('input[name="searchInput"]');
    await input.fill(term, PATIENCE);
    // Let each sync carry the next event before sending another. A limited
    // sync on a fresh device can otherwise omit messages from an earlier batch.
    return seed(room, term, (body) =>
      eventually(async () => {
        await input.press('Enter');
        return roomResults(room)
          .filter({ hasText: body })
          .waitFor({ timeout: 2_000 })
          .then(
            () => true,
            () => false
          );
      }, PATIENCE)
    );
  };

  const context = await browser.newContext();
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
  page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await page.addLocatorHandler(signInPrompt(page), () => continueForNow(page, PATIENCE));
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await login(page, accounts[0]);
  await accountIsOpen(first.userId);
  await openRoom(harbor);
  await openRoom(vault);
  // Populate the local index via live sync, without opening Cellar. These
  // messages have no key dependency. Each sign-in also sends an encrypted one.
  const firstRooms = [...plainRooms, await seedIndexed(vault), await seedIndexed(cellar)];
  await openRoom(vault);
  const firstEncrypted = 'Mapcase is encrypted';
  await say(page, firstEncrypted);
  await page.getByTestId('timeline').getByText(firstEncrypted, { exact: true }).waitFor();
  await openSearch(true);
  await assertPortraits(encryptedMessage(firstEncrypted), 'one account');

  for (const room of firstRooms) {
    await openSearch(room.encrypted);
    await assertPortraits(room, 'one account');
  }
  const coldEncryptedRoom = firstRooms.at(-1);
  const coldIndexedRows = roomResults(coldEncryptedRoom);
  const ignoredRow = coldIndexedRows.filter({ hasText: `${coldEncryptedRoom.term} two` });
  await first.setAccountData('m.ignored_user_list', { ignored_users: { [second.userId]: {} } });
  await eventually(async () => {
    await page.locator('input[name="searchInput"]').press('Enter');
    return (await coldIndexedRows.count()) === 3 && (await ignoredRow.count()) === 0;
  }, PATIENCE);
  await page.getByText('3 total results', { exact: true }).waitFor(PATIENCE);
  await first.setAccountData('m.ignored_user_list', { ignored_users: {} });
  await eventually(async () => (await coldIndexedRows.count()) === 4, PATIENCE);
  await page.reload();
  await accountIsOpen(first.userId);
  await assertPortraits(firstRooms.at(-1), 'after reload', { search: false });

  await page.getByTestId('add-account-tab').click(PATIENCE);
  await login(page.getByTestId('add-account'), accounts[1]);
  await accountIsOpen(second.userId);
  await openRoom(harbor);
  await openRoom(vault);
  const secondRooms = [
    ...plainRooms,
    await seedIndexed(vault, 'rutter'),
    await seedIndexed(cellar, 'demijohn'),
  ];
  await openRoom(vault);
  const secondEncrypted = 'Spyglass is encrypted';
  await say(page, secondEncrypted);
  await page.getByTestId('timeline').getByText(secondEncrypted, { exact: true }).waitFor();
  await openSearch(true);
  await assertPortraits(encryptedMessage(secondEncrypted), 'second account');
  for (const room of secondRooms) {
    await openSearch(room.encrypted);
    await assertPortraits(room, 'second account');
  }
  await page
    .locator(`[data-account="${first.userId}"]`)
    .getByTestId('account-home')
    .click(PATIENCE);
  await accountIsOpen(first.userId);
  for (const room of firstRooms) {
    await openSearch(room.encrypted);
    await assertPortraits(room, 'switched back');
  }
  await page.reload();
  await accountIsOpen(first.userId);
  await assertPortraits(firstRooms.at(-1), 'two accounts after reload', { search: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(checks, []);
  console.log('Search portraits passed for two accounts, four rooms and two reloads');
} catch (error) {
  console.error('Portrait checks', checks);
  if (page) console.error('Page', (await page.locator('body').innerText()).slice(0, 1500));
  throw error;
} finally {
  await browser.close();
}
