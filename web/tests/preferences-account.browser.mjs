// The settings of an account: what notifies it, what others see of it, its
// devices and encryption, its profile and its emojis, by what the user sees
// and what its homeserver is asked and has afterwards, in a wide window, on a
// tablet and on a phone. PREFERENCES_ONLY and PREFERENCES_SHOTS as in
// `support/preferencesSuite.mjs`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pasted } from './support/pasted.mjs';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import { MIKA, OWL, flip, radio, preferencesSuite } from './support/preferencesSuite.mjs';

const {
  ROOM,
  asked,
  check,
  checkPage,
  chooseFiles,
  eventually,
  held,
  inWorld,
  open,
  run,
  settingChecks,
  shoot,
  unevenButtons,
} = await preferencesSuite('PREFERENCES_ACCOUNT');

// One account's pages. `world` is what the accounts' homeservers hold.

const PIET = '@piet:harbor.example';
const RHO = '@rho:sky.example';
const GALE = '@gale:elsewhere.example';
const levelsOf = async ({ kept }) => {
  const { defaults, specials } = (await kept()).notificationSettings;
  return { ...defaults, ...specials };
};
/** The choice of a line of the grid. */
const level = ({ settings }, line, name) =>
  settings.getByRole('radiogroup', { name: line }).getByRole('radio', { name, exact: true });

check('the Matrix ID is copied', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=account' });
  await settings.getByRole('button', { name: 'Copy the Matrix ID' }).click();
  await settings.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await pasted(page), MIKA);
  await done();
});

check('what notifies is one grid, and a line sets both halves of it', async (view) => {
  const at = await open(view, { at: 'settings=notifications' });
  const { page, settings, done } = at;
  const chosen = async (line) => {
    const all = settings
      .getByRole('radiogroup', { name: line })
      .getByRole('radio', { checked: true });
    return (await all.count()) === 1 ? all.getAttribute('aria-label') : null;
  };
  await level(at, 'Any message in Direct messages', 'Sound').waitFor();
  assert.deepEqual(
    await Promise.all(
      [
        'Any message in Direct messages',
        'Any message in Rooms',
        'A message with A mention of you',
        'A message with Your name',
        'A message with @room',
        'A message with One of your keywords',
      ].map(chosen)
    ),
    ['Sound', 'Mark', 'Sound', 'Sound', 'Silent', 'Silent']
  );
  await level(at, 'Any message in Rooms', 'Silent').click();
  await level(at, 'A message with Your name', 'Mark').click();
  await level(at, 'A message with @room', 'Nothing').click();
  await level(at, 'A message with One of your keywords', 'Sound').click();
  await eventually(() => levelsOf(at), {
    dm: 'notify_loud',
    encrypted_dm: 'notify_loud',
    room: 'notify_silent',
    encrypted_room: 'notify_silent',
    user_mention: 'notify_loud',
    display_name: 'show_ping',
    username: 'show_ping',
    room_mention: 'disable',
    at_room: 'disable',
    keyword: 'notify_loud',
  });
  // The arrow keys move along a line and choose.
  await level(at, 'Any message in Direct messages', 'Sound').focus();
  await page.keyboard.press('ArrowRight');
  await eventually(async () => (await levelsOf(at)).encrypted_dm, 'notify_silent');
  await done();
});

check('halves set apart show both until one is chosen', async (view) => {
  const at = await open(view, {
    at: 'settings=notifications',
    stored: {
      settings: {
        notificationSettings: { defaults: { room: 'ignore', encrypted_room: 'notify_loud' } },
      },
    },
  });
  const line = at.settings.getByRole('radiogroup', { name: 'Any message in Rooms' });
  await line.getByText('Not encrypted: Nothing, encrypted: Sound').waitFor();
  assert.equal(await line.getByRole('radio', { checked: true }).count(), 0);
  assert.equal(await line.locator('[data-half]').count(), 2);
  await level(at, 'Any message in Rooms', 'Mark').click();
  await line.getByText('Not encrypted').waitFor({ state: 'detached' });
  await eventually(async () => {
    const { room, encrypted_room: encrypted } = await levelsOf(at);
    return [room, encrypted];
  }, ['show_unread', 'show_unread']);
  await at.done();
});

settingChecks('Notifications here', 'settings=notifications', 'host=desktop', [
  ['no content', flip('notifyContent'), { showNotificationContent: false }],
  ['no sound', flip('notifySound'), { isNotificationSounds: false }],
  ['none', flip('notifyHere'), { showNotifications: false }],
  [
    'the sound goes on being a choice',
    async (at) => {
      assert.equal(await at.row('notifyContent').count(), 0);
      await flip('notifySound')(at);
    },
    { isNotificationSounds: true },
  ],
]);

check('an account can stay quiet on this device', async (view) => {
  const { page, row, settings, done } = await open(view, {
    at: 'settings=notifications',
    query: 'host=desktop',
  });
  await row('notifyAccount').getByRole('switch', { name: 'nightowl' }).click();
  const quiet = () => page.evaluate((id) => localStorage.getItem(`quietAccount${id}`), OWL);
  await eventually(quiet, 'true');
  assert.equal(
    await row('notifyAccount')
      .getByRole('switch', { name: 'Mika Arai' })
      .getAttribute('aria-checked'),
    'true'
  );
  await row('notifyAccount').getByRole('switch', { name: 'nightowl' }).click();
  await eventually(quiet, null);
  await done();
});

check('an account the device cannot keep quiet is so for now, and that is said', async (view) => {
  const { page, row, done } = await open(view, {
    at: 'settings=notifications',
    query: 'host=desktop',
  });
  await page.evaluate(() => {
    const { setItem } = Storage.prototype;
    Storage.prototype.setItem = function keep(key, value) {
      if (key.startsWith('quietAccount')) throw new DOMException('Full', 'QuotaExceededError');
      setItem.call(this, key, value);
    };
  });
  const accounts = row('notifyAccount');
  const owl = accounts.getByRole('switch', { name: 'nightowl' });
  await owl.click();
  const said = accounts.getByText('This device could not keep your last change.', { exact: false });
  await said.waitFor();
  assert.equal(await said.count(), 1);
  assert.equal(await owl.getAttribute('aria-checked'), 'false');
  await owl.click();
  await said.waitFor({ state: 'detached' });
  assert.equal(await owl.getAttribute('aria-checked'), 'true');
  await done();
});

check('a browser that has not allowed notifications is asked from here', async (view) => {
  const { page, settings, done } = await open(view, {
    at: 'settings=notifications',
    before: () => {
      /** @type {any} */ (window).Notification = class {
        static permission = 'default';

        static async requestPermission() {
          this.permission = window.answer;
          return this.permission;
        }
      };
      window.answer = 'denied';
    },
  });
  await settings.getByText('Notifications wait for your permission').waitFor();
  await settings.getByRole('button', { name: 'Allow' }).click();
  await settings.getByText("They are turned off for Dirac in your browser's settings.").waitFor();
  // Allowed meanwhile in the browser's own settings: seen on coming back.
  await page.evaluate(() => {
    /** @type {any} */ (window.Notification).permission = 'granted';
    window.dispatchEvent(new Event('focus'));
  });
  await settings.getByText('Notifications do not show').waitFor({ state: 'detached' });
  await done();
});

check(
  'the desktop app says when the system keeps its notifications back',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: 'settings=notifications',
      query: 'host=window',
    });
    const refused = settings.getByText('Notifications do not show');
    await settings.getByRole('switch', { name: 'Show what messages say' }).waitFor();
    assert.equal(await refused.count(), 0);
    // Turned off in the system meanwhile: seen on coming back.
    const say = (/** @type {string} */ answer) =>
      page.evaluate((next) => {
        window.desktopApp.notifications = next;
        window.dispatchEvent(new Event('focus'));
      }, answer);
    await say('denied');
    await refused.waitFor();
    await settings.getByText(/(Turn them on in Windows|Allow them in System) Settings/).waitFor();
    // One the system has not asked yet is not refused.
    await say('prompt');
    await refused.waitFor({ state: 'detached' });
    await done();
  },
  ['wide']
);

const androidPhone = {
  query: 'host=android',
  userAgent:
    'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/146.0.0.0 Mobile Safari/537.36',
};
check(
  'Android’s kinds that are turned off are named, and a choice it did not keep is said',
  async (view) => {
    const { page, settings, row, done } = await open(view, {
      at: 'settings=notifications',
      ...androidPhone,
    });
    await row('notifyTest').waitFor();
    assert.equal(await settings.getByText('Some notifications are turned off').count(), 0);
    await page.evaluate(() => {
      window.androidApp.state.blocked = ['messages_rooms', 'invitations', 'background'];
      window.dispatchEvent(new Event('focus'));
      window.preferences.notifierKept(false);
    });
    await settings.getByText("In Android's settings: Rooms, Invitations.").waitFor();
    await row('notifyContent').getByText('This device did not save your choice').waitFor();
    await done();
  },
  ['phone', 'tablet']
);

