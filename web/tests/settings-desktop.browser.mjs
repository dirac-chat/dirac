import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually, openValues, storedSettings } from './support/settingsValues.mjs';

const origin = process.env.SETTINGS_VALUES_TEST_URL ?? 'http://127.0.0.1:8095';

// --- Finding the controls: all that knows how the settings are laid out. ---

const button = (page, name) => page.getByRole('button', { name, exact: true });

/** The switch of the setting called `title`: none while a spinner takes its place. */
const switchOf = (page, title) =>
  page
    .locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole('switch') })
    .filter({ hasNot: page.getByRole('switch').nth(1) })
    .last()
    .getByRole('switch');

/** The proxy's field and its button, which saves or removes. */
const proxy = (page) => {
  const form = page.locator('form').filter({ has: page.locator('[name="proxyUrlInput"]') });
  return {
    field: form.locator('[name="proxyUrlInput"]'),
    save: form.getByRole('button', { name: 'Save', exact: true }),
    remove: form.getByRole('button', { name: 'Remove', exact: true }),
  };
};

/** The question before every browser is signed out. */
const signOutTabs = (page) => ({
  ask: button(page, 'Sign Out Browser Tabs'),
  confirm: page.getByTestId('sign-out-browser-tabs').getByRole('button', { name: 'Sign Out' }),
});

