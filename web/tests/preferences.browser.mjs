// The settings: their frame (address, menu, search, Back, Escape, focus) and
// every setting on their pages, by what the user sees and what is kept or
// asked, in a wide window, on a tablet and on a phone.
//
// PREFERENCES_ONLY runs the checks whose name has it, or one of several with
// "|" between them; PREFERENCES_SHOTS is a directory to leave a picture of
// every page in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { preferencesSuite } from './support/preferencesSuite.mjs';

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
  origin,
  run,
  shoot,
  unevenButtons,
} = await preferencesSuite('PREFERENCES');

// The frame.

check('the room under the settings stays as it was', async (view) => {
  const { page, settings, address, done } = await open(view);
  const scroll = page.getByTestId('room-scroll');
  await scroll.evaluate((element) => {
    element.scrollTop = 700;
    element.dataset.same = 'yes';
  });
  await page.getByLabel('Message').fill('half a sentence');
  // A phone's rail is not beside a room: there the settings are a link's.
  if (view === 'phone') {
    await page.evaluate((to) => {
      window.location.hash = to;
    }, `${ROOM}?settings=menu`);
  } else await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await settings.waitFor();
  assert.match(await address(), /settings=menu/);
  assert.equal(await page.evaluate(() => window.preferences.covered()), true);
  assert.equal(await scroll.isVisible(), false);
  // No key goes to what is under them.
  await page.keyboard.type('x');
  await page.goBack();
  await settings.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.preferences.covered()), false);
  assert.equal(await scroll.evaluate((element) => element.scrollTop), 700);
  assert.equal(await scroll.getAttribute('data-same'), 'yes');
  assert.equal(await page.getByLabel('Message').inputValue(), 'half a sentence');
  assert.equal(await address(), '');
  await done();
});

check(
  'Escape and the cross leave, and the focus comes back',
  async (view) => {
    const { page, settings, address, done } = await open(view);
    const gear = page.getByRole('button', { name: 'Settings', exact: true });
    for (const leave of [
      () => page.keyboard.press('Escape'),
      () => settings.getByRole('button', { name: 'Close settings' }).click(),
      () => gear.click(),
    ]) {
      await gear.focus();
      await page.keyboard.press('Enter');
      await settings.waitFor();
      await settings.getByRole('button', { name: 'Media', exact: true }).click();
      await eventually(address, 'settings=media');
      await leave();
      await settings.waitFor({ state: 'detached' });
      assert.equal(await address(), '');
      await eventually(
        () => page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        'Settings',
        'the focus is back on the gear'
      );
    }
    await done();
  },
  ['wide', 'tablet']
);

check(
  'Back leaves from any page chosen in the menu',
  async (view) => {
    const { page, settings, heading, done } = await open(view);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    for (const name of ['Appearance', 'Messages', 'Media']) {
      await settings.getByRole('button', { name, exact: true }).click();
      await heading(name).waitFor();
    }
    await page.goBack();
    await settings.waitFor({ state: 'detached' });
    await done();
  },
  ['wide', 'tablet']
);

check(
  'on a phone Back goes from a page to the menu and from there out',
  async (view) => {
    const { page, settings, heading, address, done } = await open(view);
    await page.evaluate(() => {
      document.querySelector('[aria-label="Settings"]').click();
    });
    const media = settings.getByRole('button', { name: 'Media', exact: true });
    await media.click();
    await heading('Media').waitFor();
    await eventually(() => page.evaluate(() => document.activeElement?.textContent), 'Media');
    await settings.getByRole('button', { name: 'All settings' }).click();
    await eventually(address, 'settings=menu');
    await media.click();
    await eventually(address, 'settings=media');
    await page.goBack();
    await eventually(address, 'settings=menu');
    await page.goBack();
    await settings.waitFor({ state: 'detached' });
    await done();
  },
  ['phone']
);

check('a page opened by its address alone can be left', async (view) => {
  const { page, settings, heading, address, phone, done } = await open(view, {
    at: 'thread=$t1&settings=appearance&settingsAt=zoom',
  });
  await heading('Appearance').waitFor();
  if (phone) {
    await settings.getByRole('button', { name: 'All settings' }).click();
    await settings.getByRole('button', { name: 'Close settings' }).click();
  } else await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  assert.equal(await address(), 'thread=%24t1');
  await done();
});

check('a reload stays on the page', async (view) => {
  const { page, settings, heading, done } = await open(view, { at: 'settings=messages' });
  await heading('Messages').waitFor();
  await page.reload();
  await heading('Messages').waitFor();
  assert.equal(await settings.count(), 1);
  await done();
});

check('a link offers the way back, to where the page was', async (view) => {
  const { page, settings, heading, address, row, done } = await open(view, {
    at: 'settings=media',
  });
  await settings.getByRole('button', { name: /Fetch pictures as they arrive/ }).click();
  await heading('Storage').waitFor();
  await settings.getByRole('button', { name: 'Back to Media' }).click();
  await heading('Media').waitFor();
  await row('autoLoad').waitFor();
  assert.equal(await address(), 'settings=media');
  // The same with the link followed in another tab, where there is no page before it.
  await page.goto('about:blank');
  await page.goto(
    `${origin}/tests/preferences.html#${ROOM}?settings=storage&settingsFrom=settings%3Dmedia`
  );
  await settings.getByRole('button', { name: 'Back to Media' }).click();
  await heading('Media').waitFor();
  await done();
});

