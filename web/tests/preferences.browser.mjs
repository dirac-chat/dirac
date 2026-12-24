// The settings: their frame (address, menu, search, Back, Escape, focus) and
// every setting on their pages, by what the user sees and what is kept or
// asked, in a wide window, on a tablet and on a phone.
//
// PREFERENCES_ONLY runs the checks whose name has it, or one of several with
// "|" between them; PREFERENCES_SHOTS is a directory to leave a picture of
// every page in.
import assert from 'node:assert/strict';
import { MIKA, OWL, flip, pick, radio, preferencesSuite } from './support/preferencesSuite.mjs';
import { fingerOn, swipeAlong } from './support/touch.mjs';

const {
  ROOM,
  asked,
  check,
  checkPage,
  eventually,
  held,
  inWorld,
  open,
  origin,
  run,
  settingChecks,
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
  // Beside the menu a page shows at once, and the address names it.
  await eventually(address, view === 'phone' ? 'settings=menu' : 'settings=account');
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
  'what comes late in settings that were left does not open them again',
  async (view) => {
    const { page, settings, address, done } = await open(view);
    const gear = page.getByRole('button', { name: 'Settings', exact: true });
    const leaves = async (late) => {
      await gear.click();
      await eventually(address, 'settings=account');
      await late();
      await page.waitForTimeout(300);
      assert.equal(await address(), '');
      assert.equal(await settings.count(), 0);
    };
    // Named while the step back is on its way, and once it is taken: a page
    // that has just loaded names itself in the address.
    await leaves(() =>
      page.evaluate(() => {
        window.preferences.late.close();
        window.preferences.late.replace({ page: 'about' });
      })
    );
    await leaves(async () => {
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'detached' });
      await page.evaluate(() => window.preferences.late.replace({ page: 'about' }));
    });
    await done();
  },
  ['wide', 'tablet']
);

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