/** The developer tools' button that copies the access token. */
const copyToken = (page) =>
  page
    .locator('div')
    .filter({ has: page.getByText('Access Token', { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Copy', exact: true }) })
    .last()
    .getByRole('button', { name: 'Copy', exact: true });

// --- What the app is asked. ---

const browser = await openHarnessBrowser(process.env.SETTINGS_VALUES_TEST_BROWSER ?? 'msedge');
const isOn = (control) => control.getAttribute('aria-checked');

/**
 * Opens a page as a browser tab of the desktop app, with the app played: its
 * settings and what it answers can be changed, what it is asked is kept, and
 * `says` sends its tabs an event.
 */
const openTab = async (options = {}, given = {}) => {
  const state = {
    settings: {
      closeToTrayEnabled: true,
      traySupported: true,
      proxyUrl: null,
      activeProxyUrl: null,
      proxyUnread: false,
      proxySupported: true,
      proxyRestartRequired: false,
      callsDisabled: false,
      ...given.settings,
    },
    tabs: { enabled: false, port: null, listening: false, problem: null, https: 'unasked' },
  };
  Object.assign(state.tabs, given.tabs);
  const asked = [];
  const refusals = new Map();
  let says;
  const change = async (settings) => {
    Object.assign(state.settings, settings);
    await says('desktop-settings-changed', state.settings);
    return state.settings;
  };
  const changeTabs = async (tabs) => {
    Object.assign(state.tabs, tabs);
    await says('browser-tabs-changed', state.tabs);
    return null;
  };
  const answers = {
    get_desktop_settings: () => state.settings,
    set_close_to_tray_enabled: ({ enabled }) => change({ closeToTrayEnabled: enabled }),
    set_calls_disabled: ({ disabled }) => change({ callsDisabled: disabled }),
    set_proxy_url: ({ url }) => change({ proxyUrl: url, proxyRestartRequired: true }),
    browser_tabs_status: () => state.tabs,
    browser_tabs_open: async () => {
      await changeTabs({ enabled: true, port: 41234, listening: true });
      return 'browser';
    },
    browser_tabs_use_https: () => changeTabs({ https: 'on' }),
    browser_tabs_set_enabled: ({ enabled }) => changeTabs({ enabled }),
    notification_permission: () => 'granted',
    updates_item: () => ({ label: 'Check for Updates', enabled: true }),
    'plugin:app|version': () => '9.8.7',
  };
  const opened = await openValues(browser, origin, {
    page: 'DesktopPage',
    host: 'desktop',
    ...options,
    prepare: async (context) => {
      await context.addInitScript(() => {
        // The app's events, sent by the suite.
        const streams = [];
        Object.assign(window, {
          appSays: (event, payload) =>
            streams.forEach((stream) =>
              stream.onmessage?.({ data: JSON.stringify({ event, payload }) })
            ),
          EventSource: class {
            constructor() {
              streams.push(this);
            }

            addEventListener() {}

            close() {}
          },
        });
      });
      await context.route('**/_dirac/**', async (route) => {
        const request = route.request();
        const command = decodeURIComponent(new URL(request.url()).pathname.split('/').at(-1));
        const args = request.postDataJSON();
        if (request.method() !== 'POST') {
          await route.fulfill({ status: 404 });
          return;
        }
        asked.push([command, args]);
        if (refusals.has(command)) {
          await route.fulfill({ status: 400, json: { error: refusals.get(command) } });
          return;
        }
        await route.fulfill({ json: (await answers[command]?.(args)) ?? null });
      });
    },
  });
  says = (event, payload) =>
    opened.page.evaluate(
      ([name, data]) => /** @type {any} */ (window).appSays(name, data),
      [event, payload]
    );
  return {
    ...opened,
    change,
    changeTabs,
    says,
    refuse: (command, reason) =>
      reason === undefined ? refusals.delete(command) : refusals.set(command, reason),
    /** Waits until exactly this was asked of the app, of the commands named. */
    asks: (commands, expected, message) =>
      eventually(
        async () => asked.filter(([command]) => commands.includes(command)),
        expected,
        message
      ),
  };
};

try {
  // --- Close to tray and calls: the app is asked, and what it then says is
  // shown, also when another window changed it.
  for (const [title, command, argument, key] of [
    ['Close to Tray', 'set_close_to_tray_enabled', 'enabled', 'closeToTrayEnabled'],
    ['Disable Calls', 'set_calls_disabled', 'disabled', 'callsDisabled'],
  ]) {
    const { page, asks, change, refuse, done } = await openTab();
    const control = switchOf(page, title);
    await control.waitFor();
    const start = key === 'closeToTrayEnabled';
    assert.equal(await isOn(control), String(start));
    await asks([command], [], 'nothing is asked for by looking');
    await control.click();
    await eventually(() => isOn(control), String(!start));
    await change({ [key]: start });
    await eventually(() => isOn(control), String(start));
    refuse(command, 'Not now');
    await control.click();
    await asks(
      [command],
      [
        [command, { [argument]: !start }],
        [command, { [argument]: !start }],
      ]
    );
    await eventually(() => control.isEnabled(), true);
    assert.equal(await isOn(control), String(start), 'refused: as it was');
    assert.equal(await storedSettings(page), null, 'the app keeps it, not the page');
    await done();
  }

  // --- Without a tray there is nothing to choose.
  {
    const { page, done } = await openTab({}, { settings: { traySupported: false } });
    const control = switchOf(page, 'Close to Tray');
    await page.getByText(/^Tray support is unavailable in this session/).waitFor();
    assert.equal(await isOn(control), 'false');
    assert.ok(await control.isDisabled());
    await done();
  }

  // --- Proxy.
  {
    const { page, asks, refuse, done } = await openTab();
    const { field, save, remove } = proxy(page);
    const methods = ['set_proxy_url', 'restart_app'];
    await field.waitFor();
    assert.ok(await remove.isDisabled(), 'nothing to remove');
    refuse('set_proxy_url', 'The proxy URL must start with http:// or socks5h://.');
    await field.fill('ftp://proxy');
    await save.click();
    await page
      .getByText('The proxy URL must start with http:// or socks5h://.', { exact: true })
      .waitFor();
    assert.equal(await field.inputValue(), 'ftp://proxy');
    refuse('set_proxy_url');
    await field.fill('  socks5h://127.0.0.1:9050 ');
    await save.click();
    await page.getByText('Restart Dirac to apply the proxy change.').waitFor();
    await eventually(() => field.inputValue(), 'socks5h://127.0.0.1:9050');
    assert.ok(await save.isDisabled(), 'saved');
    await field.fill('');
    await remove.click();
    const asked = [
      ['set_proxy_url', { url: 'ftp://proxy' }],
      ['set_proxy_url', { url: 'socks5h://127.0.0.1:9050' }],
      ['set_proxy_url', { url: null }],
    ];
    await asks(methods, asked);
    await button(page, 'Restart Now').click();
    await asks(methods, [...asked, ['restart_app', {}]]);
    await done();
  }
  // The app could not read whether there is one: the page says so, makes
  // nothing up, and Enter in the empty field asks for nothing.
  {
    const { page, asks, done } = await openTab({}, { settings: { proxyUnread: true } });
    const { field, save, remove } = proxy(page);
    const unread = page.getByText(/^Dirac could not read whether you use a proxy/);
    await unread.waitFor();
    assert.equal(await field.inputValue(), '');
    assert.ok(await remove.isDisabled());
    await field.press('Enter');
    await asks(['set_proxy_url'], []);
    await field.fill('socks5h://127.0.0.1:9050');
    await save.click();
    await page.getByText('Restart Dirac to apply the proxy change.').waitFor();
    await unread.waitFor({ state: 'detached' });
    await asks(['set_proxy_url'], [['set_proxy_url', { url: 'socks5h://127.0.0.1:9050' }]]);
    await done();
  }
  {
    const { page, done } = await openTab({}, { settings: { proxySupported: false } });
    await page.getByText(/^Proxy support is unavailable on this system\./).waitFor();
    assert.equal(await proxy(page).field.count(), 0);
    await done();
  }

  // --- Browser tabs.
  {
    const { page, asks, refuse, done } = await openTab();
    const methods = ['browser_tabs_open', 'browser_tabs_use_https', 'browser_tabs_set_enabled'];
    const { ask, confirm } = signOutTabs(page);
    refuse('browser_tabs_open', 'Every port is taken.');
    await button(page, 'Open in Browser').click();
    await page.getByText('Every port is taken.').waitFor();
    refuse('browser_tabs_open');
    await button(page, 'Open in Browser').click();
    await page.getByText(/Only this computer can connect, on port 41234/).waitFor();
    await button(page, 'Use HTTPS').click();
    await button(page, 'Use HTTPS').waitFor({ state: 'detached' });
    const asked = [
      ['browser_tabs_open', {}],
      ['browser_tabs_open', {}],
      ['browser_tabs_use_https', {}],
    ];
    await ask.click();
    await confirm.waitFor();
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached' });
    await asks(methods, asked, 'the question sent away');
    await ask.click();
    await confirm.click();
    await ask.waitFor({ state: 'detached' });
    await asks(methods, [...asked, ['browser_tabs_set_enabled', { enabled: false }]]);
    await done();
  }

  // --- What this page itself keeps, on the device.
  {
    const { page, done } = await openTab();
    await switchOf(page, 'Warn Before Opening Links').click();
    assert.equal((await storedSettings(page)).confirmExternalLinks, false);
    const ask = switchOf(page, 'Ask Where to Save');
    assert.equal(await isOn(ask), 'true');
    await ask.click();
    assert.equal((await storedSettings(page)).downloadSaveMode, 'default');
    await ask.click();
    assert.equal((await storedSettings(page)).downloadSaveMode, 'ask');
    await done();
  }

  // --- About: the app's own version, and its updates.
  {
    const { page, asks, says, done } = await openTab({ page: 'AboutPage' });
    await page.getByText(/9\.8\.7/).waitFor();
    await button(page, 'Check for Updates').click();
    await asks(['updates_choose'], [['updates_choose', {}]]);
    await says('updates-changed', { label: 'Downloading Update…', enabled: false });
    await button(page, 'Downloading Update…').waitFor();
    assert.ok(await button(page, 'Downloading Update…').isDisabled());
    await done();
  }

  // --- Access token: the app copies it, for this account and while the
  // developer tools are open; the page is never given it.
  {
    const { page, asks, refuse, done } = await openTab({
      page: 'DeveloperToolsPage',
      stored: { settings: { developerTools: true } },
    });
    const shows = 'plugin:dirac-host-tauri|show_developer_tools';
    const copies = 'plugin:dirac-host-tauri|copy_access_token';
    await asks([shows, copies], [[shows, { account: '@me:test' }]]);
    refuse(copies, 'Not now');
    await copyToken(page).click();
    await page.getByText('Could not copy the access token.').waitFor();
    refuse(copies);
    await copyToken(page).click();
    await switchOf(page, 'Enable Developer Tools').click();
    await asks(
      [shows, copies],
      [
        [shows, { account: '@me:test' }],
        [copies, { account: '@me:test' }],
        [copies, { account: '@me:test' }],
        [shows, { account: null }],
      ]
    );
    await done();
  }

  // --- Leaving the program that serves the page, a server or the app: a form
  // the browser sends itself.
  for (const [host, name] of [
    ['server', 'Sign Out'],
    ['desktop', 'Disconnect'],
  ]) {
    const { page, context } = await openTab({ page: 'GeneralPage', host });
    const posted = page.waitForRequest(
      (request) => request.isNavigationRequest() && request.method() === 'POST'
    );
    await button(page, name).click();
    assert.equal(new URL((await posted).url()).pathname, '/_dirac/signout');
    await context.close();
  }
  {
    const { page, done } = await openValues(browser, origin, { page: 'GeneralPage' });
    await switchOf(page, 'Show Presence').waitFor();
    assert.equal(await page.locator('form[action="/_dirac/signout"]').count(), 0);
    await done();
  }

  console.log(JSON.stringify({ passed: true }));
} finally {
  await browser.close();
}