check(
  'the rail leads out of the settings',
  async (view) => {
    const { page, settings, done } = await open(view, { at: 'settings=media' });
    await page.getByRole('link', { name: 'Home' }).click();
    await settings.waitFor({ state: 'detached' });
    await done();
  },
  ['wide', 'tablet']
);

check('a setting is found by its words and marked on its page', async (view) => {
  const { page, settings, heading, row, address, phone, done } = await open(view, {
    at: 'settings=menu',
    query: 'host=desktop',
  });
  const find = settings.getByLabel('Find a setting');
  await find.fill('warn before');
  const results = settings.locator('[data-result]');
  await eventually(() => results.count(), 1);
  assert.match(await results.innerText(), /Ask before opening a link\s+Messages · Links/);
  await find.fill('proxy');
  await results.first().waitFor();
  await find.press('Enter');
  await heading('Desktop App').waitFor();
  await eventually(() => row('proxy').getAttribute('data-found'), 'true');
  await eventually(
    () =>
      row('proxy').evaluate((element) => {
        const box = element.getBoundingClientRect();
        return box.top > 0 && box.bottom < window.innerHeight;
      }),
    true,
    'the row is in view'
  );
  assert.match(await address(), /settingsAt=proxy/);
  if (!phone) {
    // Escape clears the words first, then leaves.
    await find.focus();
    await page.keyboard.press('Escape');
    assert.equal(await find.inputValue(), '');
    await find.fill('zzz');
    await settings.getByText('No setting is called that.').waitFor();
    await find.fill('size');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    assert.equal(
      await page.evaluate(
        () => document.activeElement === document.querySelectorAll('[data-result]')[1]
      ),
      true,
      'the arrows go through the results'
    );
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await eventually(() => find.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
  }
  await done();
});

check('Escape closes an open menu before it leaves', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=appearance' });
  await row('dates').getByRole('button').click();
  const menu = page.getByRole('menu', { name: 'Dates' });
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await settings.count(), 1);
  await done();
});

check('with several accounts the menu changes whose pages show', async (view) => {
  const { settings, address, done } = await open(view, { at: 'settings=menu' });
  const whose = settings.getByRole('radiogroup', { name: 'Settings of' });
  await whose.waitFor();
  assert.equal(await whose.getByRole('radio').count(), 3);
  // In the rail's order, starting with the account open in the app.
  assert.equal(
    await whose.getByRole('radio', { checked: true }).getAttribute('aria-label'),
    'Mika Arai, @mika:harbor.example'
  );
  assert.equal(await whose.getByRole('radio').first().getAttribute('aria-checked'), 'true');
  await whose.getByRole('radio', { name: /nightowl/ }).click();
  // Beside the menu a page shows, and has its name in the address.
  const at = view === 'phone' ? 'menu' : 'account';
  await eventually(
    address,
    `settings=${at}&settingsAccount=${encodeURIComponent('@nightowl:sky.example')}`
  );
  await settings
    .getByRole('navigation', { name: 'Settings' })
    .getByText('@nightowl:sky.example')
    .waitFor();
  await settings.getByRole('heading', { name: 'All accounts' }).waitFor();
  await done();
});

check('with one account nothing tells accounts apart', async (view) => {
  const { settings, done } = await open(view, { at: 'settings=menu', query: 'accounts=1' });
  await settings.getByRole('heading', { name: 'App', exact: true }).waitFor();
  assert.equal(await settings.getByRole('radio').count(), 0);
  assert.equal(await settings.getByText('All accounts').count(), 0);
  await done();
});

// Every setting: what is done, and what is kept then.

/** Chooses `name` in the menu a row's button opens. */
const pick = async ({ page, row }, id, name) => {
  await row(id).getByRole('button').first().click();
  await page.getByRole('menuitemradio', { name }).click();
  await page.getByRole('menu').waitFor({ state: 'detached' });
};
const radio =
  (id, name) =>
  ({ row }) =>
    row(id).getByRole('radio', { name, exact: true }).click();
const flip =
  (id) =>
  ({ row }) =>
    row(id).getByRole('switch').click();

const settingChecks = (name, at, query, steps, views) =>
  check(
    name,
    async (view) => {
      const at_ = await open(view, { at, query });
      for (const [what, act, wanted] of steps) {
        await act(at_);
        await eventually(
          async () => {
            const kept = await at_.kept();
            return Object.fromEntries(Object.keys(wanted).map((key) => [key, kept[key] ?? null]));
          },
          wanted,
          what
        );
      }
      await at_.done();
    },
    views
  );