check('keywords are added, removed and matched as chosen', async (view) => {
  const at = await open(view, { at: 'settings=notifications' });
  const { page, row, kept, done } = at;
  const words = async () => (await kept()).notificationSettings.keywords;
  await row('keywords').getByText('None yet.').waitFor();
  const field = row('keywords').getByRole('textbox', { name: 'Add a word' });
  await field.fill('   ');
  await field.press('Enter');
  assert.deepEqual(await words(), []);
  await field.fill('  perseids ');
  await field.press('Enter');
  await field.fill('trip');
  await row('keywords').getByRole('button', { name: 'Add' }).click();
  // Twice is once.
  await field.fill('trip');
  await field.press('Enter');
  await eventually(words, ['perseids', 'trip']);
  await row('keywords').getByRole('button', { name: 'Remove perseids' }).click();
  await eventually(words, ['trip']);
  await eventually(
    () => page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    'Remove trip'
  );
  await radio('keywordMatch', 'Inside words too')(at);
  await eventually(async () => (await kept()).notificationSettings.keywordMatchMode, 'substring');
  await done();
});

check('what is one for all accounts on the device says so', async (view) => {
  const SHARED = 'The same for all your accounts on this device.';
  for (const [name, sections] of [
    ['notifications', ['What notifies you', 'Keywords']],
    ['privacy', ['What others see', 'What you see']],
  ]) {
    const { settings, done } = await open(view, { at: `settings=${name}` });
    const said = (section) => settings.getByRole('region', { name: section }).getByText(SHARED);
    for (const section of sections) await said(section).waitFor();
    // Each account's own answer is not.
    if (name === 'privacy') assert.equal(await said('Links in encrypted rooms').count(), 0);
    await done();
    // With one account nothing is to be said.
    const alone = await open(view, { at: `settings=${name}`, query: 'accounts=1' });
    await alone.settings.getByRole('region', { name: sections[0] }).waitFor();
    assert.equal(await alone.settings.getByText(SHARED).count(), 0);
    await alone.done();
  }
});

check('a keyword that is too long to keep is said, and stays to be shortened', async (view) => {
  const { row, kept, done } = await open(view, { at: 'settings=notifications' });
  const words = async () => (await kept()).notificationSettings.keywords;
  const field = row('keywords').getByRole('textbox', { name: 'Add a word' });
  await field.fill('x'.repeat(201));
  await field.press('Enter');
  await row('keywords').getByRole('alert').getByText('at most 200 characters').waitFor();
  assert.equal((await field.inputValue()).length, 201);
  assert.deepEqual(await words(), []);
  await field.fill('x'.repeat(200));
  await row('keywords').getByRole('alert').waitFor({ state: 'detached' });
  await field.press('Enter');
  await eventually(words, ['x'.repeat(200)]);
  assert.equal(await field.inputValue(), '');
  await done();
});

check('rooms with their own setting lead to it', async (view) => {
  const { row, address, done } = await open(view, { at: 'settings=notifications' });
  const rooms = row('ownRooms').getByRole('button');
  await eventually(() => rooms.count(), 2);
  assert.match(await rooms.nth(0).innerText(), /Astrophotography\s+Silent$/);
  assert.match(await rooms.nth(1).innerText(), /Film Club\s+Muted$/);
  await rooms.nth(0).click();
  await eventually(async () => {
    const query = new URLSearchParams(await address());
    return ['settingsRoom', 'settings', 'settingsAccount'].map((key) => query.get(key));
  }, ['!astro:harbor.example', 'mine-notifications', MIKA]);
  await done();
});

check('email shows no switch before the homeserver has answered', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=account' });
  await inWorld(
    page,
    `world.email[value].mails = true;
     world.backend.hold((_, params) => Object(params).path === '/_matrix/client/v3/pushers')`,
    MIKA
  );
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Notifications', exact: true }).click();
  await row('emailNotify').waitFor();
  assert.equal(await row('emailNotify').getByRole('switch').count(), 0);
  await inWorld(page, 'world.backend.letGo()');
  const toggle = row('emailNotify').getByRole('switch');
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await done();
});

check('email is asked about again from the same button, which waits there', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=account' });
  await inWorld(page, `world.refuse('raw.request', 'The homeserver is away')`);
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await settings.getByRole('button', { name: 'Notifications', exact: true }).click();
  const again = row('emailNotify').getByRole('button', { name: 'Ask the homeserver again' });
  await again.waitFor();
  await inWorld(
    page,
    `world.heal();
     world.backend.hold((_, params) => Object(params).path === '/_matrix/client/v3/pushers')`
  );
  await again.focus();
  await page.keyboard.press('Enter');
  await eventually(() => again.getAttribute('aria-busy'), 'true');
  const focused = (one) => one.evaluate((element) => element === document.activeElement);
  assert.equal(await focused(again), true);
  await row('emailNotify').getByText('Your homeserver did not say whether it does.').waitFor();
  await inWorld(page, 'world.backend.letGo()');
  await eventually(() => focused(row('emailNotify').getByRole('switch')), true);
  await done();
});

check('email follows the homeserver', async (view) => {
  const { page, row, settings, done } = await open(view, { at: 'settings=notifications' });
  await row('emailNotify').getByText('To mika@harbor.example.').waitFor();
  const mails = () => page.evaluate((id) => window.preferences.world.email[id].mails, MIKA);
  const toggle = row('emailNotify').getByRole('switch');
  await toggle.click();
  await eventually(mails, true);
  await eventually(() => toggle.getAttribute('aria-checked'), 'true');
  await toggle.click();
  await eventually(mails, false);
  await eventually(() => toggle.getAttribute('aria-checked'), 'false');
  const pusher = { pushkey: 'mika@harbor.example', app_id: 'm.email' };
  assert.deepEqual(
    (await asked(page, 'raw.request'))
      .filter(({ method }) => method === 'POST')
      .map(({ path: to, body }) => [to, body]),
    [
      [
        '/_matrix/client/v3/pushers/set',
        {
          ...pusher,
          kind: 'email',
          app_display_name: 'Email Notifications',
          device_display_name: 'mika@harbor.example',
          lang: 'en',
          data: { brand: 'Dirac' },
          append: true,
        },
      ],
      ['/_matrix/client/v3/pushers/set', { ...pusher, kind: null }],
    ]
  );
  await inWorld(page, `world.refuse('raw.request', 'The homeserver is away')`);
  await toggle.click();
  await row('emailNotify').getByRole('alert').getByText('The homeserver is away').waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await inWorld(page, 'world.heal()');
  await page.evaluate((to) => {
    window.location.hash = to;
  }, `${ROOM}?settings=notifications&settingsAccount=${encodeURIComponent(OWL)}`);
  await settings.getByText('This account has no email address.').waitFor();
  assert.equal(await row('emailNotify').getByRole('switch').isDisabled(), true);
  await done();
});

check(
  'the Android app says what stands in the way of notifications',
  async (view) => {
    const { page, settings, row, done } = await open(view, {
      at: 'settings=notifications',
      ...androidPhone,
    });
    await settings.getByText('Messages arrive also while Dirac is closed').waitFor();
    const called = (name) =>
      page.evaluate(
        (one) => window.androidApp.calls.filter((call) => call.name === one).length,
        name
      );
    const phone = (state) =>
      page.evaluate((next) => {
        Object.assign(window.androidApp.state, next);
        window.dispatchEvent(new Event('focus'));
      }, state);
    await row('notifyTest').getByRole('button').click();
    await eventually(() => called('plugin:notifier|test'), 1);
    await phone({ permission: 'prompt' });
    await settings.getByRole('button', { name: 'Allow' }).click();
    await settings.getByText('Notifications wait').waitFor({ state: 'detached' });
    await phone({ permission: 'denied' });
    await settings.getByRole('button', { name: 'Open settings' }).click();
    await eventually(() => called('plugin:notifier|open_settings'), 1);
    await phone({ permission: 'granted', blocked: ['messages_rooms'] });
    await settings.getByText('Some notifications are turned off').waitFor();
    await done();
  },
  ['phone']
);

settingChecks('Privacy', 'settings=privacy', '', [
  ['unseen', flip('activity'), { hideActivity: true }],
  ['seen again', flip('activity'), { hideActivity: false }],
  ['who is online', flip('presence'), { showPresence: false }],
]);

check('what the homeserver makes of one’s own presence is said', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=privacy' });
  await row('presence').getByText('Others still see when you are online.').waitFor();
  await inWorld(page, `world.presence({ untold: true })`);
  await row('presence').getByText('Others may see you as offline.', { exact: false }).waitFor();
  await inWorld(page, `world.presence({ disabled: true, untold: true })`);
  await row('presence').getByText('it tells nobody who is online', { exact: false }).waitFor();
  await done();
});