check('settings whose code does not arrive say so, and can be left', async (view) => {
  const { page, settings, address, done } = await open(view);
  const code = /\/SettingsPlace[^/]*\.js/;
  await page.route(code, (route) => route.abort());
  const go = () =>
    page.evaluate((to) => {
      window.location.hash = to;
    }, `${ROOM}?settings=media`);
  const said = settings.getByRole('alert').getByText("Settings couldn't be loaded");
  await go();
  await said.waitFor();
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await settings.waitFor({ state: 'detached' });
  assert.equal(await address(), '');
  await go();
  await said.waitFor();
  await page.unroute(code);
  await settings.getByRole('button', { name: 'Try again' }).click();
  await settings.getByRole('heading', { level: 1, name: 'Media' }).waitFor();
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

check('Appearance: the chosen theme keeps its ring under the pointer', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=appearance' });
  await row('theme').getByRole('radio', { name: 'Dark' }).click();
  const chosen = row('theme')
    .getByRole('radio', { name: 'Dark' })
    .and(page.locator('[aria-checked=true]'));
  const other = row('theme').getByRole('radio', { name: 'Light' });
  const ring = (radioButton) =>
    radioButton.evaluate((button) => getComputedStyle(button.firstElementChild).boxShadow);
  await page.mouse.move(2, 2);
  const away = await ring(chosen);
  assert.notEqual(away, await ring(other));
  await chosen.hover();
  assert.equal(await ring(chosen), away);
  await done();
});

// Every setting: what is done, and what is kept then.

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
  const signOut = settings.getByRole('button', { name: 'Sign out tabs…' });
  const question = page.getByTestId('settings-question');
  await signOut.click();
  assert.deepEqual(await unevenButtons(page), []);
  await question.getByRole('button', { name: 'Cancel' }).click();
  await question.waitFor({ state: 'detached' });
  assert.equal((await desktopApp(page)).tabs.enabled, true);
  await signOut.click();
  await question.getByRole('button', { name: 'Sign out', exact: true }).click();
  await eventually(async () => (await desktopApp(page)).tabs.enabled, false);
  await question.waitFor({ state: 'detached' });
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

check('what the desktop app refuses is said, and stays as it was', async (view) => {
  const at = await open(view, { at: 'settings=app', query: 'host=desktop' });
  const { page, settings, row, done } = at;
  const refuse = (command, why) =>
    page.evaluate(
      ([name, words]) => {
        window.desktopApp.failing = words ? { [name]: words } : {};
      },
      [command, why]
    );
  for (const [id, command] of [
    ['tray', 'set_close_to_tray_enabled'],
    ['noCalls', 'set_calls_disabled'],
  ]) {
    await refuse(command, 'The disk is full');
    await flip(id)(at);
    await row(id).getByRole('alert').getByText('The disk is full').waitFor();
    assert.equal(await row(id).getByRole('switch').getAttribute('aria-checked'), 'true');
  }
  await refuse('browser_tabs_open', 'Every port is taken.');
  await row('browserTabs').getByRole('button').click();
  await row('browserTabs').getByRole('alert').getByText('Every port is taken.').waitFor();
  await refuse();
  await row('proxy').getByRole('radio', { name: 'Use one' }).click();
  const field = row('proxy').getByRole('textbox', { name: 'Address of the proxy' });
  await field.fill('  http://127.0.0.1:8118 ');
  await field.press('Enter');
  await eventually(async () => (await desktopApp(page)).settings.proxyUrl, 'http://127.0.0.1:8118');
  await page.evaluate(() =>
    window.desktopApp.change({ traySupported: false, proxySupported: false })
  );
  await eventually(() => row('tray').getByRole('switch').isDisabled(), true);
  assert.equal(await row('tray').getByRole('switch').getAttribute('aria-checked'), 'false');
  await row('proxy').getByRole('radio').first().waitFor({ state: 'detached' });

  // A tab of the app lets go of it by itself: a form the browser sends.
  const posted = page.waitForRequest((request) => request.url().endsWith('/_dirac/signout'));
  await page.route('**/_dirac/signout', (route) => route.fulfill({ status: 204 }));
  await settings.getByRole('button', { name: 'Disconnect' }).click();
  assert.equal((await posted).method(), 'POST');
  await done();
});

check('the desktop app’s window asks where to save, or does not', async (view) => {
  const at = await open(view, { at: 'settings=app', query: 'app=desktop' });
  const { page, row, kept, done } = at;
  // A Mac's save dialog cannot be left out. WebKit says that it runs on one.
  if (await page.evaluate(() => /Mac OS X/.test(navigator.userAgent))) {
    await row('askWhere').getByText('Always').waitFor();
    assert.equal(await row('askWhere').getByRole('switch').count(), 0);
    await done();
    return;
  }
  await flip('askWhere')(at);
  await row('askWhere').getByText('They go to your downloads folder.').waitFor();
  assert.equal(await row('disconnect').count(), 0, 'there is no tab to disconnect');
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
  await all.press('Enter');
  await settings.getByText(/Fetching older ones\.$/).waitFor();
  assert.equal(await all.evaluate((one) => one === document.activeElement), true, 'its focus');
  const add = async (find) => {
    await settings.getByRole('button', { name: 'Index another room' }).click();
    await page.getByRole('textbox', { name: 'Find a room' }).fill(find);
  };
  // Neither a space nor a room without encryption is offered.
  await add('');
  const offered = (await page.getByRole('menuitemradio').allInnerTexts()).join();
  assert.match(offered, /Astrophotography/);
  assert.doesNotMatch(offered, /Night Sky|Film Club/);
  await inWorld(page, `world.refuse('search.pickRoom', 'the room timeline is not ready')`);
  await page.getByRole('textbox', { name: 'Find a room' }).fill('astro');
  await page.keyboard.press('Enter');
  await settings.getByRole('alert').getByText('the room timeline is not ready').waitFor();
  await inWorld(page, 'world.heal()');
  await add('astro');
  await page.keyboard.press('Enter');
  await settings.getByRole('switch', { name: 'Fetch all messages of Astrophotography' }).waitFor();
  await settings.getByRole('button', { name: 'Delete the index of Film Club' }).click();
  const question = page.getByTestId('settings-question');
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await settings.getByText('Film Club').waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'search.pickRoom'), [
    { roomId: '!finn:harbor.example', picked: true },
    { roomId: '!astro:harbor.example', picked: true },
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
  await inWorld(page, `world.index({ unavailable: 'newer' })`);
  await row('index')
    .getByText('A newer version of Dirac made this index.', { exact: false })
    .waitFor();
  await inWorld(page, `world.index({ unavailable: 'unreadable' })`);
  await again.waitFor();
  await row('index').getByRole('button', { name: 'Delete…' }).click();
  const question = page.getByTestId('settings-question');
  // The rooms chosen in it cannot be read either.
  await question.getByText('until you choose rooms again', { exact: false }).waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(await asked(page, 'search.reset'), []);
  await inWorld(page, `world.refuse('search.reset', 'the files could not be deleted')`);
  await row('index').getByRole('button', { name: 'Delete…' }).click();
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await question.getByRole('alert').getByText('the files could not be deleted').waitFor();
  await inWorld(page, 'world.heal()');
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await again.waitFor({ state: 'detached' });
  assert.deepEqual(await asked(page, 'search.reset'), [{ keepPicks: true }, { keepPicks: true }]);
  await done();
});

/** What the bar of "Used by Dirac" is made of. */
const usedParts = (row) => async () =>
  (await row('used').locator('[data-part]').allInnerTexts()).map((text) =>
    text.replace(/\s+/g, ' ').trim()
  );

check('Storage: an index that is not known yet is not shown as off', async (view) => {
  const { page, row, settings, done } = await open(view, { at: 'settings=appearance' });
  await inWorld(page, `world.backend.withhold('searchIndex')`);
  await page.evaluate(() => {
    window.location.hash = window.location.hash.replace('appearance', 'storage');
  });
  await row('index').getByText('Mika Arai').waitFor();
  assert.equal(await settings.getByText('No index', { exact: true }).count(), 0);
  assert.equal(await row('index').getByRole('switch').count(), 0);
  await done();
});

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

check('Storage: how much is fetched ahead, and how large', async (view) => {
  const at = await open(view, { at: 'settings=storage', query: 'host=server' });
  const { page, row, settings, done } = at;
  const now = () =>
    page.evaluate(() => JSON.parse(JSON.stringify(window.preferences.prefetch().settings)));
  const [MB, GB] = [1024 ** 2, 1024 ** 3];
  const choose = async (label, name) => {
    await settings.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
    await page.getByRole('menuitemradio', { name, exact: true }).click();
    await page.getByRole('menu').waitFor({ state: 'detached' });
  };
  let wanted = await now();
  /** @type {[() => Promise<void>, Record<string, unknown>][]} */
  const steps = [
    [() => choose('Storage for pictures', '5 GB'), { pictureStorage: 5 * GB }],
    [() => choose('Largest picture', '25 MB'), { pictureLimit: 25 * MB }],
    [() => choose('Largest picture', 'No limit'), { pictureLimit: undefined }],
    [
      () => choose('Network limit', '500 MB a day'),
      { networkLimit: 500 * MB, networkPeriod: 'day' },
    ],
    [() => choose('Network limit', 'No limit'), { networkLimit: undefined }],
    [
      () => choose('Network limit', '20 GB a month'),
      { networkLimit: 20 * GB, networkPeriod: 'month' },
    ],
    [() => row('prefetchVideos').getByRole('switch').click(), { videos: true }],
    [() => choose('Largest video', '50 MB'), { videoLimit: 50 * MB }],
    [() => choose('Storage for videos', '20 GB'), { videoStorage: 20 * GB }],
    [() => row('prefetchPublic').getByRole('switch').click(), { largePublicRooms: true }],
  ];
  for (const [act, change] of steps) {
    wanted = { ...wanted, ...change };
    const kept = Object.fromEntries(
      Object.entries(wanted).filter(([, value]) => value !== undefined)
    );
    await act();
    await eventually(now, kept, JSON.stringify(change));
  }
  assert.equal((await asked(page, 'prefetch.setSettings')).length, 10);
  // Refused: what holds shows again, with the reason.
  await inWorld(page, `world.refuse('prefetch.setSettings', 'The disk is full')`);
  await row('prefetchPublic').getByRole('switch').click();
  await settings.getByRole('alert').getByText('The disk is full').first().waitFor();
  await eventually(
    () => row('prefetchPublic').getByRole('switch').getAttribute('aria-checked'),
    'true'
  );
  await done();
});

check('Storage: an account’s cache is cleared, or why it is not is said', async (view) => {
  const { page, row, done } = await open(view, { at: 'settings=storage', query: 'host=server' });
  const clear = async (name) => {
    await row('clearCache').getByRole('button', { name: 'Clear the cache of' }).click();
    await page.getByText(name, { exact: false }).last().click();
  };
  await inWorld(page, `world.refuse('account.clearCache', 'A file is being uploaded')`);
  await clear(OWL);
  await row('clearCache').getByRole('alert').getByText('A file is being uploaded').waitFor();
  await inWorld(page, `world.backend.handle('account.clearCache', () => null)`);
  await clear(OWL);
  await row('clearCache').getByRole('alert').waitFor({ state: 'detached' });
  const by = await page.evaluate(() =>
    window.mockBackend
      .calls()
      .filter((call) => call.method === 'account.clearCache')
      .map((call) => call.account)
  );
  assert.deepEqual(by, [OWL, OWL]);
  await done();
});

/** What each page asks as it opens, of the homeserver and of the backend. */
const ASKED = {
  account: [
    'GET /_matrix/client/v3/account/3pid',
    'GET /_matrix/client/v3/capabilities',
    'profile.refresh',
    'GET /_matrix/client/v3/profile/%40mika%3Aharbor.example',
  ],
  notifications: ['GET /_matrix/client/v3/account/3pid', 'GET /_matrix/client/v3/pushers'],
  privacy: [],
  devices: ['crypto.backupInfo', 'devices.linkSupport', 'devices.accountManagement'],
  emojis: ['room.getStates'],
  ownPack: [],
  appearance: [],
  messages: [],
  media: ['prefetch.state'],
  app: [],
  storage: ['prefetch.state'],
  indexedRooms: [],
  about: [],
};
check('opening a page keeps nothing, and asks once for what it shows', async (view) => {
  const { page, heading, done } = await open(view, { at: 'settings=appearance' });
  await heading('Appearance').waitFor();
  const got = {};
  let seen = await page.evaluate(() => window.mockBackend.calls().length);
  for (const name of Object.keys(ASKED)) {
    await page.evaluate((to) => {
      window.location.hash = `#/home/!room:harbor.example?settings=${to}`;
    }, name);
    // What it asks for comes in its own time, and nothing more after it.
    const wanted = seen + ASKED[name].length;
    await page
      .waitForFunction((count) => window.mockBackend.calls().length >= count, wanted)
      .catch(() => {});
    await page.waitForTimeout(250);
    const all = await page.evaluate(() =>
      window.mockBackend.calls().map(({ method, params }) => {
        const { method: verb, path } = /** @type {any} */ (params);
        return method === 'raw.request' ? `${verb} ${path}` : method;
      })
    );
    got[name] = all.slice(seen);
    seen = all.length;
  }
  assert.deepEqual(got, ASKED);
  assert.equal(await page.evaluate(() => localStorage.getItem('settings')), null);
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

check('Appearance: a date pattern that is too long to keep is said', async (view) => {
  const at = await open(view, { at: 'settings=appearance' });
  const { row, kept, done } = at;
  await pick(at, 'dates', 'Your own pattern');
  const field = row('dates').getByRole('textbox', { name: 'Your own pattern' });
  await field.fill(`[${'x'.repeat(200)}] D`);
  await row('dates').getByRole('alert').getByText('at most 200 characters').waitFor();
  await field.press('Enter');
  assert.equal((await kept()).dateFormatString, 'D MMM YYYY');
  await field.fill('[day] D');
  await row('dates').getByRole('alert').waitFor({ state: 'detached' });
  await field.press('Enter');
  await eventually(async () => (await kept()).dateFormatString, '[day] D');
  await done();
});

check('About: the developer tools come and go with their switch', async (view) => {
  const at = await open(view, { at: 'settings=about' });
  const { page, settings, heading, kept, done } = at;
  await settings.getByText(/^Version \d/).waitFor();
  await settings.getByRole('link', { name: 'Cinny' }).waitFor();
  // The Microsoft Store asks that the app says whose content it shows.
  await settings.getByText('come from the Matrix homeservers', { exact: false }).waitFor();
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
      /** @type {any} */ (window).noteOpened(String(url));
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

check('About: all licenses open over the settings, and close alone', async (view) => {
  const { page, settings, heading, done } = await open(view, {
    at: 'settings=about',
    query: 'host=window',
  });
  await page.route('**/licenses.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Licenses</title><h1>Everything</h1>' })
  );
  const licenses = page.getByRole('dialog', { name: 'Licenses' });
  const show = async () => {
    await settings.getByRole('button', { name: 'Open all licenses' }).click();
    await licenses.waitFor();
    await page.frameLocator('iframe[title="Licenses"]').getByText('Everything').waitFor();
  };
  const alone = async () => {
    await licenses.waitFor({ state: 'detached' });
    // The settings are where they were, also once a history step has landed.
    await page.waitForTimeout(300);
    await heading('About').waitFor();
    assert.match(page.url(), /settings=about/);
  };
  await show();
  await licenses.getByRole('button', { name: 'Close', exact: true }).click();
  await alone();
  await show();
  await page.keyboard.press('Escape');
  await alone();
  if (view === 'phone') {
    await show();
    await page.goBack();
    await alone();
  }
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
    const touch = await fingerOn(page);
    await settings.waitFor();
    await swipeAlong(
      page,
      touch,
      [40, 80, 160, 260, 340].map((x) => [x, 300])
    );
    await page.waitForTimeout(400);
    assert.equal(await under.evaluate((layer) => layer.style.transform), before);
    await done();
  },
  ['phone']
);

// What holds on every page.

check(
  'a storage another tab empties changes nothing that shows, and does not fill again',
  async (view) => {
    const { page, context, row, done } = await open(view, { at: 'settings=messages' });
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('settings')));
    await flip('joins')({ row });
    const other = await context.newPage();
    await other.goto(page.url());
    const joins = other.locator('[data-setting="joins"]').getByRole('switch');
    const markdown = other.locator('[data-setting="markdown"]').getByRole('switch');
    await eventually(() => joins.getAttribute('aria-checked'), 'false');
    // What comes after the clearing has come once this has.
    await other.evaluate(() => {
      window.addEventListener('storage', ({ key }) => {
        if (key === 'after') document.body.dataset.heard = 'yes';
      });
    });
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem('after', '1');
    });
    await other.locator('body[data-heard]').waitFor();
    assert.equal(await joins.getAttribute('aria-checked'), 'false');
    assert.equal(await stored(), null, 'nothing is written back by itself');
    await markdown.click();
    await eventually(stored, { isMarkdown: false });
    assert.equal(await joins.getAttribute('aria-checked'), 'false');
    await done();
  }
);