settingChecks('Appearance', 'settings=appearance', '', [
  ['dark', radio('theme', 'Dark'), { useSystemTheme: false, themeId: 'dark-theme' }],
  ['light', radio('theme', 'Light'), { useSystemTheme: false, themeId: 'light-theme' }],
  ['system', radio('theme', 'System'), { useSystemTheme: true }],
  ['monochrome', flip('monochrome'), { monochromeMode: true }],
  ['compact', radio('layout', 'Compact'), { messageLayout: 1 }],
  ['modern', radio('layout', 'Modern'), { messageLayout: 0 }],
  [
    'more space',
    ({ row }) => row('spacing').getByRole('button', { name: /more/ }).click(),
    { messageSpacing: '500' },
  ],
  [
    'no more than that',
    ({ row }) => row('spacing').getByRole('button', { name: /more/ }).click({ force: true }),
    { messageSpacing: '500' },
  ],
  ['name colors', flip('nameColors'), { pictureNameColors: true }],
  ['24 hours', ({ row }) => row('clock').getByRole('radio').nth(1).click(), { hour24Clock: true }],
  [
    'dates',
    async (at) => {
      await at.row('dates').getByRole('button').first().click();
      await at.page.getByRole('menuitemradio').nth(4).click();
    },
    { dateFormatString: 'YYYY-MM-DD' },
  ],
  [
    'a pattern of one’s own',
    async (at) => {
      await pick(at, 'dates', 'Your own pattern');
      const field = at.row('dates').getByRole('textbox', { name: 'Your own pattern' });
      assert.equal(await field.inputValue(), 'YYYY-MM-DD');
      await field.fill('[day] D');
      await at
        .row('dates')
        .getByText(/^Shows as day \d+$/)
        .waitFor();
      await at.row('dates').getByRole('button', { name: 'Save' }).click();
    },
    { dateFormatString: '[day] D' },
  ],
  [
    'a time zone',
    async (at) => {
      await at.row('timeZone').getByRole('button').click();
      await at.page.getByRole('textbox', { name: 'City or offset' }).fill('kathm');
      await at.page.getByRole('menuitemradio', { name: /Kathmandu/ }).click();
      await at.row('timeZone').getByText('UTC+05:45').waitFor();
    },
    { timeZone: 'Asia/Kathmandu' },
  ],
  ['the system’s zone again', (at) => pick(at, 'timeZone', /Same as the system/), { timeZone: '' }],
  [
    'smaller',
    ({ row }) => row('zoom').getByRole('button', { name: /less/ }).click(),
    { pageZoom: 90 },
  ],
]);

settingChecks('Messages', 'settings=messages', 'host=desktop', [
  ['Enter breaks the line', radio('enterKey', 'Starts a new line'), { enterForNewline: true }],
  ['Enter sends', radio('enterKey', 'Sends'), { enterForNewline: false }],
  ['Markdown', flip('markdown'), { isMarkdown: false }],
  ['joins', flip('joins'), { hideMembershipEvents: true }],
  ['profiles', flip('profileChanges'), { hideNickAvatarEvents: false }],
  ['deleted', flip('deleted'), { showRedactedContent: true }],
  ['previews', flip('previews'), { urlPreview: false }],
  ['ask before links', flip('askLinks'), { confirmExternalLinks: false }],
]);

settingChecks('Media', 'settings=media', '', [
  [
    'never load',
    radio('autoLoad', 'Never'),
    { mediaAutoLoad: 'never', mediaAutoLoadDecided: true },
  ],
  ['thumbnails', flip('thumbnails'), { timelineImageThumbnails: false }],
  ['fill the frame', radio('fit', 'Fill the frame'), { shrinkTimelineImages: false }],
  [
    'several lines',
    radio('grouped', 'Several lines'),
    { compactImageAttachmentMessages: true, wrapCompactImageAttachmentMessages: true },
  ],
  ['apart', radio('grouped', 'Apart'), { compactImageAttachmentMessages: false }],
  [
    'one line',
    radio('grouped', 'One line'),
    { compactImageAttachmentMessages: true, wrapCompactImageAttachmentMessages: false },
  ],
]);
settingChecks(
  'Media under a pointer',
  'settings=media',
  '',
  [['swap the fit', flip('fitHover'), { hoverSwapTimelineImageFit: false }]],
  ['wide']
);

check('shrinking large pictures', async (view) => {
  const at = await open(view, { at: 'settings=media' });
  const { row, settings, kept, done } = at;
  const compression = async () => (await kept()).imageCompression;
  await row('compressQuality').getByRole('radio', { name: 'Smaller' }).click();
  await row('compressKinds').getByRole('button', { name: 'Change the sizes' }).click();
  await row('compressKinds')
    .getByRole('button', { name: /^Photos/ })
    .click();
  await at.page.getByRole('menuitemradio', { name: 'Always from 8 MB' }).click();
  await row('compressHuge').getByRole('switch').click();
  await eventually(async () => {
    const { quality, resolutionRedFlag, categories } = await compression();
    return [quality, resolutionRedFlag, categories.lossy];
  }, ['smaller', false, { enabled: true, askAboveMib: 8, autoAboveMib: 8 }]);
  await settings.getByRole('button', { name: 'Reset quality and sizes' }).click();
  await eventually(async () => {
    const { quality, resolutionRedFlag, categories } = await compression();
    return [quality, resolutionRedFlag, categories.lossy];
  }, ['balanced', true, { enabled: true, askAboveMib: 4, autoAboveMib: null }]);
  assert.equal(await settings.getByRole('button', { name: 'Reset quality and sizes' }).count(), 0);
  await row('compress').getByRole('switch').click();
  await row('compressQuality').waitFor({ state: 'detached' });
  assert.equal((await compression()).enabled, false);
  await done();
});

check(
  'numbers of one’s own from before stay a choice',
  async (view) => {
    const at = await open(view);
    await at.page.evaluate(() => {
      const now = window.preferences.settings();
      const { categories } = now.imageCompression;
      const lossy = { enabled: true, askAboveMib: 5, autoAboveMib: 12 };
      localStorage.setItem(
        'settings',
        JSON.stringify({
          ...now,
          pageZoom: 95,
          imageCompression: { ...now.imageCompression, categories: { ...categories, lossy } },
        })
      );
    });
    await at.page.reload();
    await at.page.goto(
      `${origin}/tests/preferences.html#${ROOM}?settings=media&settingsAt=compressKinds`
    );
    await at.row('compressKinds').getByRole('button', { name: 'Change the sizes' }).click();
    await at
      .row('compressKinds')
      .getByRole('button', { name: 'Photos: Ask from 5 MB, always from 12 MB' })
      .waitFor();
    await at.done();
  },
  ['wide']
);