check('a Dirac server says whom it asks for links to X', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=privacy', query: 'host=server' });
  const note = row('encryptedPreviews').getByText('your Dirac server asks FxTwitter', {
    exact: false,
  });
  await note.waitFor();
  await row('encryptedPreviews').getByText('Your homeserver then learns the links.').waitFor();
  await page.evaluate(() => {
    window.location.hash = window.location.hash.replace('settings=privacy', 'settings=messages');
  });
  await row('previews').getByText('your Dirac server asks FxTwitter', { exact: false }).waitFor();
  await done();
});

check('previews in encrypted rooms are the account’s own answer', async (view) => {
  const { page, row, settings, heading, done } = await open(view, { at: 'settings=privacy' });
  const answers = () =>
    page.evaluate(() =>
      Object.fromEntries(
        Object.entries(localStorage).filter(([key]) => key.startsWith('encUrlPreview'))
      )
    );
  await flip('encryptedPreviews')({ row });
  await eventually(answers, { [`encUrlPreview${MIKA}`]: '{"decided":true,"show":true}' });
  await settings.getByRole('button', { name: /Previews in other rooms/ }).click();
  await heading('Messages').waitFor();
  await done();
});

check('people are blocked, blurred and quieted in one list', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=privacy' });
  const flag = (name, what) => settings.getByRole('button', { name: `${name}: ${what}` });
  const pressed = async (name) =>
    Promise.all(
      ['Blocked', 'Media hidden', 'Mentions quiet'].map(
        async (what) => (await flag(name, what).getAttribute('aria-pressed')) === 'true'
      )
    );
  await eventually(() => pressed('gale'), [true, false, false]);
  await eventually(() => pressed('Piet'), [false, false, true]);
  await eventually(() => pressed('Rho'), [false, true, true]);
  await flag('Rho', 'Media hidden').click();
  await eventually(async () => (await held(page, 'chat.dirac.hidden_media')).user_ids, []);
  await flag('Piet', 'Mentions quiet').click();
  await eventually(
    () => asked(page, 'notifications.setBlockedMention'),
    [{ userId: PIET, blocked: false }]
  );
  // Nobody he is any more, but still there to take it back.
  await eventually(() => pressed('Piet'), [false, false, false]);
  await flag('Piet', 'Blocked').click();
  await eventually(
    async () => Object.keys((await held(page, 'm.ignored_user_list')).ignored_users),
    [GALE, PIET]
  );
  await flag('gale', 'Blocked').click();
  await eventually(() => asked(page, 'user.unignore'), [{ userIds: [GALE] }]);

  const field = row('people').getByRole('textbox');
  await field.fill('someone');
  await field.press('Enter');
  await row('people').getByRole('alert').getByText('looks like', { exact: false }).waitFor();
  await field.fill(MIKA);
  await field.press('Enter');
  await row('people').getByText('That is you.').waitFor();
  await field.fill('@zoe:elsewhere.example');
  await field.press('Enter');
  await eventually(() => pressed('zoe'), [true, false, false]);
  assert.equal(await field.inputValue(), '');
  assert.equal(
    await flag('zoe', 'Blocked').evaluate(
      (one, other) => !!(one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING),
      await flag('gale', 'Blocked').elementHandle()
    ),
    true,
    'the one just added is at the top'
  );
  // Someone's mentions alone can be kept quiet, without blocking them first.
  const blocks = (await asked(page, 'user.ignore')).length;
  await row('people').getByRole('button', { name: 'Add as: Blocked' }).click();
  await page.getByRole('menuitemradio', { name: 'Mentions quiet' }).click();
  await page.getByRole('menu').waitFor({ state: 'detached' });
  await field.fill('@yan:elsewhere.example');
  await field.press('Enter');
  await eventually(() => pressed('yan'), [false, false, true]);
  assert.equal((await asked(page, 'user.ignore')).length, blocks);
  await done();
});

check('whom one types while another is added stays in the field', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=privacy' });
  const field = row('people').getByRole('textbox');
  await inWorld(page, `world.backend.hold((method) => method === 'user.ignore')`);
  await field.fill('@zoe:elsewhere.example');
  await field.press('Enter');
  await eventually(async () => (await asked(page, 'user.ignore')).length, 1);
  await field.fill('@yan:elsewhere.example');
  await inWorld(page, 'world.backend.letGo()');
  await settings.getByRole('button', { name: 'zoe: Blocked', pressed: true }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(await field.inputValue(), '@yan:elsewhere.example');
  await done();
});

check('what the homeserver refuses is said at the person', async (view) => {
  const { page, settings, done } = await open(view, { at: 'settings=privacy' });
  await page.evaluate(() => window.preferences.world.refuse('user.unignore', 'No answer in time'));
  await settings.getByRole('button', { name: 'gale: Blocked' }).click();
  await settings.getByRole('alert').getByText('No answer in time').waitFor();
  assert.equal(
    await settings.getByRole('button', { name: 'gale: Blocked' }).getAttribute('aria-pressed'),
    'true'
  );
  await done();
});

check('a room without media leads to its own page', async (view) => {
  const { row, address, done } = await open(view, { at: 'settings=privacy' });
  await row('hiddenRooms').getByRole('button', { name: 'Film Club' }).click();
  await eventually(async () => new URLSearchParams(await address()).get('settings'), 'mine-media');
  await done();
});

check('another account’s lists change as that account', async (view) => {
  const { page, settings, row, done } = await open(view, {
    at: `settings=privacy&settingsAccount=${encodeURIComponent(OWL)}`,
  });
  await row('hiddenRooms').getByText('None').waitFor();
  const field = row('people').getByRole('textbox');
  await field.fill(PIET);
  await field.press('Enter');
  await settings.getByRole('button', { name: 'piet: Media hidden' }).click();
  await eventually(
    async () => (await held(page, 'chat.dirac.hidden_media', OWL))?.user_ids,
    [PIET]
  );
  assert.deepEqual(Object.keys((await held(page, 'm.ignored_user_list', OWL)).ignored_users), [
    PIET,
  ]);
  // The open account has its own, unchanged.
  assert.deepEqual((await held(page, 'chat.dirac.hidden_media')).user_ids, [RHO]);
  await done();
});

check('a device with a list of its own can take the account’s', async (view) => {
  const { page, settings, done } = await open(view, {
    at: 'settings=privacy',
    stored: {
      settings: { syncHiddenMediaLists: false },
      [`hiddenMedia${MIKA}`]: [`user:${GALE}`],
    },
  });
  await settings.getByText('This device keeps its own list.').waitFor();
  await settings.getByRole('button', { name: 'Same as my others' }).click();
  await page.getByRole('button', { name: 'Use account lists' }).click();
  await settings.getByText('This device keeps its own list.').waitFor({ state: 'detached' });
  await eventually(
    () => settings.getByRole('button', { name: 'Rho: Media hidden' }).getAttribute('aria-pressed'),
    'true'
  );
  await done();
});

// Devices & Encryption.

/** The dialog that is open, by its heading. */
const dialog = ({ page }, name) => page.getByRole('dialog').filter({ hasText: name });
check('Devices: verification says how it stands and what to do', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, settings, done } = at;
  const verified = row('verified');
  const says = (fields, words) =>
    inWorld(page, 'world.session(value)', fields).then(() => verified.getByText(words).waitFor());
  await verified.getByText('This device is verified').waitFor();
  assert.equal(await verified.getByRole('button').count(), 0);
  await says({ verified: false, recovery: 'incomplete' }, 'This device is not verified');
  await verified.getByRole('button', { name: 'Verify this device' }).click();
  await dialog(at, /Recovery Key/).waitFor();
  await page.keyboard.press('Escape');
  await dialog(at, /Recovery Key/).waitFor({ state: 'detached' });
  // Escape closed the dialog alone.
  assert.equal(await settings.isVisible(), true);
  await says({ identityDamaged: true }, 'Your encryption identity is damaged');
  assert.equal(await verified.getByRole('button', { name: /Verify/ }).count(), 0);
  await verified.getByRole('button', { name: 'Reset…' }).waitFor();
  await says({ identityDamaged: false, verificationError: true }, 'could not check');
  await verified.getByRole('button', { name: 'Try again' }).click();
  await eventually(() => asked(page, 'devices.refresh').then((all) => all.length), 1);
  await says(
    { verificationError: false, verified: true, recovery: 'enabled' },
    'This device is verified'
  );
  // While another window resets the identity, a reset can be asked for here
  // too: it waits for the other one.
  await says({ resetProgress: 'checking', resetId: 7 }, /Checking the reset with your homeserver/);
  await row('recovery').getByRole('button', { name: 'Recovery key: Change' }).click();
  await page.getByRole('menuitemradio', { name: /^Reset your identity/ }).waitFor();
  await done();
});

