// Developer Tools in the real client, against a real homeserver.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, otherAccount] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account || !otherAccount) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}

const patience = { timeout: 60_000 };
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
await keepLinkPreviewsOff(page);
let refuse;
const gate = await syncGate(homeserver, { refuseRequest: (method, url) => refuse?.(method, url) });

try {
  const me = await device(homeserver, account);
  const marker = `com.example.devtools.${Date.now()}`;
  const restrictedType = `${marker}.restricted`;
  const owner = await device(homeserver, otherAccount);
  const restricted = await owner.createRoom({
    name: 'Restricted Diagnostics Room',
    preset: 'private_chat',
    invite: [me.userId],
    power_level_content_override: { events: { [restrictedType]: 50 } },
  });
  await me.join(restricted);
  const room = await me.createRoom({
    name: 'Diagnostics Room',
    preset: 'private_chat',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  const space = await me.createRoom({
    name: 'Diagnostics Space',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
  });
  const enc = encodeURIComponent;
  const globalType = `${marker}.global`;
  const globalFromOtherDevice = `${marker}.other-device`;
  const roomDataType = `${marker}.room-data`;
  const roomDataPath = `/user/${enc(me.userId)}/rooms/${enc(room)}/account_data/${roomDataType}`;
  await me.setAccountData(globalType, { value: 'global before' });
  await me.put(roomDataPath, { value: 'room before' });
  const stateType = `${marker}.state`;
  await me.setState(room, stateType, 'non-default/key', { value: 'room state before' });
  await me.setState(space, stateType, 'non-default/key', { value: 'space state before' });

  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [gate.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tile = (title) => page.getByText(title, { exact: true }).locator('xpath=../..');
  const expand = (title) => tile(title).getByRole('button', { name: 'Expand', exact: true });
  const sendEvent = page
    .locator('#portalContainer')
    .getByRole('button', { name: 'Send', exact: true });
  const content = page.locator('textarea[name="contentTextArea"]');
  const code = page.locator('pre:visible');
  const expectSource = (text) =>
    eventually(
      async () => (await code.allTextContents()).some((line) => line.includes(text)),
      patience
    );
  const closeEditor = () => button('Developer Tools').last().click(patience);
  const openRoomTools = async (roomId, name) => {
    await page.goto(`${base}/#/home/${enc(roomId)}/`);
    await page.getByTestId('room-title').getByText(name).waitFor(patience);
    await button('More options').click();
    await button('Room Settings').click();
    await button('Developer Tools').click(patience);
  };
  const submitEvent = async (type, json) => {
    await button('Compose').click(patience);
    await page.locator('input[name="typeInput"]').fill(type);
    await content.fill(JSON.stringify(json));
    await sendEvent.click();
  };
  const roomIndexMessage = 'Diagnostic Café lantern 東京';
  const editDraft = (eventId, body) => ({
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { event_id: eventId, rel_type: 'm.replace' },
  });

  await page.goto(`${base}/#/login/${enc(gate.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await button('Login').click();

  await page.getByTestId('account-tab').click(patience);
  await button('Developer Tools').click();
  const toggle = page.getByRole('switch', { name: 'Enable Developer Tools' });
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');

  await tile('Access Token').getByRole('button', { name: 'Copy', exact: true }).click(patience);
  // Authenticate from the actual clipboard. Only the identity, never the
  // token, leaves the browser or appears in an assertion.
  const copiedSession = await eventually(
    () =>
      page.evaluate(async (server) => {
        const token = await navigator.clipboard.readText();
        if (!token) return undefined;
        // Kept in the page for the diagnostics step: never read out of it.
        Reflect.set(window, 'copiedAccessToken', token);
        const response = await fetch(`${server}/_matrix/client/v3/account/whoami`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return response.ok ? response.json() : undefined;
      }, homeserver),
    patience
  );
  assert.equal(copiedSession.user_id, me.userId);
  assert.ok(copiedSession.device_id && copiedSession.device_id !== me.deviceId);

  const editData = async (title, type, before, after) => {
    await expand(title).click(patience);
    await button(type).click(patience);
    await expectSource(before);
    await button('Edit').click();
    await content.fill(JSON.stringify({ value: after }));
    await button('Save').click();
    await expectSource(after);
    await closeEditor();
  };
  await editData('Global', globalType, 'global before', 'global after');
  assert.equal((await me.getAccountData(globalType)).value, 'global after');

  // The account data type can also be new and so was absent from the list.
  const newType = `${marker}.new`;
  await button('Add New').click(patience);
  await page.locator('input[name="typeInput"]').fill(newType);
  await content.fill('{"value":"added"}');
  await button('Save').click();
  await expectSource('added');
  assert.equal((await me.getAccountData(newType)).value, 'added');
  await closeEditor();
  await button(newType).waitFor(patience);

  // The list is already open when a second device changes an existing value
  // and adds a type. Seeing the new type confirms sync delivered both.
  await me.setAccountData(globalType, { value: 'global from other device' });
  await me.setAccountData(globalFromOtherDevice, { value: 'new from other device' });
  await button(globalFromOtherDevice).click(patience);
  await expectSource('new from other device');
  await closeEditor();
  await button(globalType).click(patience);
  await expectSource('global from other device');
  await button('Edit').click();
  assert.match(await content.inputValue(), /global from other device/);
  await button('Cancel').click();
  await closeEditor();

  refuse = () => 'Test account data offline';
  await context.setOffline(true);
  try {
    await tile('Global').getByRole('button', { name: 'Collapse', exact: true }).click();
    await expand('Global').click();
    await button('Add New').waitFor(patience);
    await button(newType).click();
    await expectSource('added');
    await closeEditor();
  } finally {
    refuse = undefined;
    await context.setOffline(false);
  }

  console.log('Global account data stayed live across edits and reopened offline');

  const editState = async (roomId, from) => {
    await expand('Room State').click(patience);
    await page.getByText(stateType, { exact: true }).click(patience);
    await button('"non-default/key"').click();
    await expectSource(from);
    await expectSource('"state_key"');
    refuse = (method, url) =>
      method === 'GET' && decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/state`)
        ? 'Test full state refresh refused'
        : undefined;
    try {
      await button('Edit').click();
      await content.fill('{"value":"updated state"}');
      await button('Save').click();
      await expectSource('updated state');
      assert.equal(
        (await me.get(`/rooms/${enc(roomId)}/state/${stateType}/${enc('non-default/key')}`)).value,
        'updated state'
      );
      await button('Edit').click();
      assert.match(await content.inputValue(), /updated state/);
      await button('Cancel').click();

      await me.setState(roomId, stateType, 'non-default/key', { value: 'state from other device' });
      await expectSource('state from other device');
    } finally {
      refuse = undefined;
    }
    await closeEditor();

    const addedType = `${marker}.new-state`;
    await button('Add New').first().click(patience);
    await page.locator('input[name="typeInput"]').fill(addedType);
    await content.fill('{"value":"new state"}');
    await sendEvent.click();
    await page.getByText(addedType, { exact: true }).click(patience);
    await button('Default').click();
    await expectSource('new state');
    assert.equal((await me.get(`/rooms/${enc(roomId)}/state/${addedType}/`)).value, 'new state');
    await closeEditor();
  };

  await page.keyboard.press('Escape');
  await openRoomTools(room, 'Diagnostics Room');
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await editState(room, 'room state before');
  await editData('Account Data', roomDataType, 'room before', 'room after');
  assert.equal((await me.get(roomDataPath)).value, 'room after');
  console.log('Room state and account data saved');

  await submitEvent('m.room.message', { msgtype: 'm.text', body: 'Original diagnostic message' });
  await sendEvent.waitFor({ ...patience, state: 'detached' });
  const encrypted = await eventually(
    async () => (await me.latest(room)).find((event) => event.type === 'm.room.encrypted'),
    patience
  );
  const sendReplacement = async (body) => {
    await submitEvent('m.room.message', editDraft(encrypted.event_id, body));
    await sendEvent.waitFor({ ...patience, state: 'detached' });
  };
  await sendReplacement('First diagnostic replacement');
  await sendReplacement(roomIndexMessage);
  const encryptedEdits = (await me.latest(room)).filter(
    (event) => event.content?.['m.relates_to']?.event_id === encrypted.event_id
  );
  assert.equal(encryptedEdits.length, 2);

  await page.keyboard.press('Escape');
  const encryptedRow = page
    .getByTestId('timeline')
    .locator(`[data-message-id="${encrypted.event_id}"]`);
  await encryptedRow.filter({ hasText: roomIndexMessage }).hover(patience);
  await encryptedRow.getByRole('button', { name: 'Message options', exact: true }).click();
  await button('View Source').click();
  await expectSource('<== REPLACEMENT_EVENT_2 ==>');
  const source = JSON.parse(await code.last().innerText());
  assert.equal(source['<== MAIN_EVENT ==>']['<== ORIGINAL_EVENT ==>'].event_id, encrypted.event_id);
  assert.equal(source['<== MAIN_EVENT ==>']['<== ORIGINAL_EVENT ==>'].type, 'm.room.encrypted');
  assert.equal(
    source['<== MAIN_EVENT ==>']['<== DECRYPTED_EVENT ==>'].content.body,
    'Original diagnostic message'
  );
  const replacementSources = [
    source['<== REPLACEMENT_EVENT_1 ==>'],
    source['<== REPLACEMENT_EVENT_2 ==>'],
  ];
  assert.deepEqual(
    replacementSources.map((entry) => entry['<== ORIGINAL_EVENT ==>'].event_id).sort(),
    encryptedEdits.map((entry) => entry.event_id).sort()
  );
  assert.deepEqual(
    replacementSources
      .map((entry) => entry['<== DECRYPTED_EVENT ==>'].content['m.new_content'].body)
      .sort(),
    ['First diagnostic replacement', roomIndexMessage].sort()
  );
  await page.keyboard.press('Escape');

  console.log('Encrypted source and both replacements verified');
  await button('More options').click();
  await button('Room Settings').click();
  await button('Search Index').click();
  refuse = (method, url) =>
    method === 'GET' && decodeURIComponent(url.pathname).endsWith(`/rooms/${room}/messages`)
      ? 'Test backfetch refused'
      : undefined;
  try {
    await page.getByRole('switch').click(patience);
    await page.getByText(/Next retry:/).waitFor(patience);
    await page.getByText(/Fetch failures: [1-9]/).waitFor(patience);
    const head = await me.setState(room, 'm.room.topic', '', { topic: 'Backfetch test head' });
    await page.getByText(`Sync head: ${head.event_id}`, { exact: false }).waitFor(patience);
    await button('Copy Debug JSON').click(patience);
    const copy = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    assert.equal(copy.roomId, room);
    assert.equal(copy.status.history, 'retrying');
    assert.ok(copy.status.progress.failures >= 1);
    assert.ok(copy.status.progress.retryAt > 0);
    assert.equal(copy.status.progress.headEvent, head.event_id);
    assert.ok(copy.status.progress.headTs > 0);
    assert.match(copy.status.error, /Test backfetch refused/);
  } finally {
    refuse = undefined;
  }
  await page.keyboard.press('Escape');

  await page.getByTestId('home-message-search').click(patience);
  const search = page.locator('input[name="searchInput"]');
  await search.fill('cafe lantern');
  const result = page
    .locator(`[data-testid="search-result-group"][data-room-id="${room}"]`)
    .getByRole('button', { name: 'Open', exact: true });
  await eventually(async () => {
    await search.press('Enter');
    return result.count();
  }, patience);
  await result.click({ button: 'right', ...patience });
  await button('Copy Debug Data').click();
  const match = await eventually(async () => {
    const dump = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    return dump.eventId === encrypted.event_id ? dump : undefined;
  }, patience);
  assert.equal(match.event.content.body, roomIndexMessage);
  assert.equal(match.indexMatch.searchText, 'diagnostic café lantern 東京');
  assert.equal(match.indexMatch.ftsSearchText, 'diagnostic café lantern 東 京');
  assert.match(match.indexMatch.ftsQuery, /cafe/);
  assert.equal(match.indexMatch.matched, true);

  await openRoomTools(restricted, 'Restricted Diagnostics Room');
  const deniedDraft = { value: 'Keep this draft' };
  await submitEvent(restrictedType, deniedDraft);
  await page.locator('form [role="alert"]').waitFor(patience);
  assert.equal(await content.inputValue(), JSON.stringify(deniedDraft));
  assert.equal(await page.locator('input[name="typeInput"]').inputValue(), restrictedType);
  assert.equal(await sendEvent.isEnabled(), true);
  await page.locator('input[name="typeInput"]').fill(`${marker}.allowed`);
  await sendEvent.click();
  await sendEvent.waitFor({ ...patience, state: 'detached' });
  assert.ok((await owner.latest(restricted)).some((event) => event.type === `${marker}.allowed`));
  console.log('Denied event keeps its draft and a corrected event reaches the homeserver');
  await page.keyboard.press('Escape');

  const spaceDataType = `${marker}.space-data`;
  const spaceDataPath = `/user/${enc(me.userId)}/rooms/${enc(space)}/account_data/${spaceDataType}`;
  await me.put(spaceDataPath, { value: 'space data before' });
  await page.goto(`${base}/#/${enc(space)}/`);
  await button('Space options').click(patience);
  await button('Space Settings').click();
  await button('Developer Tools').click(patience);
  await editState(space, 'space state before');
  await editData('Account Data', spaceDataType, 'space data before', 'space data after');
  assert.equal((await me.get(spaceDataPath)).value, 'space data after');
  const topic = await me.setState(space, 'm.room.topic', '', { topic: 'Show event metadata' });

  await button('Compose').click();
  await page.locator('input[name="typeInput"]').fill('m.room.message');
  await content.fill('{"msgtype":"m.text","body":"Sent from Developer Tools"}');
  await sendEvent.click();
  const sent = await eventually(
    async () =>
      (await me.latest(space)).find((event) => event.content.body === 'Sent from Developer Tools'),
    patience
  );
  await page.keyboard.press('Escape');
  await button('Space options').click(patience);
  await button('Event Timeline').click();
  await page.waitForURL(
    (url) => decodeURIComponent(url.hash).includes(`${space}/${space}`),
    patience
  );
  const timeline = page.getByTestId('timeline');
  const metadata = timeline.locator(
    'button[title*="m.room.topic"][title*="Click to copy event ID"]'
  );
  await metadata.click(patience);
  await eventually(
    () =>
      page.evaluate(async (id) => (await navigator.clipboard.readText()) === id, topic.event_id),
    patience
  );
  const row = timeline.locator(`[data-message-id="${sent.event_id}"]`);
  await row.getByText('Sent from Developer Tools').hover(patience);
  await row.getByRole('button', { name: 'Message options', exact: true }).click(patience);
  await button('View Source').click();
  await expectSource(sent.event_id);
  await expectSource('"event_id"');
  await expectSource('"type": "m.room.message"');

  await page.keyboard.press('Escape');
  await page.goto(`${base}/#/home/${enc(restricted)}/`);
  await page.getByTestId('room-title').getByText('Restricted Diagnostics Room').waitFor(patience);
  const malformedKey = 'malformed-pins';
  const malformed = await owner.setState(restricted, 'm.room.pinned_events', malformedKey, {
    pinned: [42],
  });
  const unknown = await me.sendEvent(restricted, `${marker}.hidden`, { value: 'hidden event' });
  const hiddenSetting = (developerTools) =>
    page.evaluate((enabled) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      localStorage.setItem(
        'settings',
        JSON.stringify({ ...settings, developerTools: enabled, showHiddenEvents: true })
      );
      window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
    }, developerTools);
  await hiddenSetting(true);
  await timeline
    .locator(`button[title*="${malformed.event_id}"][title*="state key: ${malformedKey}"]`)
    .waitFor(patience);
  await hiddenSetting(false);
  const rawLine = timeline.getByRole('button', { name: `${marker}.hidden`, exact: true });
  await rawLine.waitFor(patience);
  assert.equal(await rawLine.isEnabled(), false);
  assert.ok(!(await rawLine.getAttribute('title')).includes(unknown));

  // Copy Diagnostics: JSON with the tab's record, and nothing that names
  // anyone or anything, and no secret: no user or room ID, no token, no
  // message text.
  await page.keyboard.press('Escape');
  await page.getByTestId('account-tab').click(patience);
  await button('Developer Tools').click(patience);
  // Shown only with developer tools on (the step before turned them off).
  const developerSwitch = page.getByRole('switch', { name: 'Enable Developer Tools' });
  if ((await developerSwitch.getAttribute('aria-checked', patience)) !== 'true') {
    await developerSwitch.click();
  }
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await button('Copy Diagnostics').click(patience);
  await page.getByText('Diagnostics copied.').waitFor(patience);
  const diagnostics = await page.evaluate(() => navigator.clipboard.readText());
  const report = JSON.parse(diagnostics);
  assert.ok(report.build && report.media && Array.isArray(report.entries), 'not the report');
  const named = [
    me.userId,
    owner.userId,
    room,
    restricted,
    space,
    roomIndexMessage,
    'Sent from Developer Tools',
    account.user,
    otherAccount.user,
  ].filter((value) => diagnostics.includes(value));
  assert.deepEqual(named, [], 'Copy Diagnostics names a user, a room or a message');
  assert.doesNotMatch(diagnostics, /[@!][A-Za-z0-9._=-]+:[A-Za-z0-9.-]+/, 'an ID in the report');
  assert.equal(
    await page.evaluate(
      (text) => text.includes(String(Reflect.get(window, 'copiedAccessToken'))),
      diagnostics
    ),
    false,
    'Copy Diagnostics holds the access token'
  );
  console.log(`Copy Diagnostics: ${report.entries.length} entries, no ID, token or text`);

  assert.deepEqual(errors, []);
  console.log(
    'Developer Tools switch, token, global and room account data, state, search diagnostics, event send, space timeline, and source passed'
  );
} catch (error) {
  console.error('Page:', (await page.locator('body').innerText()).slice(0, 2500));
  throw error;
} finally {
  gate.close();
  await browser.close();
}