check('a change the device cannot keep is said until it can', async (view) => {
  const at = await open(view, { at: 'settings=messages' });
  const { page, settings, row, done } = at;
  const said = settings.getByText('This device could not keep your last change.', { exact: false });
  await flip('joins')(at);
  assert.equal(await said.count(), 0);
  await page.evaluate(() => {
    const { setItem } = Storage.prototype;
    document.body.dataset.full = 'yes';
    Storage.prototype.setItem = function keep(key, value) {
      if (key === 'settings' && document.body.dataset.full) {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    };
  });
  const markdown = row('markdown').getByRole('switch');
  await markdown.scrollIntoViewIfNeeded();
  const before = await markdown.boundingBox();
  await flip('markdown')(at);
  await said.waitFor();
  // It moves nothing from under the pointer, and a screen reader hears of it.
  assert.deepEqual(await markdown.boundingBox(), before);
  const hasText = 'This device could not keep your last change.';
  assert.equal(await settings.getByRole('status').filter({ hasText }).count(), 1);
  const inView = await said.evaluate((words) => {
    const { top, bottom } = words.getBoundingClientRect();
    return top >= 0 && bottom <= window.innerHeight;
  });
  assert.ok(inView, 'and it is seen');
  assert.equal(await markdown.getAttribute('aria-checked'), 'false');
  await page.evaluate(() => {
    delete document.body.dataset.full;
  });
  await flip('joins')(at);
  await said.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => JSON.parse(localStorage.getItem('settings')).isMarkdown),
    false
  );
  await done();
});