const desktopApp = (page) =>
  page.evaluate(() => ({
    settings: window.desktopApp.settings,
    tabs: window.desktopApp.tabs,
    calls: window.desktopApp.calls.map((call) => call.name),
  }));

check('the desktop app’s own settings', async (view) => {
  const at = await open(view, { at: 'settings=app', query: 'host=desktop' });
  const { page, settings, row, kept, done } = at;
  await flip('tray')(at);
  await eventually(async () => (await desktopApp(page)).settings.closeToTrayEnabled, false);
  await flip('noCalls')(at);
  await eventually(async () => (await desktopApp(page)).settings.callsDisabled, true);

  await row('browserTabs').getByRole('button').click();
  await eventually(async () => (await desktopApp(page)).calls.includes('browser_tabs_open'), true);
  await settings.getByText('Over HTTPS, on port 43917.', { exact: false }).waitFor();
  await settings.getByRole('button', { name: /^Sign out all tabs/ }).click();
  await eventually(async () => (await desktopApp(page)).tabs.enabled, false);
  await settings.getByText('Browser tabs are on').waitFor({ state: 'detached' });

  // The proxy: nothing is kept until there is an address, and it needs a restart.
  await row('proxy').getByRole('radio', { name: 'Use one' }).click();
  const field = row('proxy').getByRole('textbox', { name: 'Address of the proxy' });
  await field.fill('nonsense');
  await page.evaluate(() => {
    window.desktopApp.failing.set_proxy_url = 'That is no address of a proxy.';
  });
  await row('proxy').getByRole('button', { name: 'Save' }).click();
  await row('proxy').getByRole('alert').getByText('That is no address of a proxy.').waitFor();
  assert.equal(await field.inputValue(), 'nonsense');
  assert.equal((await desktopApp(page)).settings.proxyUrl, null);
  await page.evaluate(() => {
    window.desktopApp.failing = {};
  });
  await field.fill('socks5h://127.0.0.1:9050');
  await field.press('Enter');
  await eventually(
    async () => (await desktopApp(page)).settings.proxyUrl,
    'socks5h://127.0.0.1:9050'
  );
  await settings.getByRole('button', { name: 'Restart now' }).click();
  await eventually(async () => (await desktopApp(page)).calls.includes('restart_app'), true);
  await row('proxy').getByRole('radio', { name: 'None' }).click();
  await eventually(async () => (await desktopApp(page)).settings.proxyUrl, null);
  await settings.getByRole('button', { name: 'Restart now' }).waitFor({ state: 'detached' });

  // This is one of its browser tabs, where a download is the browser's.
  await row('askWhere').getByText('As your browser does').waitFor();
  await pick(at, 'uniqueNames', /Every file/);
  await eventually(async () => {
    const { downloadFilenameSuffix } = await kept();
    return downloadFilenameSuffix;
  }, 'all');
  await done();
});

check('the desktop app’s window asks where to save, or does not', async (view) => {
  const at = await open(view, { at: 'settings=app', query: 'app=desktop' });
  const { row, kept, done } = at;
  await flip('askWhere')(at);
  await row('askWhere').getByText('They go to your downloads folder.').waitFor();
  await eventually(async () => (await kept()).downloadSaveMode, 'default');
  await done();
});

check(
  'a change of the desktop app shows by itself',
  async (view) => {
    const { page, row, settings, done } = await open(view, {
      at: 'settings=app',
      query: 'host=desktop',
    });
    const tray = row('tray').getByRole('switch');
    await eventually(() => tray.getAttribute('aria-checked'), 'true');
    await page.evaluate(() => {
      document.querySelector('[data-setting="tray"]').dataset.same = 'yes';
      window.desktopApp.change({ closeToTrayEnabled: false });
      window.desktopApp.changeTabs({
        listening: false,
        problem: 'Port 43917 is taken.',
        https: 'declined',
      });
    });
    await eventually(() => tray.getAttribute('aria-checked'), 'false');
    assert.equal(await row('tray').getAttribute('data-same'), 'yes');
    await settings.getByText('Port 43917 is taken.').waitFor();
    await settings.getByRole('button', { name: 'Turn on HTTPS' }).click();
    await eventually(async () => (await desktopApp(page)).tabs.https, 'on');
    await done();
  },
  ['wide']
);

check(
  'a browser signs out of its Dirac server',
  async (view) => {
    const { page, settings, heading, row, done } = await open(view, {
      at: 'settings=app',
      query: 'host=server',
    });
    await heading('This Browser').waitFor();
    assert.equal(await settings.getByText('Browser tabs').count(), 0);
    const posted = page.waitForRequest((request) => request.url().endsWith('/_dirac/signout'));
    await page.route('**/_dirac/signout', (route) => route.fulfill({ status: 204 }));
    await row('signOutServer').getByRole('button', { name: 'Sign out' }).click();
    assert.equal((await posted).method(), 'POST');
    await done();
  },
  ['wide', 'phone']
);

