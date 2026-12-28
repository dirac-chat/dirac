// The sign-in page of the whole app, on homeservers the page plays: what each
// offers, choosing one while its answers are late or fail, the password form
// with everything it can be refused for, the history, a reload, a browser
// that stores nothing, the keyboard alone, and what fields are to a password
// manager and a phone's keyboard.
import assert from 'node:assert/strict';
import { BEFORE, PASSWORD, ROBIN, eventually, refusal, signInSuite } from './support/signIn.mjs';

const ONE = { id: 'one', name: 'Lantern' };
const servers = {
  'example.org': {},
  'other.example': {},
  'both.example': { sso: [ONE] },
};

/** What every sign-in page has around what it offers. */
const FRAME = ['[Homeserver]', 'Choose homeserver', 'Terms of Use', 'Powered by Matrix'];
/** What the page offers of its own: fields, buttons and links, from top to bottom. */
const ways = async (view) => {
  const all = await view.page.evaluate(() =>
    Array.from(document.querySelectorAll('main input, main button, main a'), (one) =>
      one instanceof HTMLInputElement
        ? `[${one.labels?.[0]?.innerText ?? one.ariaLabel}]`
        : one.ariaLabel ?? one.innerText.trim()
    )
  );
  return all.filter((one) => !FRAME.includes(one));
};
const FORM = [
  '[Username]',
  'Username help',
  'Forgot password?',
  '[Password]',
  'Show password',
  'Sign In',
];

/** What a field holds. */
const typed = async (view) => [await view.username.inputValue(), await view.password.inputValue()];

/** A picture of a provider, as a homeserver serves it. */
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC',
  'base64'
);
/** Has the homeservers serve the providers' pictures, but none whose ID begins with `bad`. */
const servePictures = async (view) => {
  const asked = [];
  await view.context.route('https://matrix.*/_matrix/media/**', (route) => {
    const url = new URL(route.request().url());
    asked.push(`${url.host}${url.pathname}`);
    const headers = { 'access-control-allow-origin': '*' };
    if (url.pathname.includes('/bad')) return route.fulfill({ status: 404, headers, body: '' });
    return route.fulfill({ contentType: 'image/png', headers, body: PICTURE });
  });
  return asked;
};

/** The page is one that a Dirac server serves. */
const servedByDirac = () => {
  const mark = document.createElement('meta');
  mark.name = 'dirac-host';
  mark.content = 'server';
  const put = () => document.head?.append(mark);
  if (document.head) put();
  else {
    new MutationObserver((_, seen) => {
      if (!document.head) return;
      seen.disconnect();
      put();
    }).observe(document, { childList: true, subtree: true });
  }
};

/**
 * The page is the desktop app's window, started with a proxy: `window.proxiedShell`
 * has what was opened, each in the browser or in the app's own window.
 */
const behindProxy = () => {
  const settings = {
    closeToTrayEnabled: false,
    traySupported: false,
    proxyUrl: 'socks5://127.0.0.1:9050',
    activeProxyUrl: 'socks5://127.0.0.1:9050',
    proxySupported: true,
    proxyRestartRequired: false,
    callsDisabled: false,
  };
  const shell = { opened: [], noWindow: false };
  window.proxiedShell = shell;
  let listeners = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => {
      listeners += 1;
      return listeners;
    },
    unregisterCallback: () => undefined,
    convertFileSrc: (path) => path,
    invoke: async (command, args = {}) => {
      if (command === 'get_desktop_settings') return settings;
      if (command === 'sso_in_app') {
        shell.opened.push(args);
        if (shell.noWindow) throw 'unavailable: no proxy on this system';
        return 'token-robin';
      }
      return null;
    },
  };
  Object.assign(window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
  });
};