/** The new key shows, and nothing but saving it takes it away. */
const keepsKey = async (at) => {
  const { page, row } = at;
  const key = page.getByTestId('recovery-key');
  await key.waitFor();
  await row('recovery').getByText('Recovery key is set up').waitFor();
  await row('verified').getByText('This device is verified').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert.equal(await key.isVisible(), true);
  await page.getByRole('dialog').getByRole('button', { name: 'Show' }).click();
  await page.getByRole('dialog').getByText('EsTc aaaa bbbb cccc dddd').waitFor();
};

check('Devices: a new recovery key stays until it is saved', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, done } = at;
  await inWorld(page, `world.session({ recovery: 'disabled' })`);
  await row('recovery').getByText('No recovery key yet').waitFor();
  await row('recovery').getByRole('button', { name: 'Set up a recovery key' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await keepsKey(at);
  await done();
});

check('Devices: the first setup keeps its question and its key', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, done } = at;
  await inWorld(
    page,
    `world.session({ verified: false, recovery: 'disabled', identityMissing: true })`
  );
  await row('verified').getByRole('button', { name: 'Verify this device' }).click();
  await page.getByTestId('first-setup-start').click();
  await page.getByRole('dialog').locator('button[type=submit]').click();
  const password = page.getByRole('dialog').locator('input[type=password]');
  await password.waitFor();
  // The account needs nothing any more: the question goes on.
  await inWorld(page, `world.session({ verified: true, identityMissing: false })`);
  await row('verified').getByText('This device is verified').waitFor();
  await password.fill('open sesame');
  await password.press('Enter');
  await keepsKey(at);
  await done();
});

check('Devices: how far the message keys are is said while they come', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=devices' });
  const backup = row('backup');
  await backup.getByText('Message keys are backed up').waitFor();
  assert.equal(await page.getByTestId('backup-restore-progress').count(), 0);
  await inWorld(page, `world.keyBackup({ restore: { total: 0, done: 0 } })`);
  await backup.getByText('Fetching the keys from the backup…').waitFor();
  await inWorld(page, `world.keyBackup({ restore: { total: 400, done: 100 } })`);
  await backup.getByText('Restoring: 25%').waitFor();
  await backup.getByText('100 / 400').waitFor();
  await inWorld(
    page,
    `world.keyBackup({ restore: undefined, restored: true, restorePartial: { failed: 2, total: 400 } })`
  );
  await page.getByTestId('backup-restore-progress').waitFor({ state: 'detached' });
  await row('verified').getByText('2 of 400 message keys could not be loaded.').waitFor();
  await done();
});

check('Devices: the message backup is shown, restored and set up', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, done } = at;
  const backup = row('backup');
  await backup.getByText('4,812 message keys in it.').waitFor();
  await backup.getByRole('button', { name: 'Details of the message backup' }).click();
  const details = page.getByTestId('message-backup');
  await details.getByText('This device holds its key. It is signed by your account.').waitFor();
  await details.getByRole('button', { name: 'Restore to this device' }).click();
  await details
    .getByText('Restored 4,811 keys of the 4,812 in the backup: 1 new, 4,810 already')
    .waitFor();
  await details.getByText('1 key could not be read.').waitFor();
  await details.getByRole('button', { name: 'Delete…' }).click();
  await dialog(at, /Delete/).waitFor();
  await page.keyboard.press('Escape');
  // One that is not there offers to be set up, and what is known stays while it is read.
  await inWorld(
    page,
    `const [id] = Object.keys(world.backup);
     world.backup[id] = { version: null, count: null, keyMatches: null, trusted: null, setupUnfinished: false };
     world.backend.fixture('keyBackup', {}, id).set({
       ...world.backend.fixture('keyBackup', {}, id).get(), state: 'disabled', backupAvailable: false });`
  );
  await backup.getByText('Message keys are not backed up').waitFor();
  await backup.getByRole('button', { name: 'Set up the message backup' }).waitFor();
  await done();
});

check('Devices: keys are exported and imported with a password', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, done } = at;
  await row('keyFile').getByRole('button', { name: 'Export message keys' }).click();
  const exporting = page.getByTestId('export-keys');
  const act = exporting.getByRole('button', { name: 'Export', exact: true });
  await exporting.getByLabel('New password').fill('one');
  await exporting.getByLabel('The password again').fill('two');
  await act.click();
  await exporting.getByText('The two passwords differ.').waitFor();
  assert.deepEqual(await asked(page, 'crypto.exportKeys'), []);
  await exporting.getByLabel('The password again').fill('one');
  const file = page.waitForEvent('download');
  await act.click();
  assert.equal((await file).suggestedFilename(), 'dirac-keys.txt');
  await exporting.getByText('Saved.').waitFor();
  assert.deepEqual(await asked(page, 'crypto.exportKeys'), [{ passphrase: 'one' }]);
  await page.keyboard.press('Escape');

  await row('keyFile').getByRole('button', { name: 'Import message keys' }).click();
  const importing = page.getByTestId('import-keys');
  const chooser = page.waitForEvent('filechooser');
  await importing.getByRole('button', { name: 'Choose a file' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'keys.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('-----BEGIN MEGOLM SESSION DATA-----'),
  });
  await importing.getByText('keys.txt').waitFor();
  const read = importing.getByRole('button', { name: 'Import', exact: true });
  await importing.getByLabel('Password of the file').fill('wrong');
  await read.click();
  await importing.getByText('That is not the password of this file').waitFor();
  await importing.getByLabel('Password of the file').fill('open sesame');
  await read.click();
  await importing.getByText('Imported 1 new key of 312 in the file.').waitFor();

  // Another file chosen while one is read is still there to be read.
  const choose = async (button, name) => {
    const next = page.waitForEvent('filechooser');
    await importing.getByRole('button', { name: button }).click();
    await (await next).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('-') });
    await importing.getByText(name).waitFor();
  };
  await choose('Choose a file', 'second.txt');
  await importing.getByLabel('Password of the file').fill('open sesame');
  await inWorld(page, `world.backend.hold((method) => method === 'crypto.importKeys')`);
  await read.click();
  await eventually(async () => (await asked(page, 'crypto.importKeys')).length, 3);
  await choose('Choose another file', 'third.txt');
  await inWorld(page, 'world.backend.letGo()');
  await importing.getByText('Imported 1 new key of 312 in the file.').waitFor();
  await importing.getByText('third.txt').waitFor();
  await done();
});

const deviceRow = ({ row }, name) => row('deviceList').locator('> div').filter({ hasText: name });

check('Devices: each is named, renamed and verified', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, row, done } = at;
  await deviceRow(at, 'Dirac on Linux').getByText('This device').waitFor();
  await deviceRow(at, 'Old tablet')
    .getByText(/^Not verified/)
    .waitFor();
  await deviceRow(at, 'Backup script')
    .getByText(/^No encryption/)
    .waitFor();
  await page.getByRole('button', { name: 'Verify Old tablet' }).click();
  await eventually(
    () =>
      asked(page, 'crypto.requestDeviceVerification').then((all) => all.map((one) => one.deviceId)),
    ['OLDTAB']
  );
  await page.getByRole('button', { name: 'Name and details of Old tablet' }).click();
  const field = page.getByRole('textbox', { name: 'Name of Old tablet' });
  await page.getByText('Device ID: OLDTAB, last address: 203.0.113.7').waitFor();
  await field.fill('  ');
  await field.press('Enter');
  await page.getByText('A device needs a name.').waitFor();
  assert.deepEqual(await asked(page, 'devices.rename'), []);
  await field.fill('Kitchen tablet');
  await field.press('Enter');
  await deviceRow(at, 'Kitchen tablet').waitFor();
  assert.equal(await page.getByRole('textbox', { name: /^Name of/ }).count(), 0);
  // A list that could not be read again keeps what it showed.
  await inWorld(
    page,
    `const list = world.backend.fixture('devices', {}, '${MIKA}');
     list.set({ ...list.get(), status: 'error' });`
  );
  await page.getByText('Dirac could not read the list of your devices').waitFor();
  assert.equal(await row('deviceList').locator('> div').count(), 4);
  await done();
});

check('Devices: logging others out asks first, then for the password', async (view) => {
  const at = await open(view, { at: 'settings=devices' });
  const { page, settings, done } = at;
  await page.getByRole('button', { name: 'Log out Old tablet' }).click();
  const question = page.getByTestId('settings-question');
  await question.getByText('Log Out This Device?').waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await question.getByRole('button', { name: 'Cancel' }).click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'devices.delete'), []);

  await page.getByRole('button', { name: 'Choose devices to log out' }).click();
  await page.getByRole('button', { name: 'Log out Old tablet' }).click();
  await page.getByRole('button', { name: 'Log out Backup script' }).click();
  await settings.getByRole('button', { name: 'Log out 2' }).click();
  await question.getByRole('button', { name: 'Log out', exact: true }).click();
  const password = page.getByTestId('log-out-devices');
  await password.getByRole('textbox').or(password.locator('input')).first().fill('nonsense');
  await password.getByRole('button', { name: 'Log Out' }).click();
  await password
    .getByText(/invalid|wrong|not/i)
    .first()
    .waitFor();
  await password.locator('input').first().fill('open sesame');
  await password.getByRole('button', { name: 'Log Out' }).click();
  await password.waitFor({ state: 'detached' });
  await deviceRow(at, 'Old tablet').waitFor({ state: 'detached' });
  assert.equal(await deviceRow(at, 'Dirac on Android').count(), 1);
  assert.deepEqual(await asked(page, 'devices.delete'), [{ deviceIds: ['SCRIPT', 'OLDTAB'] }]);
  await done();
});