check('a date pattern the device cannot keep is not said to be saved', async (view) => {
  const at = await open(view, { at: 'settings=appearance' });
  const { page, settings, row, kept, done } = at;
  await pick(at, 'dates', 'Your own pattern');
  await page.evaluate(() => {
    const { setItem } = Storage.prototype;
    document.body.dataset.full = 'yes';
    Storage.prototype.setItem = function keep(key, value) {
      if (key === 'settings' && document.body.dataset.full) {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    };
  });
  const field = row('dates').getByRole('textbox', { name: 'Your own pattern' });
  const saved = settings.getByText('Saved', { exact: true });
  const notKept = settings.getByText('This device could not keep your last change.', {
    exact: false,
  });
  await field.fill('[day] D');
  await field.press('Enter');
  await notKept.waitFor();
  assert.equal(await saved.count(), 0);
  await page.evaluate(() => {
    delete document.body.dataset.full;
  });
  await field.fill('[the] D');
  await field.press('Enter');
  await saved.waitFor();
  assert.equal(await notKept.count(), 0);
  assert.equal((await kept()).dateFormatString, '[the] D');
  await done();
});

/** @type {[name: string, at: string, query: string][]} */
const PAGES = [
  ['menu', 'settings=menu', ''],
  ['indexed-rooms', 'settings=indexedRooms', ''],
  ['about', 'settings=about', 'host=desktop'],
  ['developer', 'settings=developer', ''],
  ['appearance', 'settings=appearance', ''],
  ['messages', 'settings=messages', 'host=desktop'],
  ['media', 'settings=media', ''],
  ['desktop-app', 'settings=app', 'host=desktop'],
  ['storage', 'settings=storage', 'host=server'],
  ['browser', 'settings=app', 'host=server'],
];
PAGES.forEach(([name, at, query]) => checkPage(name, at, query));

await run();