const noStorage = () => {
  for (const name of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(window, name, {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
  }
};

await signInSuite((check) => {
  check(
    'each way a homeserver offers is there, alone and together',
    {
      start: {
        servers: {
          'example.org': {},
          'one.example': { password: false, sso: [ONE] },
          'plain.example': { password: false, sso: [] },
          'three.example': {
            password: false,
            sso: [ONE, { id: 'two', name: 'Beacon' }, { id: 'three', name: 'Ember' }],
          },
          'code.example': { password: false, qrLogin: { show: true } },
          'all.example': { sso: [ONE], qrLogin: { show: true } },
          'none.example': { password: false },
          'old.example': { slidingSync: false },
        },
      },
    },
    async (view) => {
      const register = 'Register';
      const cases = {
        'example.org': [...FORM, register],
        'one.example': ['Continue with Lantern', register],
        'plain.example': ['Continue with SSO', register],
        'three.example': [
          'Continue with Lantern',
          'Continue with Beacon',
          'Continue with Ember',
          register,
        ],
        'code.example': ['Sign In with QR Code', register],
        'all.example': [...FORM, 'Continue with Lantern', 'Sign In with QR Code', register],
        'none.example': [register],
        'old.example': [],
      };
      for (const [server, expected] of Object.entries(cases)) {
        await view.server.fill(server);
        await view.server.press('Enter');
        await eventually(() => ways(view), expected, server);
      }
      await view
        .text(
          'old.example doesn’t support simplified sliding sync, which Dirac needs to sign you in.'
        )
        .waitFor();
      await view.open('/login/none.example');
      await view.text('Dirac couldn’t find a supported way to sign in to none.example.').waitFor();
    }
  );

  check('what a login is refused for is said, and what was typed stays', {}, async (view) => {
    await view.logIn('robin', 'horse');
    await eventually(() => view.alerts(), ['Incorrect username or password.']);
    assert.deepEqual(await typed(view), ['robin', 'horse']);
    const cases = [
      [
        refusal('M_LIMIT_EXCEEDED', 429, 'Too many requests', { retryAfterMs: 42_000 }),
        'Too many attempts to log in. Try again in 42 seconds.',
      ],
      [
        refusal('M_LIMIT_EXCEEDED', 429, 'Too many requests', { retryAfterMs: 200_000 }),
        'Too many attempts to log in. Try again in 4 minutes.',
      ],
      [
        refusal('M_LIMIT_EXCEEDED', 429, 'Too many requests'),
        'Too many attempts to log in. Try again later.',
      ],
      [
        refusal('M_UNKNOWN', 400, 'Bad request'),
        'Couldn’t sign in. The server rejected part of the request.',
      ],
      [
        { code: 'network', message: 'The homeserver did not answer.' },
        'Couldn’t sign in. The homeserver did not answer.',
      ],
      [
        { code: 'conflict', message: '@robin:example.org is being removed.' },
        '@robin:example.org is being removed.',
      ],
      [
        { code: 'redirected', message: '' },
        'The server redirected the sign-in to another address.',
      ],
      [{ code: 'insecure', message: '' }, 'This server does not use a secure connection.'],
    ];
    for (const [refused, said] of cases) {
      await view.play('refuse', 'auth.loginPassword', refused);
      await view.button('Sign In').click();
      await eventually(() => view.alerts(), [said]);
      assert.deepEqual(await typed(view), ['robin', 'horse'], String(said));
    }
    await view.play('allow', 'auth.loginPassword');
    await view.logIn('gone');
    await eventually(() => view.alerts(), ['This account has been deactivated.']);
    await view.logIn();
    await view.inside();
    assert.equal(await view.at(), '/home/');
    assert.deepEqual(await view.play('listed'), [ROBIN]);
  });

  check('a login goes where its Matrix ID belongs', { start: { servers } }, async (view) => {
    for (const user of [' robin ', ROBIN, 'robin@example.org']) {
      await view.logIn(user, 'horse');
      await view.page.getByRole('alert').waitFor();
    }
    const asked = await view.asked('auth.loginPassword');
    assert.deepEqual(
      asked.map(({ user, server }) => [user, server]),
      ['robin', ROBIN, 'robin@example.org'].map((user) => [user, 'example.org'])
    );
    // One of another homeserver goes there, not to the one that is picked.
    const at = view.page.getByText(/^Signs in at/);
    assert.equal(await at.count(), 0);
    await view.username.fill('@robin:other.example');
    await eventually(() => at.innerText(), 'Signs in at other.example');
    await view.logIn('@robin:other.example', 'horse');
    await eventually(
      async () => (await view.asked('auth.loginPassword')).at(-1).server,
      'other.example'
    );
    await view.logIn('@robin:nowhere.example', 'horse');
    await eventually(() => view.alerts(), ['Couldn’t find the homeserver for your Matrix ID.']);
    assert.equal((await view.asked('auth.loginPassword')).length, 4);
    await view.username.fill('@robin:example.org');
    await at.waitFor({ state: 'detached' });
    await view.logIn('@robin:example.org');
    await view.inside();
  });

  check(
    'a full Matrix ID of the homeserver shown signs in there, however it is written',
    { start: { servers, others: false, list: ['example.org', 'Other.example'] } },
    async (view) => {
      const at = view.page.getByText(/^Signs in at/);
      await view.username.fill('@robin:Example.ORG');
      await view.password.fill('horse');
      await view.page.waitForTimeout(100);
      assert.equal(await at.count(), 0);
      await view.button('Sign In').click();
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      const [asked] = await view.asked('auth.loginPassword');
      assert.deepEqual([asked.server, asked.user], ['example.org', '@robin:example.org']);
      assert.equal((await view.asked('auth.discover')).length, 1);
      // One of another homeserver of the list goes there.
      await view.username.fill('@robin:Other.Example');
      await eventually(() => at.innerText(), 'Signs in at other.example');
      await view.button('Sign In').click();
      await eventually(
        async () =>
          (await view.asked('auth.loginPassword')).map(({ server, user }) => [server, user]),
        [
          ['example.org', '@robin:example.org'],
          ['other.example', '@robin:other.example'],
        ]
      );
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      await view.logIn('@robin:example.org');
      await view.inside();
    }
  );

  check('the focus comes back to where it was when a login is refused', {}, async (view) => {
    const { keyboard } = view.page;
    await view.username.fill('robin');
    await view.password.fill('horse');
    await keyboard.press('Enter');
    await eventually(() => view.alerts(), ['Incorrect username or password.']);
    await eventually(() => view.focused(), 'Password');
    await view.button('Sign In').focus();
    await keyboard.press('Enter');
    await eventually(async () => (await view.asked('auth.loginPassword')).length, 2);
    await eventually(() => view.focused(), 'Sign In');
    await view.password.fill(PASSWORD);
    await keyboard.press('Enter');
    await view.inside();
  });

  check(
    'a homeserver is chosen by typing, by Enter and from the list',
    { start: { servers } },
    async (view) => {
      const { page, over } = view;
      await view.username.fill('robin');
      await view.password.fill(PASSWORD);
      // Typed: looked up once the typing stops.
      await view.server.fill('');
      await view.server.pressSequentially('both.example', { delay: 20 });
      await view.button('Continue with Lantern').waitFor();
      assert.equal(await view.at(), '/login/both.example');
      assert.deepEqual(
        (await view.asked('auth.discover')).map(({ server }) => server),
        ['example.org', 'both.example']
      );
      assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      // A pause after the scheme alone looks nothing up and changes nothing.
      await view.server.fill('');
      await view.server.pressSequentially('https://', { delay: 20 });
      await page.waitForTimeout(900);
      assert.equal(await view.server.inputValue(), 'https://');
      await view.server.press('Enter');
      assert.equal(await view.server.inputValue(), 'https://');
      assert.equal((await view.asked('auth.discover')).length, 2);
      await view.server.pressSequentially('other.example', { delay: 20 });
      await eventually(() => view.at(), '/login/https://other.example');
      await eventually(() => view.button('Continue with Lantern').count(), 0);
      assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      // Enter: at once, whatever stands around it.
      await view.server.fill(' other.example/ ');
      await view.server.press('Enter');
      await eventually(() => view.at(), '/login/other.example');
      await eventually(() => view.server.inputValue(), 'other.example');
      // The list, by the keyboard.
      await view.button('Choose homeserver').focus();
      await page.keyboard.press('Enter');
      await over.getByText('Homeserver List').waitFor();
      await page.keyboard.press('ArrowDown');
      await eventually(() => view.focused(), 'example.org');
      await page.keyboard.press('ArrowDown');
      await eventually(() => view.focused(), 'other.example');
      await page.keyboard.press('Escape');
      await over.getByText('Homeserver List').waitFor({ state: 'detached' });
      await eventually(() => view.focused(), 'Choose homeserver');
      await view.button('Choose homeserver').click();
      await over.getByRole('button', { name: 'example.org', exact: true }).click();
      await eventually(() => view.at(), '/login/example.org');
      assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      await view.button('Sign In').click();
      await view.inside();
    }
  );

  check(
    'nothing is sent to a homeserver that is not the one shown',
    { start: { servers } },
    async (view) => {
      await view.username.fill('robin');
      await view.password.fill(PASSWORD);
      await view.play('hold', 'auth.discover both.example');
      await view.server.fill('both.example');
      // Before it is looked up, and while it is.
      for (const wait of [0, 900]) {
        await view.page.waitForTimeout(wait);
        await view.password.press('Enter');
        await view.button('Sign In').click({ force: true });
        await view.link('Register').click({ force: true });
      }
      await view.page.getByRole('status', { name: 'Looking for the homeserver…' }).waitFor();
      assert.deepEqual(await view.asked('auth.loginPassword'), []);
      assert.equal(await view.at(), '/login/both.example');
      // What is typed meanwhile stays when the answer comes.
      await view.username.fill('robin2');
      // Another is picked before it answered: the late answer changes nothing.
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(() => view.at(), '/login/other.example');
      await eventually(() => view.button('Sign In').isEnabled(), true);
      await view.play('release', 'auth.discover both.example');
      await view.page.waitForTimeout(200);
      assert.equal(await view.button('Continue with Lantern').count(), 0);
      assert.deepEqual(await typed(view), ['robin2', PASSWORD]);
      await view.button('Sign In').click();
      await eventually(
        async () => (await view.asked('auth.loginPassword')).map(({ server }) => server),
        ['other.example']
      );
    }
  );

  check(
    'a homeserver without encryption is signed in to once one chose to',
    {
      start: {
        servers: {
          'example.org': {},
          'plain.example': { baseUrl: 'http://matrix.plain.example', sso: [ONE] },
          'here.example': { baseUrl: 'http://localhost:8008' },
        },
      },
    },
    async (view) => {
      const notice = view.page.getByTestId('without-encryption');
      const goOn = 'Sign In Without Encryption';
      const pick = async (server) => {
        await view.server.fill(server);
        await view.server.press('Enter');
      };
      await view.username.fill('robin');
      await view.password.fill(PASSWORD);
      // One on this device itself is as any other.
      await pick('here.example');
      await eventually(() => view.at(), '/login/here.example');
      await eventually(() => view.button('Sign In').isEnabled(), true);
      assert.equal(await notice.count(), 0);
      await pick('plain.example');
      await notice.waitFor();
      assert.match(await notice.innerText(), /^The connection to matrix\.plain\.example isn’t enc/);
      assert.deepEqual(await ways(view), [goOn]);
      await view.button(goOn).press('Enter');
      await eventually(() => view.focused(), 'Username');
      assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      // Asked once, also over a reload and on the other pages.
      await view.page.reload();
      await view.username.waitFor();
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.open('/login/plain.example');
      await view.logIn();
      await view.inside();
    }
  );

  check(
    'a full Matrix ID signs in only at a homeserver with encryption',
    {
      start: {
        servers: { 'example.org': {}, 'plain.example': { baseUrl: 'http://matrix.plain.example' } },
      },
    },
    async (view) => {
      await view.logIn('@robin:plain.example');
      await eventually(() => view.alerts(), ['This server does not use a secure connection.']);
      assert.deepEqual(await view.asked('auth.loginPassword'), []);
      await view.logIn('@robin:example.org');
      await view.inside();
    }
  );

  check(
    'a homeserver looked up without encryption is signed in to once one chose to',
    { start: { servers } },
    async (view) => {
      const notice = view.page.getByTestId('without-encryption');
      const pick = async (server) => {
        await view.server.fill(server);
        await view.server.press('Enter');
        await eventually(() => view.at(), `/login/${server}`);
      };
      await view.username.fill('robin');
      await view.password.fill(PASSWORD);
      await pick('http://other.example');
      await notice.waitFor();
      assert.match(
        await notice.innerText(),
        /^The lookup for other\.example used an unencrypted connection\. .* redirected you to matrix\.other\.example /
      );
      assert.deepEqual(await ways(view), ['Sign In Anyway']);
      await view.button('Sign In Anyway').click();
      assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      // Asked once for it, however it is named, and never without `http://`.
      for (const server of ['both.example', 'other.example', 'http://other.example']) {
        await pick(server);
        await eventually(() => view.button('Sign In').isEnabled(), true);
        assert.equal(await notice.count(), 0, server);
      }
      // Asked again where a name leads to another homeserver than before.
      for (const [server, baseUrl, goOn] of [
        ['http://other.example', 'https://second.example', 'Sign In Anyway'],
        ['other.example', 'http://third.example', 'Sign In Without Encryption'],
      ]) {
        await pick(server);
        await eventually(() => view.button('Sign In').isEnabled(), true);
        await view.play('offer', 'other.example', { baseUrl });
        await view.server.press('Enter');
        await notice.waitFor();
        assert.deepEqual(await ways(view), [goOn]);
        await view.button(goOn).click();
        assert.deepEqual(await typed(view), ['robin', PASSWORD]);
      }
      await view.button('Sign In').click();
      await view.inside();
    }
  );

  check('a homeserver that cannot be reached can be asked again', {}, async (view) => {
    const again = view.button('Try Again');
    const failed = 'Couldn’t connect to the homeserver. Check the address or try again later.';
    await view.logIn('robin', 'horse');
    await eventually(() => view.alerts(), ['Incorrect username or password.']);
    const cases = [
      [{ code: 'network', message: 'No answer' }, failed],
      [{ code: 'not_found', message: 'No such server' }, 'Couldn’t find the homeserver.'],
      [
        refusal('M_LIMIT_EXCEEDED', 429, 'Slow down', { retryAfterMs: 5000 }),
        'The homeserver is limiting requests right now. Try again in 5 seconds.',
      ],
    ];
    for (const [refused, said] of cases) {
      await view.play('refuse', 'auth.discover', refused);
      // Enter looks it up again.
      await view.server.press('Enter');
      await view.text(said).waitFor();
      assert.deepEqual(await typed(view), ['robin', 'horse'], String(said));
      await again.click();
      await view.page.waitForTimeout(100);
      await view.text(said).waitFor();
      await view.play('allow', 'auth.discover');
      await again.click();
      await view.text(said).waitFor({ state: 'detached' });
      assert.deepEqual(await typed(view), ['robin', 'horse'], String(said));
    }
    // One that would lead to an address without encryption is not used.
    const message = 'The address this server gives does not use encryption.';
    await view.play('refuse', 'auth.discover', { code: 'insecure', message });
    await view.server.press('Enter');
    await view.text(message).waitFor();
    assert.equal(await again.count(), 0);
    await view.play('allow', 'auth.discover');
    await view.server.press('Enter');
    await view.text(message).waitFor({ state: 'detached' });
    await view.logIn();
    await view.inside();
  });

  check(
    'the first lookup that fails can be made again too',
    { at: '/login/late.example' },
    async (view) => {
      await view.text('Couldn’t find the homeserver.').waitFor();
      assert.deepEqual(await ways(view), ['Try Again']);
      await view.play('offer', 'late.example', {});
      await view.button('Try Again').click();
      await view.username.waitFor();
    }
  );

  check(
    'only the homeservers of the list, where no other may be typed',
    { at: '/login/elsewhere.example', start: { servers, others: false } },
    async (view) => {
      const { over } = view;
      await eventually(() => view.at(), '/login/example.org');
      await view.username.waitFor();
      assert.equal(await view.server.evaluate((field) => field.readOnly), true);
      await view.server.click();
      await over.getByRole('button', { name: 'other.example', exact: true }).click();
      await eventually(() => view.at(), '/login/other.example');
      await view.username.fill('@robin:elsewhere.example');
      assert.equal(await view.page.getByText(/^Signs in at/).count(), 0);
      await view.logIn('@robin:elsewhere.example', PASSWORD);
      await eventually(
        () => view.alerts(),
        ['This version of Dirac doesn’t allow sign-in with a custom homeserver.']
      );
      assert.deepEqual(await view.asked('auth.loginPassword'), []);
    }
  );

  check(
    'providers beside a password are their pictures alone, where each has one',
    {
      start: {
        servers: Object.fromEntries(
          /** @type {[string, (string | undefined)[], boolean][]} */ ([
            ['three.example', ['a', 'b', 'c'], true],
            ['two.example', ['a', 'b'], true],
            ['alone.example', ['a', 'b', 'c'], false],
            ['broken.example', ['a', 'b', 'bad'], true],
            ['bare.example', ['a', 'b', undefined], true],
          ]).map(([server, pictures, password]) => [
            server,
            {
              password,
              sso: pictures.map((picture, index) => ({
                id: `way-${index}`,
                name: ['Lantern', 'Beacon', 'Ember'][index],
                ...(picture && { icon: `mxc://media.example/${picture}` }),
              })),
            },
          ])
        ),
      },
      at: '/login/three.example',
    },
    async (view) => {
      const pictures = await servePictures(view);
      await view.page.reload();
      /** Each way: its name, the words seen on it, and whether it has a picture. */
      const buttons = () =>
        view.page
          .getByRole('button', { name: /^Continue with \w+$/ })
          .evaluateAll((all) =>
            all.map((one) => [one.ariaLabel, one.innerText.trim(), !!one.querySelector('img')])
          );
      const names = ['Lantern', 'Beacon', 'Ember'].map((name) => `Continue with ${name}`);
      const cases = {
        'three.example': names.map((name) => [name, '', true]),
        'two.example': names.slice(0, 2).map((name) => [name, name, true]),
        'alone.example': names.map((name) => [name, name, true]),
        // One that does not load is the first letter of its name.
        'broken.example': names.map((name, at) => [name, at === 2 ? 'E' : '', at !== 2]),
        // One without a picture has all of them named.
        'bare.example': names.map((name, at) => [name, name, at !== 2]),
      };
      for (const [server, expected] of Object.entries(cases)) {
        await view.server.fill(server);
        await view.server.press('Enter');
        await eventually(buttons, expected, server);
      }
      // From the homeserver that offers them, and nowhere else.
      assert.ok(
        pictures.includes('matrix.three.example/_matrix/media/v3/thumbnail/media.example/a')
      );
      assert.ok(
        pictures.every((one) => /^matrix\.\w+\.example\//.test(one)),
        pictures.join()
      );
    }
  );

  check(
    'on a phone the list of homeservers is a sheet, and Back closes it first',
    { phone: true, start: { servers } },
    async (view) => {
      const { page } = view;
      const list = page.getByText('Homeserver List');
      await view.username.fill('robin');
      await view.password.fill('horse');
      await view.button('Choose homeserver').tap();
      await list.waitFor();
      await page.waitForTimeout(500);
      await page.goBack();
      await list.waitFor({ state: 'detached' });
      assert.equal(await view.at(), '/login/example.org');
      await page.waitForTimeout(500);
      await view.button('Choose homeserver').tap();
      await page.getByRole('button', { name: 'other.example', exact: true }).tap();
      await eventually(() => view.at(), '/login/other.example');
      await list.waitFor({ state: 'detached' });
      assert.deepEqual(await typed(view), ['robin', 'horse']);
      // Refused, no keyboard comes up over what is said.
      await eventually(() => view.button('Sign In').isEnabled(), true);
      await view.button('Sign In').tap();
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      await page.waitForTimeout(100);
      assert.notEqual(await view.focused(), 'Password');
      assert.notEqual(await view.focused(), 'Username');
      // Nothing of the sheet is left in the history.
      await view.password.fill(PASSWORD);
      await view.button('Sign In').tap();
      await view.inside();
      await eventually(() => view.at(), '/home/');
      await page.goBack();
      await eventually(() => page.url(), BEFORE);
    }
  );

  check('a key of an input method looks no homeserver up', { start: { servers } }, async (view) => {
    await view.username.waitFor();
    await view.server.evaluate((field) => {
      field.focus();
      for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...composing })
        );
      }
    });
    await view.page.waitForTimeout(200);
    assert.equal((await view.asked('auth.discover')).length, 1);
    await view.server.press('Enter');
    await eventually(async () => (await view.asked('auth.discover')).length, 2);
  });

  check(
    'on a page of a Dirac server it says what single sign-on does not hide',
    { start: { servers }, at: '/login/both.example', before: servedByDirac },
    async (view) => {
      const said = view.page.getByTestId('sso-from-this-device');
      await said.waitFor();
      assert.match(await said.innerText(), /see this device's IP address while you sign in/);
      await view.link('Register').click();
      await view.confirm.waitFor();
      await said.waitFor();
      await view.open('/login/example.org');
      await eventually(() => view.button('Continue with Lantern').count(), 0);
      assert.equal(await said.count(), 0);
    }
  );

  check('a login goes on while its answer is late', { start: { servers } }, async (view) => {
    const { page } = view;
    await view.play('hold', 'auth.loginPassword');
    await view.username.fill('robin');
    await view.password.fill(PASSWORD);
    await view.password.press('Enter');
    await page.getByRole('status', { name: 'Signing in' }).waitFor();
    assert.equal(await view.button('Sign In').isEnabled(), false);
    // However often it is pressed, it is sent once.
    await page.keyboard.press('Enter');
    await view.button('Sign In').click({ force: true });
    await page.waitForTimeout(100);
    assert.equal((await view.asked('auth.loginPassword')).length, 1);
    await view.play('release', 'auth.loginPassword');
    await view.inside();
    assert.deepEqual(await view.play('listed'), [ROBIN]);
  });

  check(
    'a login whose page was left meanwhile opens the account all the same',
    { start: { servers } },
    async (view) => {
      await view.play('hold', 'auth.loginPassword');
      await view.logIn();
      await view.page.getByRole('status', { name: 'Signing in' }).waitFor();
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(() => view.at(), '/login/other.example');
      await view.username.waitFor();
      await view.play('release', 'auth.loginPassword');
      await view.inside();
      assert.equal(await view.at(), '/home/');
    }
  );

  check(
    'one answered in the moment its page goes opens it as well',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const holds = ['auth.loginPassword', 'auth.discover other.example'];
      for (const order of [holds, holds.toReversed()]) {
        for (const what of holds) await view.play('hold', what);
        await view.logIn();
        await page.getByRole('status', { name: 'Signing in' }).waitFor();
        await view.server.fill('other.example');
        await view.server.press('Enter');
        await eventually(async () => (await view.asked('auth.discover')).length, 2);
        await page.evaluate((both) => both.forEach((one) => window.signIn.release(one)), order);
        await view.inside();
        // Anew, as nobody signed in here yet.
        await page.evaluate(() => window.localStorage.clear());
        await view.open('/login/example.org');
        await page.reload();
        await view.username.waitFor();
      }
    }
  );

  check(
    'one whose account still starts as its page is left opens it too',
    { start: { servers } },
    async (view) => {
      await view.play('hold', 'started');
      await view.logIn();
      await view.page.waitForTimeout(200);
      assert.deepEqual((await view.asked('auth.loginPassword')).length, 1);
      await view.server.fill('both.example');
      await view.server.press('Enter');
      await view.button('Continue with Lantern').waitFor();
      await view.play('release', 'started');
      await view.inside();
      assert.equal(await view.at(), '/home/');
    }
  );

  check(
    'of two sign-ins sent one after the other the later one opens',
    { at: '/register/example.org', start: { servers } },
    async (view) => {
      const { page } = view;
      const ended = async () => (await view.asked('accounts.remove')).map(({ reason }) => reason);
      await view.confirm.waitFor();
      await view.link('Sign In').click();
      await view.button('Sign In').waitFor();
      // The first is not answered yet, and the account of the second still starts.
      await view.play('hold', 'auth.loginPassword example.org');
      await view.logIn('robin');
      await page.getByRole('status', { name: 'Signing in' }).waitFor();
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(() => view.at(), '/login/other.example');
      await eventually(() => view.button('Sign In').isEnabled(), true);
      await view.play('hold', 'started');
      await view.logIn('wren');
      await eventually(async () => (await view.asked('auth.loginPassword')).length, 2);
      await page.waitForTimeout(200);
      await view.play('release', 'auth.loginPassword example.org');
      await eventually(ended, ['abandonedLogin']);
      await page.waitForTimeout(200);
      assert.equal(await view.at(), '/login/other.example');
      // A registration is sent after both.
      await page.goBack();
      await page.goBack();
      await eventually(() => view.at(), '/register/example.org');
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.password.fill('long enough');
      await view.confirm.fill('long enough');
      await view.button('Register').click();
      await eventually(ended, ['abandonedLogin', 'abandonedLogin']);
      await view.play('release', 'started');
      await view.inside();
      assert.equal(await view.at(), '/home/');
      assert.deepEqual(
        (await view.play('listed')).filter((one) => !one.startsWith('pending:')),
        ['@fern:example.org']
      );
    }
  );

  check(
    'a sign-in opens once the one sent after it was refused',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const [first, second] = ['example.org', 'other.example'].map(
        (server) => `auth.loginPassword ${server}`
      );
      // The first is answered before the second, and after it.
      for (const order of [
        [first, second],
        [second, first],
      ]) {
        await view.play('hold', first);
        await view.play('hold', second);
        await view.logIn('robin');
        await page.getByRole('status', { name: 'Signing in' }).waitFor();
        await view.server.fill('other.example');
        await view.server.press('Enter');
        await eventually(() => view.at(), '/login/other.example');
        await eventually(() => view.button('Sign In').isEnabled(), true);
        await view.logIn('wren', 'horse');
        await eventually(async () => (await view.asked('auth.loginPassword')).length, 2);
        await view.play('release', order[0]);
        if (order[0] === second) {
          await eventually(() => view.alerts(), ['Incorrect username or password.']);
        } else await page.waitForTimeout(200);
        assert.equal(await view.at(), '/login/other.example');
        await view.play('release', order[1]);
        await view.inside();
        assert.deepEqual(await view.asked('accounts.remove'), []);
        assert.deepEqual(
          (await view.play('listed')).filter((one) => !one.startsWith('pending:')),
          ['@robin:example.org']
        );
        // Anew, as nobody signed in here yet.
        await page.evaluate(() => window.localStorage.clear());
        await view.open('/login/example.org');
        await page.reload();
        await view.username.waitFor();
      }
    }
  );

  check(
    'a sign-in opens while the one before it is still being signed out',
    { start: { servers } },
    async (view) => {
      await view.play('hold', 'accounts.remove');
      await view.play('hold', 'auth.loginPassword example.org');
      await view.play('hold', 'auth.loginPassword other.example');
      await view.logIn('robin');
      await view.page.getByRole('status', { name: 'Signing in' }).waitFor();
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(() => view.button('Sign In').isEnabled(), true);
      await view.logIn('wren');
      await eventually(async () => (await view.asked('auth.loginPassword')).length, 2);
      await view.play('release', 'auth.loginPassword example.org');
      await view.page.waitForTimeout(200);
      await view.play('release', 'auth.loginPassword other.example');
      await view.inside();
      assert.equal((await view.asked('accounts.remove')).length, 1);
      await view.play('release', 'accounts.remove');
      await eventually(
        async () => (await view.play('listed')).filter((one) => !one.startsWith('pending:')),
        ['@wren:example.org']
      );
    }
  );

  check(
    'Back and Forward go through the pages, and out of the app once signed in',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      await view.username.waitFor();
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.link('Sign In').click();
      await view.button('Sign In').waitFor();
      await view.link('Forgot password?').click();
      await view.button('Reset Password').waitFor();
      await page.goBack();
      await eventually(() => view.at(), '/login/example.org');
      await page.goBack();
      await eventually(() => view.at(), '/register/example.org');
      await view.confirm.waitFor();
      await page.goForward();
      await eventually(() => view.at(), '/login/example.org');
      await view.server.fill('both.example');
      await view.server.press('Enter');
      await view.button('Continue with Lantern').waitFor();
      await view.username.fill('robin');
      await page.goBack();
      await eventually(() => view.at(), '/login/example.org');
      await eventually(() => view.server.inputValue(), 'example.org');
      assert.equal(await view.username.inputValue(), 'robin');
      await page.goForward();
      await view.button('Continue with Lantern').waitFor();
      assert.equal(await view.username.inputValue(), 'robin');
      await page.goBack();
      await eventually(() => view.at(), '/login/example.org');
      await eventually(() => view.button('Continue with Lantern').count(), 0);
      await view.logIn();
      await view.inside();
      await eventually(() => view.at(), '/home/');
      await page.goBack();
      await eventually(() => page.url(), BEFORE);
      await page.goForward();
      await view.inside();
      assert.equal(await view.at(), '/home/');
    }
  );

  check(
    'the page one asked for opens after signing in, also after a reload',
    { at: '/home/!harbor:example.org' },
    async (view) => {
      await eventually(() => view.at(), '/login/example.org');
      await view.username.waitFor();
      await view.page.reload();
      await view.logIn();
      await view.page.getByTestId('room-title').filter({ hasText: 'Harbor Plans' }).waitFor();
      assert.equal(await view.at(), '/home/!harbor:example.org');
      await view.page.reload();
      await view.page.getByTestId('room-title').filter({ hasText: 'Harbor Plans' }).waitFor();
    }
  );

  check(
    'a reload in the middle begins anew at the same page',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      await view.server.fill('both.example');
      await view.server.press('Enter');
      await view.button('Continue with Lantern').waitFor();
      await view.play('hold', 'auth.loginPassword');
      await view.logIn();
      await page.getByRole('status', { name: 'Signing in' }).waitFor();
      await page.reload();
      await view.button('Continue with Lantern').waitFor();
      assert.equal(await view.at(), '/login/both.example');
      await view.logIn();
      await view.inside();
    }
  );

  check(
    'a browser that stores nothing signs in',
    { at: '/home/!harbor:example.org', before: noStorage },
    async (view) => {
      await view.username.waitFor();
      await view.logIn('robin', 'horse');
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      await view.logIn();
      await view.inside();
      await view.page.getByTestId('room-title').filter({ hasText: 'Harbor Plans' }).waitFor();
    }
  );

  check('the keyboard alone signs in', { start: { servers } }, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    await view.username.waitFor();
    const passed = [];
    for (let step = 0; step < 9; step += 1) {
      await keyboard.press('Tab');
      passed.push(await view.focused());
    }
    assert.deepEqual(passed, [
      'Homeserver',
      'Choose homeserver',
      'Username',
      'Username help',
      'Forgot password?',
      'Password',
      'Show password',
      'Sign In',
      'Register',
    ]);
    // The hint opens and goes, and the focus is where it was.
    await view.button('Username help').focus();
    await keyboard.press('Enter');
    await over.getByText('user123@example.org').waitFor();
    await keyboard.press('Escape');
    await over.getByText('user123@example.org').waitFor({ state: 'detached' });
    await eventually(() => view.focused(), 'Username help');
    // The hint gives the focus back once more as it is gone.
    await page.waitForTimeout(100);
    // Enter with a field left out goes to that field.
    await view.username.focus();
    await keyboard.type('robin');
    await keyboard.press('Enter');
    await eventually(() => view.focused(), 'Password');
    await keyboard.type(PASSWORD);
    await keyboard.press('Tab');
    await keyboard.press('Enter');
    assert.equal(await view.password.getAttribute('type'), 'text');
    await view.button('Hide password').press('Enter');
    assert.equal(await view.password.getAttribute('type'), 'password');
    assert.deepEqual(await typed(view), ['robin', PASSWORD]);
    await view.password.press('Enter');
    await view.inside();
  });

  check('the page tells a screen reader what it is and what goes on', {}, async (view) => {
    const { page } = view;
    await view.username.waitFor();
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'Sign in');
    assert.equal(await page.getByRole('main').count(), 1);
    await view.play('hold', 'auth.discover');
    await view.server.press('Enter');
    await page.getByRole('status', { name: 'Looking for the homeserver…' }).waitFor();
    await view.play('release', 'auth.discover');
    await page.getByRole('status').waitFor({ state: 'detached' });
    // Every control has a name.
    const nameless = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input, button, a'))
        .filter(
          (one) =>
            !one.ariaLabel &&
            !one.innerText?.trim() &&
            !(one instanceof HTMLInputElement && one.labels?.length)
        )
        .map((one) => one.outerHTML.slice(0, 120))
    );
    assert.deepEqual(nameless, []);
  });

  check('a password manager and a phone’s keyboard know the fields', {}, async (view) => {
    const fields = () =>
      view.page.evaluate(() =>
        Array.from(document.querySelectorAll('form input:not([type="checkbox"])'))
          .filter((one) => one instanceof HTMLInputElement)
          .map((one) => [
            one.name,
            one.type,
            one.getAttribute('autocomplete'),
            // None for a field whose kind says it.
            one.type === 'text' ? `${one.autocapitalize} ${one.spellcheck}` : '',
          ])
      );
    await view.username.waitFor();
    assert.deepEqual(await fields(), [
      ['usernameInput', 'text', 'username', 'none false'],
      ['passwordInput', 'password', 'current-password', ''],
    ]);
    // A password that is shown is not taken for words either.
    await view.button('Show password').click();
    assert.deepEqual((await fields())[1], [
      'passwordInput',
      'text',
      'current-password',
      'none false',
    ]);
    await view.play('offer', 'example.org', {
      flows: [['m.login.registration_token', 'm.login.email.identity']],
    });
    await view.link('Register').click();
    await view.confirm.waitFor();
    assert.deepEqual(await fields(), [
      ['usernameInput', 'text', 'username', 'none false'],
      ['passwordInput', 'password', 'new-password', ''],
      ['confirmPasswordInput', 'password', 'new-password', ''],
      ['tokenInput', 'text', 'off', 'none false'],
      ['emailInput', 'email', 'email', ''],
    ]);
    await view.open('/reset-password/example.org');
    await view.button('Reset Password').waitFor();
    assert.deepEqual(await fields(), [
      ['emailInput', 'email', 'email', ''],
      ['passwordInput', 'password', 'new-password', ''],
      ['confirmPasswordInput', 'password', 'new-password', ''],
    ]);
  });

  for (const colorScheme of ['light', 'dark']) {
    check(
      `everything fits at every width, in the ${colorScheme} theme`,
      {
        screen: { colorScheme },
        start: { servers: { 'example.org': { sso: [ONE], qrLogin: { show: true } } } },
      },
      async (view) => {
        const { page } = view;
        const outside = () =>
          page.evaluate(() => {
            const width = document.documentElement.clientWidth;
            const all = Array.from(document.querySelectorAll('main input, main button, main a'));
            return all
              .filter((one) => {
                const { left, right } = one.getBoundingClientRect();
                // Words in a line have no width of their own.
                const cut = one.clientWidth > 0 && one.scrollWidth > one.clientWidth + 1;
                return left < 0 || right > width || cut;
              })
              .map((one) => one.ariaLabel ?? one.innerText)
              .concat(document.documentElement.scrollWidth > width ? ['the page'] : []);
          });
        for (const path of ['login', 'register', 'reset-password']) {
          await view.open(`/${path}/example.org`);
          await view.page.locator('main form').waitFor();
          for (const width of [320, 390, 600, 768, 1024, 1920]) {
            await page.setViewportSize({ width, height: 700 });
            await page.waitForTimeout(30);
            assert.deepEqual(await outside(), [], `${path} at ${width}`);
            // The last control can be reached.
            await view.page.locator('main a, main button').last().scrollIntoViewIfNeeded();
          }
        }
        const background = await page.evaluate(() => {
          let at = document.querySelector('main');
          while (at && getComputedStyle(at).backgroundColor === 'rgba(0, 0, 0, 0)') {
            at = at.parentElement;
          }
          return getComputedStyle(at ?? document.body)
            .backgroundColor.match(/\d+/g)
            .map(Number);
        });
        assert.equal(background[0] > 128, colorScheme === 'light', String(background));
      }
    );
  }

  check(
    'behind the desktop app’s proxy nobody is sent to a browser that does not use it unasked',
    {
      start: { servers, capabilities: ['ssoLoopback'] },
      before: behindProxy,
      at: '/login/both.example',
    },
    async (view) => {
      await view.button('Continue with Lantern').click();
      await view.text('Single Sign-On and Your Proxy').waitFor();
      assert.deepEqual(await view.asked('auth.loginSso'), []);
      await view.button('Cancel').click();
      await view.text('Single Sign-On and Your Proxy').waitFor({ state: 'detached' });
      assert.deepEqual(await view.asked('auth.loginSso'), []);

      // The app's own window cannot open: said, and still no browser.
      await view.page.evaluate(() => {
        window.proxiedShell.noWindow = true;
      });
      await view.button('Continue with Lantern').click();
      await view.button('Sign In Inside Dirac').click();
      await eventually(
        () => view.alerts(),
        ['Token sign-in\n\nThe sign-in window cannot open: no proxy on this system.']
      );
      assert.deepEqual(await view.asked('auth.loginSso'), []);

      await view.page.evaluate(() => {
        window.proxiedShell.noWindow = false;
      });
      await view.button('Continue with Lantern').click();
      await view.button('Sign In Inside Dirac').click();
      await view.inside();
      const [, { url, back }] = await view.page.evaluate(() => window.proxiedShell.opened);
      assert.match(back, /^http:\/\/127\.0\.0\.1\/dirac-sso\/[0-9a-f-]{36}$/);
      assert.equal(new URL(url).searchParams.get('redirectUrl'), back);
      assert.deepEqual(await view.asked('auth.loginSso'), []);
    }
  );

  check('at a larger text size the page stands as in a smaller window', {}, async (view) => {
    const { page } = view;
    const stands = (by) =>
      page.evaluate(
        (scale) =>
          [...document.querySelectorAll('main > *, main h1, main form button[type="submit"]')].map(
            (one) => {
              const { left, top, width, height } = one.getBoundingClientRect();
              return [left, top, width, height].map((px) => Math.round(px / scale));
            }
          ),
        by
      );
    const submit = page.locator('main form button[type="submit"]').first();
    const zoomed = async (pageZoom) => {
      await page.evaluate((zoom) => {
        localStorage.setItem('settings', JSON.stringify({ pageZoom: zoom }));
      }, pageZoom);
      await page.reload();
      await submit.waitFor();
    };
    // Side by side, side by side in a low window, and one below the other.
    const windows = [
      [1500, 1200],
      [1500, 960],
      [1050, 1200],
    ];
    await submit.waitFor();
    const usual = [];
    for (const [width, height] of windows) {
      await page.setViewportSize({ width: width / 1.5, height: height / 1.5 });
      await page.waitForTimeout(200);
      usual.push(await stands(1));
    }
    assert.ok(usual[0][0][0] < usual[0][1][0] - 100, 'side by side');
    assert.ok(usual[2][0][1] < usual[2][1][1] - 40, 'one below the other');
    await zoomed(150);
    for (const [index, [width, height]] of windows.entries()) {
      await page.setViewportSize({ width, height });
      await eventually(
        async () =>
          (
            await stands(1.5)
          ).every((box, at) => box.every((px, side) => Math.abs(px - usual[index][at][side]) <= 2)),
        true,
        `${width} by ${height}`
      );
    }
  });
});