check('Devices: an identity provider logs devices out on its own page', async (view) => {
  const at = await open(view, {
    at: 'settings=devices',
    before: () => {
      window.opened = [];
      /** @type {any} */ (window).open = (url) => {
        const tab = {
          closed: false,
          opener: null,
          close: () => undefined,
          location: {
            replace: (to) => window.opened.push(to),
            set href(to) {
              window.opened.push(to);
            },
          },
        };
        if (url && url !== 'about:blank') window.opened.push(String(url));
        return tab;
      };
      const wait = setInterval(() => {
        const world = window.preferences?.world;
        if (!world) return;
        clearInterval(wait);
        world.provider['@mika:harbor.example'] = {
          devices: 'https://accounts.harbor.example/devices',
          remove: { OLDTAB: 'https://accounts.harbor.example/devices/OLDTAB' },
        };
      });
    },
  });
  const { page, done } = at;
  await page.getByText("Your homeserver's page of your devices").waitFor();
  assert.equal(await page.getByRole('button', { name: 'Choose devices to log out' }).count(), 0);
  await page.getByRole('button', { name: 'Log out Old tablet' }).click();
  await eventually(
    () => page.evaluate(() => window.opened),
    ['https://accounts.harbor.example/devices/OLDTAB']
  );
  assert.deepEqual(await asked(page, 'devices.delete'), []);
  await done();
});

check("Devices: another account's are its own", async (view) => {
  const at = await open(view, {
    at: `settings=devices&settingsAccount=${encodeURIComponent(OWL)}`,
  });
  const { page, row, done } = at;
  await page.getByText(`4 for ${OWL}`).waitFor();
  await inWorld(page, `world.session({ verified: false }, value)`, OWL);
  await row('verified').getByText('This device is not verified').waitFor();
  await done();
});

// Account.

check('Account: the name is changed, and a refusal is said', async (view) => {
  const at = await open(view, { at: 'settings=account' });
  const { page, row, done } = at;
  const field = row('displayName').getByRole('textbox', { name: 'Display name' });
  assert.equal(await field.inputValue(), 'Mika Arai');
  await field.fill('Mika A.');
  await row('displayName').getByRole('button', { name: 'Save' }).click();
  await eventually(() => asked(page, 'profile.setDisplayName'), [{ displayName: 'Mika A.' }]);
  await row('displayName').getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  await inWorld(page, `world.refuse('profile.setDisplayName', 'The name is too long')`);
  await field.fill('Another');
  await field.press('Enter');
  await row('displayName').getByText('The name is too long').waitFor();
  assert.equal(await field.inputValue(), 'Another');
  await row('displayName')
    .getByRole('button', { name: /undo what you typed/ })
    .click();
  assert.equal(await field.inputValue(), 'Mika A.');
  // What another app changed meanwhile was asked for once.
  assert.equal((await asked(page, 'profile.refresh')).length, 1);
  await row('email').getByText('mika@harbor.example').waitFor();
  await row('matrixId').getByText(MIKA).waitFor();
  await done();
});

check('Account: a saved name is no typed text, also before it comes back', async (view) => {
  const { page, row, settings, done } = await open(view, { at: 'settings=account' });
  const field = row('displayName').getByRole('textbox', { name: 'Display name' });
  const save = row('displayName').getByRole('button', { name: 'Save' });
  // The homeserver takes it, and the account does not say so yet.
  await inWorld(page, `world.backend.handle('profile.setDisplayName', () => null)`);
  await field.fill('Mika A.');
  await save.click();
  await save.waitFor({ state: 'detached' });
  assert.equal(await field.inputValue(), 'Mika A.');
  // What is typed on top of it can be taken back to it.
  await field.fill('Mika Arai');
  await save.waitFor();
  await row('displayName')
    .getByRole('button', { name: /undo what you typed/ })
    .click();
  assert.equal(await field.inputValue(), 'Mika A.');
  await field.press('Escape');
  await settings.waitFor({ state: 'detached' });
  // Another app is quicker to give it another name.
  await inWorld(page, `world.profile({ displayName: 'Mika of the harbor' })`);
  await page.evaluate(() => {
    window.location.hash = '#/home/!room:harbor.example?settings=account';
  });
  await field.waitFor();
  assert.equal(await field.inputValue(), 'Mika of the harbor');
  assert.equal(await save.count(), 0);
  await done();
});

check('Escape leaves typed text alone, and leaves once it is saved', async (view) => {
  const { page, row, settings, done } = await open(view, { at: 'settings=account' });
  const field = row('displayName').getByRole('textbox', { name: 'Display name' });
  await field.fill('Half a name');
  await field.press('Escape');
  assert.equal(await field.inputValue(), 'Half a name');
  assert.equal(await settings.count(), 1);
  await field.press('Enter');
  await row('displayName').getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  await field.press('Escape');
  await settings.waitFor({ state: 'detached' });
  await done();
});

/** Waits until the button of this name has the focus. */
const focusOn = (page, name) =>
  eventually(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')), name);

check('Account: a picture is uploaded, tried again and removed', async (view) => {
  const at = await open(view, { at: 'settings=account' });
  const { page, row, done } = at;
  const picture = row('picture');
  await inWorld(page, `world.refuse('profile.setAvatar', 'The homeserver is away')`);
  const chooser = page.waitForEvent('filechooser');
  await picture.getByRole('button', { name: 'Change the picture of Mika Arai' }).click();
  await (await chooser).setFiles('tests/fixtures/pack-media/small.png');
  await picture.getByText('The homeserver is away').waitFor();
  await inWorld(
    page,
    `world.backend.handle('profile.setAvatar', ({ url }) => { world.profile({ avatarUrl: url }); return null; })`
  );
  await picture.getByRole('button', { name: 'Try again' }).click();
  await picture.getByRole('button', { name: 'Try again' }).waitFor({ state: 'detached' });
  await eventually(
    () => asked(page, 'profile.setAvatar'),
    [{ url: 'mxc://harbor.example/new-picture' }, { url: 'mxc://harbor.example/new-picture' }]
  );
  // What was uploaded is not uploaded again.
  assert.equal((await asked(page, 'media.upload')).length, 1);
  // "Try again" is gone: the keyboard goes on beside it.
  await picture.getByRole('button', { name: 'Remove the picture of Mika Arai' }).waitFor();
  await focusOn(page, 'Change the picture of Mika Arai');
  await picture.getByRole('button', { name: 'Remove the picture of Mika Arai' }).click();
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 3);
  await picture.getByRole('button', { name: /^Remove/ }).waitFor({ state: 'detached' });
  await focusOn(page, 'Change the picture of Mika Arai');
  await done();
});

check('Account: a picture that did not go up is given up with Remove', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=account' });
  const picture = row('picture');
  await inWorld(
    page,
    `world.profile({ avatarUrl: 'mxc://harbor.example/old' });
     world.refuse('profile.setAvatar', 'The homeserver is away')`
  );
  await chooseFiles(
    page,
    picture.getByRole('button', { name: 'Change the picture of Mika Arai' }),
    'tests/fixtures/pack-media/small.png'
  );
  await picture.getByText('The homeserver is away').waitFor();
  await inWorld(
    page,
    `world.backend.handle('profile.setAvatar', ({ url }) => { world.profile({ avatarUrl: url }); return null; })`
  );
  const remove = picture.getByRole('button', { name: 'Remove the picture of Mika Arai' });
  await remove.click();
  await remove.waitFor({ state: 'detached' });
  assert.equal(await picture.getByText('The homeserver is away').count(), 0);
  assert.equal(await picture.getByRole('button', { name: 'Try again' }).count(), 0);
  await done();
});

check('Account: a refused removal is said until another picture is chosen', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=account' });
  const picture = row('picture');
  await inWorld(
    page,
    `world.profile({ avatarUrl: 'mxc://harbor.example/old' });
     world.refuse('profile.setAvatar', 'The homeserver is away')`
  );
  await picture.getByRole('button', { name: 'Remove the picture of Mika Arai' }).click();
  await picture.getByText('The homeserver is away').waitFor();
  await inWorld(
    page,
    `world.backend.handle('profile.setAvatar', ({ url }) => { world.profile({ avatarUrl: url }); return null; })`
  );
  const change = picture.getByRole('button', { name: 'Change the picture of Mika Arai' });
  await chooseFiles(page, change, 'tests/fixtures/pack-media/small.png');
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 2);
  await change.waitFor();
  assert.equal(await picture.getByRole('alert').count(), 0);
  await done();
});