check(
  'Android offers Wi-Fi only, and nothing of the desktop',
  async (view) => {
    const at = await open(view, { at: 'settings=media', query: 'app=android' });
    await radio('autoLoad', 'On Wi-Fi')(at);
    await eventually(async () => (await at.kept()).mediaAutoLoad, 'unmetered');
    await at.done();
    const menu = await open(view, { at: 'settings=menu', query: 'app=android' });
    await menu.settings.getByRole('button', { name: 'Android App' }).waitFor();
    await menu.settings.getByLabel('Find a setting').fill('tray');
    await menu.settings.getByText('No setting is called that.').waitFor();
    await menu.done();
  },
  ['phone']
);

// One account's pages. `world` is what the accounts' homeservers hold.

const MIKA = '@mika:harbor.example';
const OWL = '@nightowl:sky.example';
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
    await settings.getByText('Turn them on in Windows Settings', { exact: false }).waitFor();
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
  await picture.getByRole('button', { name: 'Remove the picture of Mika Arai' }).click();
  await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 3);
  await picture.getByRole('button', { name: /^Remove/ }).waitFor({ state: 'detached' });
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
  await banner.locator('[data-banner]').waitFor();
  await eventually(
    () =>
      banner
        .locator('[data-banner]')
        .evaluate((image) => [image.naturalWidth, image.naturalHeight]),
    [768, 256]
  );
  await banner.getByRole('button', { name: 'Remove the banner of Mika Arai' }).click();
  await banner.locator('[data-banner]').waitFor({ state: 'detached' });
  assert.deepEqual((await profileCalls(page)).at(-1), ['DELETE', UNSTABLE, undefined]);
  await done();
});

check('Account: a moving banner is not cut, and is kept under every name it has', async (view) => {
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
  await banner.locator('[data-banner]').waitFor();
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
  // There is nothing to choose of it.
  await box.getByRole('slider').waitFor({ state: 'detached' });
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

// Indexed Rooms, About, Developer Tools.

check('Indexed rooms: each says how far it goes, is fetched and forgotten', async (view) => {
  const at = await open(view, { at: 'settings=indexedRooms' });
  const { page, settings, done } = at;
  await settings
    .getByText(
      '18,204 messages back to 3 Mar 2024. Everything is in. 2 wait for a key, 1 had no key and were left out.'
    )
    .waitFor();
  await settings.getByText(/^1 message back to .* Only what this device has seen\.$/).waitFor();
  const all = settings.getByRole('switch', { name: 'Fetch all messages of Finn' });
  assert.equal(await all.getAttribute('aria-checked'), 'false');
  await all.click();
  await settings.getByText(/Fetching older ones\.$/).waitFor();
  await settings.getByRole('button', { name: 'Index another room' }).click();
  await page.getByRole('textbox', { name: 'Find a room' }).fill('astro');
  await page.keyboard.press('Enter');
  await settings.getByRole('switch', { name: 'Fetch all messages of Astrophotography' }).waitFor();
  await settings.getByRole('button', { name: 'Delete the index of Film Club' }).click();
  const question = page.getByTestId('settings-question');
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await settings.getByText('Film Club').waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'search.pickRoom'), [
    { roomId: '!finn:harbor.example', picked: true },
    { roomId: '!astro:harbor.example', picked: true },
  ]);
  assert.deepEqual(await asked(page, 'search.forgetRoom'), [{ roomId: '!film:harbor.example' }]);
  await done();
});

check('Indexed rooms: with the index off the page leads to its switch', async (view) => {
  const at = await open(view, {
    at: `settings=indexedRooms&settingsAccount=${encodeURIComponent(OWL)}`,
  });
  const { page, settings, heading, done } = at;
  // What is indexed can still be seen and deleted, but nothing is added to it.
  await inWorld(page, `world.indexed('!owls:sky.example', { messages: 7 }, value)`, OWL);
  await settings.getByText('!owls:sky.example').waitFor();
  assert.equal(await settings.getByRole('switch').isDisabled(), true);
  assert.equal(await settings.getByRole('button', { name: 'Index another room' }).count(), 0);
  await settings.getByRole('button', { name: 'Delete the index of !owls:sky.example' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await settings.getByText('!owls:sky.example').waitFor({ state: 'detached' });
  await settings.getByRole('button', { name: /The search index is off/ }).click();
  await heading('Storage').waitFor();
  await done();
});

check('Storage: an index that cannot be read is made again once asked', async (view) => {
  const { page, row, settings, done } = await open(view, { at: 'settings=storage' });
  const again = settings.getByText('Delete this index and make it again');
  // One that only did not open is kept.
  await inWorld(page, `world.index({ unavailable: 'failed' })`);
  await row('index').getByText('It is kept: reload Dirac', { exact: false }).waitFor();
  assert.equal(await again.count(), 0);
  await inWorld(page, `world.index({ unavailable: 'unreadable' })`);
  await again.waitFor();
  await row('index').getByRole('button', { name: 'Delete…' }).click();
  const question = page.getByTestId('settings-question');
  await question.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(await asked(page, 'search.reset'), []);
  await row('index').getByRole('button', { name: 'Delete…' }).click();
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await again.waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'search.reset'), [{ keepPicks: true }]);
  await done();
});

/** What the bar of "Used by Dirac" is made of. */
const usedParts = (row) => async () =>
  (await row('used').locator('[data-part]').allInnerTexts()).map((text) =>
    text.replace(/\s+/g, ' ').trim()
  );