/** Opens another page than the settings, or the settings at `at`. */
const goTo = (page, at = '') =>
  page.evaluate((to) => {
    window.location.hash = `#/home/!room:harbor.example${to}`;
  }, at);
const ACCOUNT = '?settings=account';
const HOLD_UPLOAD = `world.backend.hold((method) => method === 'media.upload')`;
const LET_GO = 'world.backend.letGo()';

/** Chooses another picture, which stays on its way until `LET_GO`. */
const chooseSlowly = async ({ page, row }) => {
  await inWorld(page, HOLD_UPLOAD);
  await chooseFiles(
    page,
    row('picture').getByRole('button', { name: /^Change the picture of / }),
    'tests/fixtures/pack-media/small.png'
  );
  await eventually(async () => (await asked(page, 'media.upload')).length, 1);
};

check('Account: a picture goes up after its page is left, and shows there again', async (view) => {
  const at = await open(view, { at: 'settings=account' });
  const { page, row, settings, done } = at;
  await chooseSlowly(at);
  await goTo(page);
  await settings.waitFor({ state: 'detached' });
  await goTo(page, ACCOUNT);
  await row('picture').getByRole('status').getByText('Uploading').waitFor();
  await goTo(page);
  await settings.waitFor({ state: 'detached' });
  await inWorld(page, LET_GO);
  await eventually(() => asked(page, 'profile.setAvatar'), [{ url: NEW_PICTURE }]);
  assert.equal((await asked(page, 'media.upload')).length, 1);

  // It can still be given up from there.
  await goTo(page, ACCOUNT);
  await chooseFiles(
    page,
    row('picture').getByRole('button', { name: 'Change the picture of Mika Arai' }),
    'tests/fixtures/pack-media/small.png'
  );
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 2);
  await inWorld(page, HOLD_UPLOAD);
  const change = row('picture').getByRole('button', { name: 'Change the picture of Mika Arai' });
  await chooseFiles(page, change, 'tests/fixtures/pack-media/small.png');
  await eventually(async () => (await asked(page, 'media.upload')).length, 3);
  await goTo(page);
  await settings.waitFor({ state: 'detached' });
  await goTo(page, ACCOUNT);
  await row('picture').getByRole('button', { name: 'Cancel' }).click();
  await change.waitFor();
  await inWorld(page, LET_GO);
  await page.waitForTimeout(200);
  assert.equal((await asked(page, 'profile.setAvatar')).length, 2);
  await done();
});

check('Account: a picture that fails after its page is left is told', async (view) => {
  const at = await open(view, { at: 'settings=account' });
  const { page, row, settings, done } = at;
  await inWorld(page, `world.refuse('profile.setAvatar', 'The homeserver is away')`);
  await chooseSlowly(at);
  await goTo(page);
  await settings.waitFor({ state: 'detached' });
  await inWorld(page, LET_GO);
  const words = 'The picture of Mika Arai was not changed. The homeserver is away';
  const told = page.getByText(words, { exact: true });
  await told.last().waitFor();
  await page.getByRole('button', { name: 'Retry' }).click();
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 2);
  await told.last().waitFor();

  // Back on the page it stands there, and only there.
  await goTo(page, ACCOUNT);
  await row('picture').getByText('The homeserver is away').waitFor();
  await eventually(() => told.count(), 0);
  await inWorld(page, 'world.heal()');
  await row('picture').getByRole('button', { name: 'Try again' }).click();
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 3);
  await row('picture')
    .getByRole('button', { name: /^Change/ })
    .waitFor();
  assert.equal(await row('picture').getByRole('alert').count(), 0);
  assert.equal((await asked(page, 'media.upload')).length, 1);
  await done();
});

check("Account: another account's picture that fails is told as its own", async (view) => {
  const at = await open(view, {
    at: `settings=account&settingsAccount=${encodeURIComponent(OWL)}`,
  });
  const { page, settings, done } = at;
  await inWorld(page, `world.refuse('profile.setAvatar', 'The homeserver is away')`);
  await chooseSlowly(at);
  await goTo(page);
  await settings.waitFor({ state: 'detached' });
  await inWorld(page, LET_GO);
  await page
    .getByText(/was not changed\. The homeserver is away/)
    .last()
    .waitFor();
  await page.getByText(OWL, { exact: true }).waitFor();
  await done();
});

check('Account: a photo does not say where it was taken', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=account' });
  await chooseFiles(
    page,
    row('picture').getByRole('button', { name: 'Change the picture of Mika Arai' }),
    { ...PLACED_PHOTO, mimeType: '' }
  );
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 1);
  assert.deepEqual(
    (await uploadsTell(page)).map(({ place }) => place),
    [false]
  );
  await done();
});

/** What the page asked of a profile's fields. */
const profileCalls = async (page) =>
  (await asked(page, 'raw.request'))
    .filter(({ method, path: at }) => method !== 'GET' && at.includes('/profile/'))
    .map(({ method, path: at, body }) => [method, decodeURIComponent(at.split('/').pop()), body]);
const PHOTO = 'tests/fixtures/pack-media/photo.jpg';
const UNSTABLE = 'chat.commet.profile_banner';
const NEW_PICTURE = 'mxc://harbor.example/new-picture';
const shownBanner = (row) => row.getByTestId('profile-banner').locator('img').last();

check('Account: a banner is cut out of a picture, kept and removed', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=account' });
  const banner = row('banner');
  const change = banner.getByRole('button', { name: 'Change the banner of Mika Arai' });
  await change.waitFor();
  assert.equal(await banner.getByRole('button', { name: /^Remove/ }).count(), 0);
  await chooseFiles(page, change, [PHOTO]);
  const box = page.getByTestId('banner-box');
  const stage = box.getByTestId('banner-stage');
  await stage.locator('img').first().waitFor();
  const place = () => stage.locator('img').first().getAttribute('style');
  // Three to one of 768 by 512: moved to its upper end, and no further.
  const middle = await place();
  await stage.press('ArrowDown');
  assert.notEqual(await place(), middle);
  for (let step = 0; step < 12; step += 1) await stage.press('ArrowDown');
  const end = await place();
  await stage.press('ArrowDown');
  assert.equal(await place(), end);
  await stage.press('+');
  assert.ok(Number(await box.getByRole('slider', { name: 'Zoom' }).inputValue()) > 0);
  assert.deepEqual(await unevenButtons(page), []);
  await shoot(page, 'cut-banner', view);
  // Given up, nothing has happened.
  await box.getByRole('button', { name: 'Cancel' }).click();
  await box.waitFor({ state: 'detached' });
  assert.equal((await asked(page, 'media.upload')).length, 0);

  await chooseFiles(page, change, [PHOTO]);
  await box.getByRole('button', { name: 'Save' }).click();
  await banner.getByRole('button', { name: 'Remove the banner of Mika Arai' }).waitFor();
  assert.equal(await box.count(), 0);
  assert.deepEqual(await profileCalls(page), [['PUT', UNSTABLE, { [UNSTABLE]: NEW_PICTURE }]]);
  // What is sent is the cut, drawn anew.
  const [{ mimeType }] = await asked(page, 'media.upload');
  assert.match(mimeType, /^image\/(jpeg|webp)$/);
  await shownBanner(banner).waitFor();
  await eventually(
    () => shownBanner(banner).evaluate((image) => [image.naturalWidth, image.naturalHeight]),
    [768, 256]
  );
  await banner.getByRole('button', { name: 'Remove the banner of Mika Arai' }).click();
  await shownBanner(banner).waitFor({ state: 'detached' });
  assert.deepEqual((await profileCalls(page)).at(-1), ['DELETE', UNSTABLE, undefined]);
  await focusOn(page, 'Change the banner of Mika Arai');
  await done();
});

check('Account: a moving banner is kept under every name it has', async (view) => {
  const { page, row, done } = await open(view, {
    at: 'settings=account',
    before: () => {
      const wait = setInterval(() => {
        const world = window.preferences?.world;
        if (!world) return;
        clearInterval(wait);
        world.profiles['@mika:harbor.example'] = {
          'm.banner_url': 'mxc://harbor.example/banner-books',
        };
        world.refusedFields['chat.commet.profile_banner'] = 'M_PROFILE_TOO_LARGE';
      });
    },
  });
  const banner = row('banner');
  await shownBanner(banner).waitFor();
  // One size for every width, and still with reduced motion, as the suites ask for.
  assert.deepEqual(
    (await page.evaluate(() => window.preferences.mediaAsked)).filter((at) =>
      at.includes('/banner-')
    ),
    ['thumbnail/harbor.example/banner-books?width=800&height=600&method=scale&animated=false']
  );
  await shoot(page, 'account-banner', view);
  await chooseFiles(page, banner.getByRole('button', { name: 'Change the banner of Mika Arai' }), [
    'tests/fixtures/pack-media/animation.gif',
  ]);
  const box = page.getByTestId('banner-box');
  // It is moved and made larger as any other.
  await box.getByRole('slider', { name: 'Zoom' }).waitFor();
  await box.getByRole('button', { name: 'Save' }).click();
  await box.getByText('Your profile is full. Your homeserver takes no more.').waitFor();
  await inWorld(page, `delete world.refusedFields['chat.commet.profile_banner']`);
  await box.getByRole('button', { name: 'Try again' }).click();
  await box.waitFor({ state: 'detached' });
  await eventually(
    () => page.evaluate(() => window.preferences.world.profiles['@mika:harbor.example']),
    { 'm.banner_url': NEW_PICTURE, [UNSTABLE]: NEW_PICTURE }
  );
  assert.equal((await asked(page, 'media.upload')).length, 1);
  await done();
});