check('Storage: what takes the space, by kind and by account', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=storage', query: 'host=desktop' });
  await eventually(usedParts(row), [
    'Pictures and stickers 1.2 GB',
    'Thumbnails 141 MB',
    'Other pictures and files 103 MB',
    'Messages and rooms 584 MB',
    'Search index 233 MB',
  ]);
  await row('used').getByText('2.2 GB', { exact: true }).waitFor();
  await row('clearCache').getByRole('button', { name: 'Clear the cache of' }).click();
  await page.getByText(`${MIKA} · 483 MB`).waitFor();
  await page.getByText(`${OWL} · 153 MB`).waitFor();
  await page.keyboard.press('Escape');
  await row('index').getByText('indexed · 225 MB', { exact: false }).waitFor();
  // Nothing is written of an index that is not there.
  await row('index').getByText('No index', { exact: true }).waitFor();
  assert.equal((await asked(page, 'storage.use')).length, 1);
  await row('index').getByRole('switch', { name: 'Mika Arai' }).click();
  await eventually(async () => (await usedParts(row)()).at(-1), 'Search index 7.6 MB');
  await done();
});

check('Storage: sizes that nothing tells are not shown', async (view) => {
  const { page, row, settings, heading, done } = await open(view, {
    at: 'settings=appearance',
    query: 'host=server',
  });
  await inWorld(page, `world.refuse('storage.use', 'unknown command')`);
  await page.evaluate(() => {
    window.location.hash = window.location.hash.replace('appearance', 'storage');
  });
  await heading('Storage').waitFor();
  await eventually(usedParts(row), ['Pictures and stickers 1.2 GB', 'Thumbnails 141 MB']);
  await row('clearCache').getByRole('button', { name: 'Clear the cache of' }).click();
  await page.getByText(OWL, { exact: true }).waitFor();
  assert.equal(await settings.getByText('unknown command').count(), 0);
  await done();
});

check('Storage: a browser tells only the whole', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=storage' });
  await row('used')
    .getByText(/^(less than 0\.1|[\d.]+) [MG]B$/)
    .waitFor();
  assert.deepEqual(await usedParts(row)(), []);
  assert.deepEqual(await asked(page, 'storage.use'), []);
  await done();
});

check('Storage: a change of fetching goes onto what the app has then', async (view) => {
  const { page, settings, done } = await open(view, {
    at: 'settings=storage',
    query: 'host=server',
  });
  const kept_ = () => page.evaluate(() => window.preferences.prefetch().settings);
  const large = settings.getByRole('switch', { name: 'Large public rooms too' });
  await large.waitFor();
  const before = await kept_();
  // Another window of the app has just changed something else.
  await page.evaluate(() => {
    window.preferences.prefetch().settings.pictureLimit = 12_345_678;
  });
  await large.click();
  await eventually(kept_, {
    ...before,
    pictureLimit: 12_345_678,
    largePublicRooms: !before.largePublicRooms,
  });
  await done();
});

check(
  'Storage: what is fetched meanwhile shows by itself',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: 'settings=storage',
      query: 'host=server',
    });
    await settings.getByRole('switch', { name: 'Large public rooms too' }).waitFor();
    const asks = (await asked(page, 'prefetch.state')).length;
    await page.evaluate(() => {
      window.preferences.prefetch().paused = { t: 'battery' };
    });
    await settings.getByText('Waiting for the battery to charge.').waitFor({ timeout: 15_000 });
    assert.equal((await asked(page, 'prefetch.state')).length, asks + 1);
    await done();
  },
  ['wide']
);

check('Appearance: a date pattern set elsewhere shows as one of its own', async (view) => {
  const { page, settings, row, done } = await open(view, { at: 'settings=appearance' });
  await row('dates')
    .getByRole('button', { name: /^Dates/ })
    .waitFor();
  await page.evaluate(() => {
    const kept = { ...window.preferences.settings(), dateFormatString: 'YYYY [and] M' };
    localStorage.setItem('settings', JSON.stringify(kept));
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'settings',
        newValue: JSON.stringify(kept),
        storageArea: localStorage,
      })
    );
  });
  const field = settings.getByRole('textbox', { name: 'Your own pattern' });
  await field.waitFor();
  assert.equal(await field.inputValue(), 'YYYY [and] M');
  await done();
});

check('About: the developer tools come and go with their switch', async (view) => {
  const at = await open(view, { at: 'settings=about' });
  const { page, settings, heading, kept, done } = at;
  await settings.getByText(/^Version \d/).waitFor();
  await settings.getByRole('link', { name: 'Cinny' }).waitFor();
  const entry = page.getByRole('navigation', { name: 'Settings' }).getByText('Developer Tools');
  assert.equal(await entry.count(), 0);
  await settings.getByRole('switch', { name: 'Developer tools' }).click();
  await eventually(async () => (await kept()).developerTools, true);
  if (view === 'phone') await settings.getByRole('button', { name: 'All settings' }).click();
  await entry.click();
  await heading('Developer Tools').waitFor();
  await done();
});