check('Account: without a homeserver that keeps it there is no banner', async (view) => {
  const { page, row, done } = await open(view, {
    at: `settings=account&settingsAccount=${encodeURIComponent(OWL)}`,
  });
  await row('displayName').waitFor();
  await eventually(
    async () =>
      (await asked(page, 'raw.request')).some(({ path: at }) => at.endsWith('/capabilities')),
    true
  );
  assert.equal(await row('banner').count(), 0);
  assert.equal(
    (await asked(page, 'raw.request')).some(({ path: at }) => at.includes('/profile/')),
    false
  );
  await done();
});

check('Account: what the homeserver fixes cannot be changed', async (view) => {
  const at = await open(view, {
    at: 'settings=account',
    before: () => {
      const wait = setInterval(() => {
        const world = window.preferences?.world;
        if (!world) return;
        clearInterval(wait);
        world.allows['@mika:harbor.example'] = {
          'm.set_displayname': { enabled: false },
          'm.set_avatar_url': { enabled: false },
        };
      });
    },
  });
  const { row, done } = at;
  await row('displayName').getByText('Your homeserver does not let you change it.').waitFor();
  assert.equal(await row('displayName').getByRole('textbox').count(), 0);
  assert.equal(await row('picture').getByRole('button').count(), 0);
  await done();
});

check('Account: logging out asks first', async (view) => {
  const at = await open(view, { at: 'settings=account' });
  const { page, row, settings, done } = at;
  await row('logOut').getByRole('button', { name: 'Log out' }).click();
  const leaving = page.getByTestId('logout-dialog');
  await leaving.waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await leaving.getByRole('button', { name: 'Cancel' }).click();
  await leaving.waitFor({ state: 'detached' });
  assert.equal(await settings.isVisible(), true);
  await done();
});

check('the menu logs out the account chosen in it', async (view) => {
  const at = await open(view, {
    at: `settings=${view === 'phone' ? 'menu' : 'media'}&settingsAccount=${encodeURIComponent(
      OWL
    )}`,
  });
  const { page, settings, done } = at;
  await settings.getByRole('button', { name: /^Log out of / }).click();
  const leaving = page.getByTestId('logout-dialog');
  await leaving.waitFor();
  await page.keyboard.press('Escape');
  await leaving.waitFor({ state: 'detached' });
  assert.equal(await settings.isVisible(), true);
  await done();
});

/** Goes to the deletion's window, from the Account page. */
const deleting = async (view, options = {}) => {
  const at = await open(view, { at: 'settings=account', ...options });
  const window_ = at.page.getByTestId('delete-account');
  await at.row('deleteAccount').getByRole('button', { name: 'Delete…' }).click();
  await window_.waitFor();
  const press = (name) => window_.getByRole('button', { name, exact: true }).click();
  const confirm = async (password = 'open sesame') => {
    await window_.locator('input[type=password], input[name=passwordInput]').first().fill(password);
    await press('Delete Account');
  };
  return { ...at, window_, press, confirm };
};
const answers = (page, answer, look = 'open') =>
  inWorld(page, 'Object.assign(world.deletion, value)', { answer, look });

check('Account: it is deleted once the homeserver knows who asks', async (view) => {
  const { page, window_, press, confirm, done } = await deleting(view);
  assert.deepEqual(await asked(page, 'account.deactivate'), []);
  assert.deepEqual(await unevenButtons(page), []);
  await window_.getByRole('checkbox', { name: 'Also ask to erase my messages' }).click();
  await press('Delete account');
  await window_.getByText('asks for your password', { exact: false }).waitFor();
  // Giving up there leaves everything as it was, the box among it.
  await page.keyboard.press('Escape');
  await window_.getByText('leaves all its rooms', { exact: false }).waitFor();
  assert.equal(await window_.getByRole('checkbox').isChecked(), true);
  assert.equal(await window_.getByRole('alert').count(), 0);
  await press('Delete account');
  await confirm('nonsense');
  await window_.getByText('That is not your password.').waitFor();
  await confirm();
  await window_
    .getByText('Your homeserver deleted @mika:harbor.example. Removing it from this device…')
    .waitFor();
  // Nothing is left to choose: it cannot be closed any more.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await window_.isVisible(), true);
  assert.equal(await window_.getByRole('button').count(), 0);
  assert.deepEqual(await asked(page, 'account.deactivate'), [{ erase: true }, { erase: true }]);
  await done();
});

check('Account: a refused deletion says why and can be asked for again', async (view) => {
  const { page, window_, press, confirm, done } = await deleting(view);
  await answers(page, { t: 'refused', reason: 'Not on a Sunday' });
  await press('Delete account');
  await confirm();
  await window_.getByText('refused to delete the account: Not on a Sunday').waitFor();
  await press('Ask again');
  await window_.getByText('leaves all its rooms', { exact: false }).waitFor();
  await done();
});

check('Account: without a clear answer nothing is said to be deleted', async (view) => {
  const { page, window_, press, confirm, done } = await deleting(view);
  await answers(page, { t: 'unknown', look: 'unreachable' });
  await press('Delete account');
  await confirm();
  await window_.getByText('Dirac does not know whether', { exact: false }).waitFor();
  await window_.getByText('could not reach your homeserver', { exact: false }).waitFor();
  await press('Check again');
  await window_.getByText('the account was still there', { exact: false }).waitFor();
  // Opened again it goes on from there, and a look that settles it ends it.
  await page.keyboard.press('Escape');
  await window_.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Delete…' }).click();
  await window_.getByText('Nothing was removed from this device.').waitFor();
  await inWorld(page, 'world.profile({ deletion: undefined })');
  await window_.getByText('leaves all its rooms', { exact: false }).waitFor();
  // A failure nobody understands is no answer either.
  await inWorld(page, `world.refuse('account.deactivate', 'The connection broke')`);
  await press('Delete account');
  await window_.getByText('Dirac does not know whether', { exact: false }).waitFor();
  await answers(page, { t: 'unknown', look: 'sessionEnded' }, 'sessionEnded');
  await press('Check again');
  await window_.getByText('this device has since been signed out', { exact: false }).waitFor();
  await done();
});

check('Account: a deletion still under way is not offered again', async (view) => {
  const { page, window_, press, done } = await deleting(view);
  const again = window_.getByRole('button', { name: 'Ask again' });
  // Nothing came back in time, while the homeserver works on the request.
  await answers(page, { t: 'unknown', look: 'underWay' }, 'underWay');
  await inWorld(page, `world.refuse('account.deactivate', 'No answer in time')`);
  await press('Delete account');
  await window_.getByText('still waiting for your homeserver', { exact: false }).waitFor();
  assert.equal((await asked(page, 'account.deletionCheck')).length, 1);
  assert.equal(await again.count(), 0);
  // It can be once the device has heard that the answer is lost.
  await inWorld(page, `world.profile({ deletion: 'underWay' })`);
  await page.waitForTimeout(200);
  assert.equal(await again.count(), 0);
  await inWorld(page, `world.profile({ deletion: 'notKnown' })`);
  await again.waitFor();
  assert.equal(await window_.getByText('still waiting', { exact: false }).count(), 0);
  await done();
});

check('Account: a deletion this device could not note is finished from here', async (view) => {
  const { page, window_, press, confirm, done } = await deleting(view);
  await answers(page, { t: 'closed', recorded: false, removed: false, error: 'the disk is full' });
  await press('Delete account');
  await confirm();
  await window_
    .getByText('Dirac could not note this (the disk is full)', { exact: false })
    .waitFor();
  await answers(page, { t: 'closed', recorded: true, removed: true });
  await press('Try again');
  await window_.getByText('Removing it from this device…', { exact: false }).waitFor();
  await done();
});

check('Account: a deletion in another window is told, and what came of it', async (view) => {
  const { page, window_, done } = await deleting(view);
  await inWorld(page, `world.profile({ deletion: 'underWay' })`);
  await window_.getByText('in another window of Dirac', { exact: false }).waitFor();
  await inWorld(page, `world.profile({ deletion: 'notKnown' })`);
  await window_.getByText('Dirac does not know whether', { exact: false }).waitFor();
  await done();
});