check('About: the version installed, its updates, and the pages it leads to', async (view) => {
  const at = await open(view, { at: 'settings=about', query: 'host=desktop' });
  const { page, settings, row, done } = at;
  await settings.getByText(/^Version 9\.8\.7(, [0-9a-f]{7})?$/).waitFor();
  await row('updates').getByRole('button', { name: 'Check for Updates' }).click();
  await eventually(
    () => page.evaluate(() => window.desktopApp.calls.map((call) => call.name).at(-1)),
    'updates_choose'
  );
  await page.evaluate(() =>
    window.desktopApp.tell('updates-changed', {
      label: 'Open Example Store',
      enabled: true,
      byStore: 'Example Store',
    })
  );
  await row('updates').getByText('They come from the Example Store.').waitFor();
  // The app opens a page of the web outside, and asks first.
  const opened = [];
  await page.exposeFunction('noteOpened', (url) => opened.push(url));
  await page.evaluate(() => {
    window.open = (url) => {
      window.noteOpened(String(url));
      return null;
    };
  });
  await settings.getByRole('button', { name: 'Privacy policy' }).click();
  await settings.getByRole('button', { name: 'Terms of use' }).click();
  await eventually(
    () => opened,
    ['https://dirac.chat/privacy.html', 'https://app.dirac.chat/terms.html']
  );
  await done();
});

check(
  'About: an app that its system updates offers nothing to update',
  async (view) => {
    const { page, settings, row, done } = await open(view, { query: 'host=desktop' });
    await page.evaluate((to) => {
      window.desktopApp.updates = null;
      window.location.hash = to;
    }, `${ROOM}?settings=about`);
    await settings.getByRole('switch', { name: 'Developer tools' }).waitFor();
    await eventually(
      () =>
        page.evaluate(() => window.desktopApp.calls.some((call) => call.name === 'updates_item')),
      true
    );
    assert.equal(await row('updates').count(), 0);
    await done();
  },
  ['wide']
);

const DEVELOPER = { settings: { developerTools: true } };

check('Developer tools: account data is read, changed and added', async (view) => {
  const at = await open(view, { at: 'settings=developer', stored: DEVELOPER });
  const { page, row, settings, kept, done } = at;
  await settings.getByRole('switch', { name: 'Show hidden events' }).click();
  await eventually(async () => (await kept()).showHiddenEvents, true);
  await settings
    .getByRole('textbox', { name: 'Find account data by its type' })
    .fill('emote_ROOMS');
  await row('accountData').getByRole('button', { name: 'im.ponies.emote_rooms' }).click();
  const json = page.getByTestId('json-dialog');
  const content = json.getByRole('textbox', { name: 'Content' });
  assert.deepEqual(Object.keys(JSON.parse(await content.inputValue())), ['rooms']);
  // The keys of a field for code.
  await content.fill('');
  await content.press('{');
  await content.press('Enter');
  assert.equal(await content.inputValue(), '{\n  ');
  await content.press('Tab');
  await content.pressSequentially('"rooms": [');
  await content.press('Enter');
  await content.press('Shift+Tab');
  assert.equal(await content.inputValue(), '{\n    "rooms": [\n    ');
  await content.press('Control+z');
  assert.equal(await content.inputValue(), '{\n    "rooms": [\n      ');
  await content.fill('{ "rooms": , "mine": 1 }');
  await json.getByRole('button', { name: 'Save' }).click();
  await json.getByRole('alert').waitFor();
  // Where it went wrong.
  assert.equal(await content.evaluate((field) => field.selectionStart), 11);
  assert.equal(await content.evaluate((field) => field === document.activeElement), true);
  assert.deepEqual(await asked(page, 'account.setData'), []);
  await content.fill('{ "rooms": {}, "mine": 1 }');
  await json.getByRole('button', { name: 'Save' }).click();
  await json.waitFor({ state: 'detached' });
  assert.deepEqual(await held(page, 'im.ponies.emote_rooms'), { rooms: {}, mine: 1 });
  await settings.getByRole('button', { name: 'Add account data' }).click();
  await json.getByRole('button', { name: 'Save' }).click();
  await json.getByText('It needs a type.').waitFor();
  await json.getByRole('textbox', { name: 'Type' }).fill('org.example.new');
  await json.getByRole('button', { name: 'Save' }).click();
  await json.waitFor({ state: 'detached' });
  assert.deepEqual(await held(page, 'org.example.new'), {});
  // What encryption keeps there is not overwritten at the first press.
  await settings.getByRole('button', { name: 'Add account data' }).click();
  await json.getByRole('textbox', { name: 'Type' }).fill('m.secret_storage.default_key');
  await json.getByRole('button', { name: 'Save' }).click();
  await json.getByText('can lock you out of your encrypted messages', { exact: false }).waitFor();
  assert.equal(await held(page, 'm.secret_storage.default_key'), null);
  await json.getByRole('button', { name: 'Overwrite' }).click();
  await json.waitFor({ state: 'detached' });
  assert.deepEqual(await held(page, 'm.secret_storage.default_key'), {});
  // The whole index goes from its page.
  await page.evaluate(() => {
    window.location.hash = window.location.hash.replace(
      'settings=developer',
      'settings=indexedRooms'
    );
  });
  await settings.getByRole('button', { name: 'Make the whole index again' }).waitFor();
  await settings.getByRole('button', { name: 'Delete the whole index' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await settings.getByText('None yet').waitFor();
  assert.deepEqual(await asked(page, 'search.reset'), [{ keepPicks: false }]);
  await done();
});

check('Developer tools: the token and the diagnostics are copied', async (view) => {
  const at = await open(view, {
    at: 'settings=developer',
    stored: DEVELOPER,
    before: () => {
      window.copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => window.copied.push(text) },
      });
    },
  });
  const { page, row, done } = at;
  // Where the page keeps what its worker loads pictures with.
  const copy = row('token').getByRole('button', { name: 'Copy the access token' });
  await copy.click();
  await row('token').getByText('The active session is unavailable.').waitFor();
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const opening = indexedDB.open('dirac-sw');
        opening.onupgradeneeded = () => opening.result.createObjectStore('media_sessions');
        opening.onsuccess = () => {
          const kept = opening.result.transaction('media_sessions', 'readwrite');
          kept.objectStore('media_sessions').put({ accessToken: 'token-of-the-tests' }, 'slot-0');
          kept.oncomplete = () => {
            opening.result.close();
            resolve(undefined);
          };
        };
      })
  );
  await copy.click();
  await row('token').getByText('Copied').waitFor();
  await row('diagnostics').getByRole('button', { name: 'Copy the diagnostics' }).click();
  await eventually(() => page.evaluate(() => window.copied.length), 2);
  const [token, report] = await page.evaluate(() => window.copied);
  assert.equal(token, 'token-of-the-tests');
  assert.equal(JSON.parse(report).dirac, 'diagnostics');
  assert.equal((await asked(page, 'session.syncStalls')).length, 3);
  await done();
});