check("Account: a provider's page deletes it where the homeserver does not", async (view) => {
  const { page, window_, press, confirm, done } = await deleting(view, {
    before: () => {
      window.opened = [];
      /** @type {any} */ (window).open = () => ({
        closed: false,
        close: () => window.opened.push('closed'),
        location: { replace: (to) => window.opened.push(to) },
      });
    },
  });
  await answers(page, { t: 'notOffered' });
  await inWorld(page, 'world.provider[value] = { unreachable: true }', MIKA);
  await press('Delete account');
  await confirm();
  await window_.getByText('could not reach it', { exact: false }).waitFor();
  await inWorld(page, 'world.provider[value] = {}', MIKA);
  await press('Try again');
  await window_.getByText('names no page that does', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  await window_.waitFor({ state: 'detached' });

  const url = 'https://accounts.harbor.example/delete';
  await inWorld(page, 'world.provider[value[0]] = { deactivate: value[1] }', [MIKA, url]);
  await page.getByRole('button', { name: 'Delete…' }).click();
  await press('Delete account');
  await confirm();
  // Noted before the page opens, and not opened where that fails.
  await inWorld(page, `world.refuse('account.notePageDeletion', 'The disk is full')`);
  await press('Continue on accounts.harbor.example');
  await window_.getByRole('alert').getByText('The disk is full').waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened), ['closed']);
  await inWorld(
    page,
    `world.backend.handle('account.notePageDeletion', ({ opening }) => {
       world.profile({ deletion: opening ? 'onProviderPage' : undefined });
       return null;
     })`
  );
  await press('Continue on accounts.harbor.example');
  await window_.getByText('It cannot confirm a deletion made there.', { exact: false }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened), ['closed', url]);
  assert.deepEqual((await asked(page, 'account.notePageDeletion')).at(-1), {
    signIn: 'sign-in-0',
    opening: true,
  });
  await window_.getByRole('button', { name: 'Open again' }).waitFor();
  await done();
});

// Emojis & Stickers.

const OWN_PACK = 'im.ponies.user_emotes';
const FAVORITES = 'im.ponies.emote_rooms';
const FIXTURE = 'tests/fixtures/pack-media/small.png';
check('Emojis: packs of rooms are taken along with one request', async (view) => {
  const at = await open(view, { at: 'settings=emojis' });
  const { page, row, done } = at;
  const packs = row('packs');
  const everywhere = (name) => packs.getByRole('switch', { name: `Use ${name} everywhere` });
  await everywhere('Sky watchers').waitFor();
  await packs.getByText('3 in Astrophotography').waitFor();
  assert.equal(await everywhere('Sky watchers').getAttribute('aria-checked'), 'true');
  assert.equal(await everywhere('Night Sky').getAttribute('aria-checked'), 'false');
  // One with entries of a wrong shape shows what of it can be shown.
  await packs.getByText('1 in Astrophotography').waitFor();
  // A deleted one is not offered; one of a room that was left can be given up.
  assert.equal(await packs.getByRole('switch').count(), 4);
  await packs.getByText('You are not in its room any more.').waitFor();
  assert.equal((await asked(page, 'room.getStates')).length, 1);

  await everywhere('Night Sky').click();
  await everywhere('Sky watchers').click();
  await everywhere('A pack of another room').click();
  await eventually(() => held(page, FAVORITES), {
    rooms: {
      '!astro:harbor.example': {},
      '!left:harbor.example': {},
      '!sky:harbor.example': { '': {} },
    },
  });
  // It stays to be put back, until the page is left.
  assert.equal(await everywhere('A pack of another room').getAttribute('aria-checked'), 'false');
  await inWorld(page, `world.refuse('account.setData', 'The homeserver is away')`);
  await everywhere('Sky watchers').click();
  await packs.getByText('The homeserver is away').waitFor();
  assert.equal(await everywhere('Sky watchers').getAttribute('aria-checked'), 'false');
  await packs.getByRole('button', { name: 'Pictures of Sky watchers' }).click();
  await packs.getByTitle(':comet:').waitFor();
  await done();
});

check("Emojis: one's own pack is changed as a whole", async (view) => {
  const at = await open(view, { at: 'settings=emojis' });
  const { page, settings, row, heading, done } = at;
  await row('ownPack').getByText('8 emojis and stickers').waitFor();
  await row('ownPack').getByRole('button', { name: 'Edit your own pack' }).click();
  await heading('Your Own Pack').waitFor();
  const save = settings.getByRole('button', { name: 'Save', exact: true });
  const rename = async (from, to) => {
    const button = settings.getByRole('button', { name: `Name and details of ${from}` });
    if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    await settings.getByRole('textbox', { name: `Name of ${from}` }).fill(to);
  };
  assert.equal(await save.count(), 0);
  // Twice, and it has the last name without a number.
  await rename('cat', 'kit');
  await rename('kit', 'my kitty');
  await settings.getByText(':my-kitty:').waitFor();
  await rename('tea', 'music');
  await settings.getByText('Two pictures have this name.').first().waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  assert.equal(await save.isDisabled(), true);
  await settings.getByRole('button', { name: 'Take music out' }).first().click();
  assert.equal(await save.isDisabled(), false);
  await settings.getByRole('textbox', { name: 'Name of the pack' }).fill('Things I like');
  assert.deepEqual(await asked(page, 'account.setData'), []);

  // Leaving loses nothing.
  await settings.getByRole('button', { name: 'Back to Emojis & Stickers' }).click();
  await row('ownPack').getByText('With changes that are not saved yet.').waitFor();
  await row('ownPack').getByRole('button', { name: 'Edit your own pack' }).click();
  // Another device adds one meanwhile: it stays.
  await inWorld(
    page,
    `const now = world.read(value, '${OWN_PACK}');
     world.write(value, '${OWN_PACK}', { ...now, images: { ...now.images, sun: { url: 'mxc://harbor.example/emoji-star' } } });`,
    MIKA
  );
  await inWorld(page, `world.refuse('account.setData', 'The homeserver is away')`);
  await save.click();
  await settings.getByText('The homeserver is away').waitFor();
  // What failed is not said of what is changed after it.
  await settings.getByRole('textbox', { name: 'Credits' }).fill('Drawn by me');
  await settings.getByText('The homeserver is away').waitFor({ state: 'detached' });
  await inWorld(
    page,
    `world.backend.handle('account.setData', ({ type, content }, id = value) => { world.write(id, type, content); return null; })`,
    MIKA
  );
  await save.click();
  await save.waitFor({ state: 'detached' });
  const pack = await held(page, OWN_PACK);
  assert.deepEqual(pack.pack, { display_name: 'Things I like', attribution: 'Drawn by me' });
  assert.deepEqual(Object.keys(pack.images).sort(), [
    'blossom',
    'camera',
    'matcha',
    'moonlight',
    'music',
    'my-kitty',
    'sprout',
    'sun',
  ]);
  await done();
});

check('Emojis: pictures are added, and one that fails can be tried again', async (view) => {
  const at = await open(view, { at: 'settings=emojis' });
  const { page, settings, row, heading, done } = at;
  await inWorld(page, `world.refuse('media.upload', 'The homeserver is away')`);
  await chooseFiles(page, row('ownPack').getByRole('button', { name: 'Add pictures' }), [
    { name: 'cat.png', mimeType: 'image/png', buffer: readFileSync(FIXTURE) },
  ]);
  // It goes on on the pack's own page.
  await heading('Your Own Pack').waitFor();
  await settings.getByText('The homeserver is away').waitFor();
  const save = settings.getByRole('button', { name: 'Save', exact: true });
  assert.equal(await save.isDisabled(), true);
  await inWorld(
    page,
    `world.backend.handle('media.upload', () => ({ url: 'mxc://harbor.example/emoji-star' }))`
  );
  await settings.getByRole('button', { name: 'Try cat.png again' }).click();
  await settings.getByText(':cat-2:').waitFor();
  await save.click();
  await save.waitFor({ state: 'detached' });
  const { images } = await held(page, OWN_PACK);
  assert.equal(images['cat-2'].url, 'mxc://harbor.example/emoji-star');
  assert.equal(Object.keys(images).length, 9);

  await settings.getByRole('button', { name: 'Empty your pack…' }).click();
  const question = page.getByTestId('settings-question');
  await question.getByRole('button', { name: 'Empty your pack' }).click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(await held(page, OWN_PACK), {});
  await settings.getByText('No pictures yet').waitFor();
  await done();
});

// What holds on every page.

[
  ['notifications', 'settings=notifications', ''],
  ['account', 'settings=account', ''],
  ['privacy', 'settings=privacy', ''],
  ['devices', 'settings=devices', ''],
  ['emojis', 'settings=emojis', ''],
  ['own-pack', 'settings=ownPack', ''],
].forEach(([name, at, query]) => checkPage(name, at, query));

await run();