check('Developer tools: the app copies the token of the account that shows', async (view) => {
  const at = await open(view, {
    at: 'settings=developer',
    query: 'host=desktop',
    stored: DEVELOPER,
  });
  const { page, row, settings, done } = at;
  const tools = () => page.evaluate(() => window.desktopApp.tools);
  await eventually(tools, MIKA);
  const copy = row('token').getByRole('button', { name: 'Copy the access token' });
  await copy.click();
  await row('token').getByText('Copied').waitFor();
  await page.evaluate(() => {
    window.desktopApp.failing['plugin:dirac-host-tauri|copy_access_token'] = 'No keyring';
  });
  await copy.click();
  await row('token').getByText('No keyring').waitFor();
  assert.deepEqual(
    await page.evaluate(() =>
      window.desktopApp.calls
        .filter((call) => call.name.endsWith('copy_access_token'))
        .map((call) => call.args)
    ),
    [{ account: MIKA }, { account: MIKA }]
  );
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  await eventually(tools, null);
  await done();
});

check(
  'Developer tools: a Dirac server keeps the token to itself',
  async (view) => {
    const { row, done } = await open(view, {
      at: 'settings=developer',
      query: 'host=server',
      stored: DEVELOPER,
    });
    await row('diagnostics').waitFor();
    assert.equal(await row('token').count(), 0);
    await done();
  },
  ['wide']
);

check(
  'a window that passes a phone\u2019s width keeps the page and what is written on it',
  async (view) => {
    const { page, settings, heading, address, done } = await open(view, { at: 'settings=menu' });
    await heading('Account').waitFor();
    await eventually(address, 'settings=account');
    const name = settings.getByRole('textbox', { name: 'Display name' });
    await name.fill('Mika, not saved');
    const scroller = page.getByTestId('settings-page');
    const kept = await scroller.elementHandle();
    await page.setViewportSize({ width: 412, height: 892 });
    await settings.getByRole('button', { name: 'All settings' }).waitFor();
    assert.equal(await name.inputValue(), 'Mika, not saved');
    await page.setViewportSize({ width: 1440, height: 900 });
    await settings.getByRole('navigation', { name: 'Settings' }).waitFor();
    assert.equal(await name.inputValue(), 'Mika, not saved');
    assert.equal(await scroller.evaluate((now, before) => now === before, kept), true);
    await done();
  },
  ['wide']
);

check(
  'a swipe over the settings moves nothing under them',
  async (view) => {
    const { page, settings, done } = await open(view, { at: 'settings=appearance' });
    const under = page.getByTestId('client-content');
    const before = await under.evaluate((layer) => layer.style.transform);
    await settings.evaluate((area) => {
      const touch = (type, x) => {
        const at = new Touch({ identifier: 1, target: area, clientX: x, clientY: 300 });
        const touches = type === 'touchend' ? [] : [at];
        area.dispatchEvent(
          new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: [at] })
        );
      };
      touch('touchstart', 40);
      [80, 160, 260, 340].forEach((x) => touch('touchmove', x));
      touch('touchend', 340);
    });
    await page.waitForTimeout(400);
    assert.equal(await under.evaluate((layer) => layer.style.transform), before);
    await done();
  },
  ['phone']
);

// What holds on every page.

// The desktop app is never a phone's width: its window has a least size.
/** @type {[name: string, at: string, query: string, views?: string[]][]} */
const PAGES = [
  ['menu', 'settings=menu', ''],
  ['notifications', 'settings=notifications', ''],
  ['account', 'settings=account', ''],
  ['privacy', 'settings=privacy', ''],
  ['devices', 'settings=devices', ''],
  ['emojis', 'settings=emojis', ''],
  ['own-pack', 'settings=ownPack', ''],
  ['indexed-rooms', 'settings=indexedRooms', ''],
  ['about', 'settings=about', 'host=desktop'],
  ['developer', 'settings=developer', ''],
  ['appearance', 'settings=appearance', ''],
  ['messages', 'settings=messages', 'host=desktop'],
  ['media', 'settings=media', ''],
  ['desktop-app', 'settings=app', 'host=desktop', ['wide', 'tablet']],
  ['storage', 'settings=storage', 'host=server'],
  ['browser', 'settings=app', 'host=server'],
];
PAGES.forEach(([name, at, query, views]) => checkPage(name, at, query, views));

await run();
