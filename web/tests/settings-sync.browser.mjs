// The settings that follow an account, in the real app against a real
// homeserver, with a browser per device: what a device had chosen goes to its
// account, a new device takes it over, a change shows on every other device
// and in every tab, what was changed out of the homeserver's reach comes
// together, two devices set up differently that start with this at the same
// moment each keep their screen until the user chooses, a second account
// changes nothing, and after the last sign-out the look alone stays. What the
// homeserver must not read goes there encrypted, and a new device keeps to
// its careful side until it is verified. Every frame's theme is recorded:
// none may show another than the one that holds.
// The requests are counted: one write for one round of changes, and none that
// reads the settings. It needs what the `app` suite needs
// and three accounts that keep no settings yet, the third without an
// encryption identity; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { answerConfig } from './support/clientConfig.mjs';
import { faultProxy } from './support/faultProxy.mjs';
import {
  continueForNow,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  updatedFrom,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { closeSettings, logOut, openPage, openSettings } from './support/openSettings.mjs';
import { HIDE_SECRETS, captureFailure } from './support/secrets.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const PREFERENCES = 'chat.dirac.preferences';
const PRIVATE = 'chat.dirac.private';
/** Longer than a change waits before it is written, with the write itself. */
const WRITTEN = 5_000;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const errors = [];
/** Said when a check fails: a network that changes takes the page's files with it. */
const unloaded = new Set();
const open = [];
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const step = (what, seen) => console.log(`ok ${what}${seen ? ` ${JSON.stringify(seen)}` : ''}`);

/** Records which theme each frame showed, and when that changed. */
const recordLooks = () => {
  const looks = [];
  Object.assign(window, { looks });
  const look = () => {
    const { classList } = document.documentElement;
    const theme = ['dark', 'light'].find((name) => classList.contains(`${name}-theme`));
    if (theme && looks.at(-1)?.theme !== theme) {
      const signedIn = !!document.querySelector('[data-testid="account-tab"]');
      looks.push({ theme, signedIn, at: Math.round(performance.now()) });
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const looksOf = (page) => page.evaluate(() => /** @type {any} */ (window).looks);

/**
 * A device: a browser of its own, which reaches the homeserver through a
 * proxy that lists its requests and can be out of reach. With `goesOn` it
 * answers the sign-in's prompt by itself, whenever that comes.
 */
const openDevice = async (name, { goesOn = true } = {}) => {
  const proxy = await faultProxy(homeserver);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // Not by a route, which WebKit asks only for some of the requests.
  await answerConfig(context, {
    defaultHomeserver: 0,
    homeserverList: [proxy.url],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  });
  await context.addInitScript(recordLooks);
  const tab = async () => {
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('requestfailed', (request) => {
      if (!request.url().startsWith(base)) return;
      unloaded.add(`${name}: a file of the page did not load: ${request.failure()?.errorText}`);
    });
    await keepLinkPreviewsOff(page);
    if (goesOn) await goOnUnverified(page);
    return page;
  };
  const page = await tab();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  const one = {
    name,
    context,
    proxy,
    page,
    tab,
    goAway: () => {
      proxy.faults = { resetShare: 1 };
      proxy.drop();
    },
    comeBack: () => {
      proxy.faults = {};
    },
    /** Its writes of the settings so far. */
    writes: (event = PREFERENCES) =>
      proxy.log.filter(({ method, path }) => method === 'PUT' && path.endsWith(event)).length,
  };
  open.push(one);
  return one;
};

const signIn = async ({ page }, { user, password }) => {
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('account-tab').waitFor(PATIENCE);
};

const change = (page, values) =>
  page.evaluate(async (all) => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    settings.setAll(all);
  }, values);

/**
 * Makes a device that is signed in one of an earlier version, which kept
 * `values` in the page's storage and knew of no settings in accounts. This
 * version starts there with the next load.
 */
const comesFromEarlier = async ({ page }, values) => {
  const kept = await page.evaluate(async (all) => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    settings.device.setAll(all);
    return localStorage.getItem('settings');
  }, values);
  // Another document of the same origin: no page of the app writes meanwhile.
  await page.goto(`${base}/config.json`);
  await page.evaluate((text) => {
    Object.keys(localStorage)
      .filter((key) => key.startsWith('settingsOf'))
      .forEach((key) => localStorage.removeItem(key));
    localStorage.setItem('settings', text);
  }, kept);
};
const startsApp = async ({ page }) => {
  await page.goto(`${base}/`);
  await page.getByTestId('account-tab').waitFor(PATIENCE);
};

const shown = (page, names) =>
  page.evaluate(async (all) => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    return Object.fromEntries(all.map((name) => [name, settings.get(name)]));
  }, names);

const setOf = (page) =>
  page.evaluate(async () => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    return settings.setInfo('you');
  });

/** Waits until a page shows `wanted`, and says how long that took. */
const shows = async (page, wanted, what) => {
  const from = Date.now();
  let now;
  await eventually(async () => {
    now = await shown(page, Object.keys(wanted));
    return JSON.stringify(now) === JSON.stringify(wanted);
  }, PATIENCE).catch(() => {
    throw new Error(`${what}: ${JSON.stringify(now)} instead of ${JSON.stringify(wanted)}`);
  });
  return Date.now() - from;
};

const stateIs = async (page, state, what) => {
  let now;
  await eventually(async () => {
    now = await setOf(page);
    return now.state === state;
  }, PATIENCE).catch(() => {
    throw new Error(`${what}: ${JSON.stringify(now)} instead of ${state}`);
  });
  return now;
};

/** The name of settings a device gives an account now (`doc::set_name`). */
const setName = () => `${Date.now().toString(36).padStart(9, '0')}abcdefg`;

/**
 * Notes what a page takes for `activity` of an account from the moment it
 * knows of it, and whether its backend had said anything by then.
 */
const watchActivity = (page, account) =>
  page.evaluate(async (one) => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    const seen = [];
    Object.assign(window, { activitySeen: seen });
    settings.subscribe('activity', () => {
      const state = settings.layer?.state;
      if (!state?.kept.has(one)) return;
      const now = { shown: settings.get('activity', one), said: state.known.has(one) };
      if (JSON.stringify(seen.at(-1)) !== JSON.stringify(now)) seen.push(now);
    });
  }, account);
const activityOf = (page) => page.evaluate(() => /** @type {any} */ (window).activitySeen);

/** What an account keeps, or nothing. */
const keptBy = (who) =>
  who.getAccountData(PREFERENCES).then(
    ({ s }) => Object.fromEntries(Object.entries(s ?? {}).map(([name, { v }]) => [name, v])),
    () => undefined
  );
const keeps = async (who, wanted, what) => {
  let now;
  await eventually(async () => {
    now = await keptBy(who);
    return now && Object.entries(wanted).every(([name, value]) => now[name] === value);
  }, PATIENCE).catch(() => {
    throw new Error(`${what}: ${JSON.stringify(now)} instead of ${JSON.stringify(wanted)}`);
  });
};

const oneAccount = async (me) => {
  assert.equal(await keptBy(me), undefined, 'the account keeps no settings before this');

  // What a device had chosen before this goes to its account, in one write,
  // and does not say when it was chosen: that is not known.
  const chosen = { theme: 'dark', monochrome: true, messageSpacing: '200' };
  const first = await openDevice('first');
  await signIn(first, accounts[0]);
  await comesFromEarlier(first, chosen);
  await startsApp(first);
  await keeps(me, chosen, 'the account has what the first device had chosen');
  const { s: entries } = await me.getAccountData(PREFERENCES);
  assert.deepEqual(Object.keys(entries).sort(), Object.keys(chosen).sort(), 'and only that');
  assert.ok(
    Object.values(entries).every(({ t }) => t === 0),
    'without a time'
  );
  await shows(first.page, chosen, 'the first device goes on as it was');
  await stateIs(first.page, 'together', 'the first device');
  await pause(WRITTEN);
  assert.equal(first.writes(), 1, 'one write for all of it');
  step('what a device had chosen goes to its account');

  // A new device takes it over and writes nothing, also of what was chosen
  // on it while nobody was signed in.
  const second = await openDevice('second');
  await change(second.page, { showMembership: false, messageSpacing: '0' });
  await signIn(second, accounts[0]);
  await shows(
    second.page,
    { ...chosen, showMembership: true },
    'a new device shows what the account has'
  );
  const signedInLooks = (await looksOf(second.page)).filter(({ signedIn }) => signedIn);
  assert.ok(
    signedInLooks.length <= 1,
    `its rooms never showed another look: ${JSON.stringify(signedInLooks)}`
  );
  await second.page.reload();
  await second.page.getByTestId('account-tab').waitFor(PATIENCE);
  await pause(1_000);
  assert.deepEqual(
    (await looksOf(second.page)).map(({ theme }) => theme),
    ['dark'],
    'from the first frame after a reload'
  );
  assert.equal(second.writes(), 0, 'and writes nothing');
  step('a new device takes it over');

  // A change shows on the other device, and in every tab of this one.
  const tab = await first.tab();
  await tab.goto(first.page.url());
  await tab.getByTestId('account-tab').waitFor(PATIENCE);
  await shows(tab, chosen, 'a second tab shows the same');
  const before = second.writes();
  await change(second.page, { monochrome: false });
  await change(second.page, { mentionNames: true });
  const took = await shows(
    first.page,
    { monochrome: false, mentionNames: true },
    'a change reaches the other device'
  );
  await shows(tab, { monochrome: false, mentionNames: true }, 'and its second tab');
  await pause(WRITTEN);
  assert.equal(second.writes() - before, 1, 'two changes at once are one write');
  await change(tab, { monochrome: true });
  await shows(first.page, { monochrome: true }, 'a change in one tab shows in the other');
  await shows(second.page, { monochrome: true }, 'and on the other device');
  step('a change shows everywhere', { ms: took });

  // Out of the homeserver's reach on one device, changes on both: of
  // different settings both hold, of the same one the later.
  second.goAway();
  await change(second.page, { markdown: false, messageSpacing: '300' });
  await change(first.page, { pictureNameColors: true });
  await keeps(me, { pictureNameColors: true }, 'the first device goes on writing');
  await pause(1_000);
  await change(first.page, { messageSpacing: '500' });
  await keeps(me, { messageSpacing: '500' }, 'also what the second changed');
  await second.page.reload();
  await second.page.getByTestId('account-tab').waitFor(PATIENCE);
  await shows(
    second.page,
    { markdown: false, messageSpacing: '300' },
    'what was changed out of reach is there after a reload'
  );
  second.comeBack();
  const merged = { markdown: false, messageSpacing: '500', pictureNameColors: true, theme: 'dark' };
  await shows(second.page, merged, 'the second device has both');
  await shows(first.page, merged, 'and so has the first');
  await keeps(me, merged, 'and the account');
  step('changes made out of reach come together');

  const everywhere = await Promise.all([first.page, tab, second.page].map(looksOf));
  everywhere
    .map((looks) => looks.map(({ theme }) => theme))
    .forEach((themes) => {
      assert.deepEqual(themes.slice(-1), ['dark']);
      assert.ok(themes.length <= 2, `no other look in between: ${JSON.stringify(themes)}`);
    });
  await tab.close();
  return { first, second, merged };
};

/** Two devices with choices of their own start with this at the same moment. */
const twoAtOnce = async (me) => {
  const own = [
    { theme: 'dark', messageSpacing: '100' },
    { theme: 'light', messageSpacing: '300' },
  ];
  const pair = await Promise.all(['left', 'right'].map((name) => openDevice(name)));
  await Promise.all(
    pair.map(async (one, index) => {
      await signIn(one, accounts[1]);
      await comesFromEarlier(one, own[index]);
    })
  );
  assert.equal(await keptBy(me), undefined, 'nothing is kept before either starts');
  await Promise.all(pair.map(startsApp));
  // One of them gave the account its settings; the other is asked.
  let states = [];
  await eventually(async () => {
    states = await Promise.all(pair.map(({ page }) => setOf(page)));
    return (
      states
        .map(({ state }) => state)
        .sort()
        .join() === 'together,undecided'
    );
  }, PATIENCE).catch(() => {
    throw new Error(`one gives and one is asked: ${JSON.stringify(states)}`);
  });
  await pause(WRITTEN);
  await Promise.all(
    pair.map(({ page, name }, index) => shows(page, own[index], `the ${name} one's screen stays`))
  );
  const asked = states.findIndex(({ state }) => state === 'undecided');
  assert.deepEqual([...states[asked].differs].sort(), ['messageSpacing', 'theme']);
  await keeps(me, own[1 - asked], 'the account has those of the one that gave');
  step('two devices start at the same moment', { asked: pair[asked].name });

  // What is changed before the choice stays here, and after "keep apart" too.
  const { page } = pair[asked];
  const other = pair[1 - asked].page;
  await page.evaluate(async () => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    settings.actsOf('you').keepApart();
  });
  await stateIs(page, 'apart', 'the one asked keeps its own');
  await change(page, { monochrome: true });
  await pause(WRITTEN);
  assert.equal((await keptBy(me)).monochrome, undefined, 'the account does not hear of it');
  await change(other, { pictureNameColors: true });
  await keeps(me, { pictureNameColors: true }, 'the other goes on');
  await shows(
    page,
    { ...own[asked], pictureNameColors: false, monochrome: true },
    'and it changes nothing'
  );

  await page.evaluate(async () => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    settings.actsOf('you').join();
  });
  await stateIs(page, 'together', 'it goes by the account from then on');
  await shows(
    page,
    { ...own[1 - asked], pictureNameColors: true, monochrome: false },
    'with all the account has'
  );
  step('it keeps its own, and then the same everywhere');

  // Closed while another device's settings took the place of these: at the
  // next start no frame shows those, and the user is asked.
  await pair[1 - asked].context.close();
  // Something the user chose here: one that only follows is not asked.
  await change(page, { mentionNames: true });
  await keeps(me, { mentionNames: true }, 'a choice made here goes up');
  const mine = { ...own[1 - asked], mentionNames: true };
  const theirs = {
    theme: { v: own[asked].theme, t: 0 },
    messageLayout: { v: 'compact', t: 0 },
  };
  await page.goto('about:blank');
  await me.setAccountData(PREFERENCES, { v: 1, set: setName(), s: theirs });
  await page.goto(`${base}/`);
  await page.getByTestId('account-tab').waitFor(PATIENCE);
  await stateIs(page, 'undecided', 'the one that was away is asked');
  await shows(page, { ...mine, messageLayout: 'modern' }, 'its screen stays');
  assert.deepEqual(
    (await looksOf(page)).map(({ theme }) => theme),
    [mine.theme],
    'in every frame'
  );
  step('settings that took the place of these are asked about');
  await pair[asked].context.close();
};

/** What a device had stored is damaged: it goes by the account, and says so once. */
const startedOver = async ({ page }, account, merged) => {
  await page.goto(`${base}/manifest.json`);
  const cut = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const opened = indexedDB.open('dirac-app');
        opened.onerror = () => reject(opened.error);
        opened.onsuccess = () => {
          const done = opened.result.transaction('values', 'readwrite');
          const values = done.objectStore('values');
          const keys = values.getAllKeys();
          let count = 0;
          keys.onsuccess = () =>
            keys.result
              .filter((key) => String(key).startsWith('settings/'))
              .forEach((key) => {
                count += 1;
                values.put('{"user":', key);
              });
          done.onerror = () => reject(done.error);
          done.oncomplete = () => {
            opened.result.close();
            resolve(count);
          };
        };
      })
  );
  assert.equal(cut, 1, 'the one record of this device');
  const start = async () => {
    await page.goto(`${base}/`);
    await page.getByTestId('account-tab').waitFor(PATIENCE);
    await shows(page, merged, 'it shows what the account has');
    await stateIs(page, 'together', 'and goes by it');
  };
  const said = page.getByText(
    'Dirac couldn’t read this device’s settings, so it used the settings saved in your account.',
    { exact: true }
  );
  await start();
  const settings = await openSettings(page, undefined, PATIENCE);
  await said.waitFor(PATIENCE);
  await page.screenshot({ path: 'tmp/settings-sync-started-over.png' });
  await openPage(page, 'Privacy', PATIENCE);
  await said.waitFor(PATIENCE);
  await settings.getByRole('button', { name: 'OK', exact: true }).click(PATIENCE);
  await said.waitFor({ state: 'detached', ...PATIENCE });
  await closeSettings(page, PATIENCE);
  await start();
  await openSettings(page, 'Privacy', PATIENCE);
  await pause(1_000);
  assert.equal(await said.count(), 0, 'said once');
  await closeSettings(page, PATIENCE);
  assert.equal((await setOf(page)).keptIn, account);
  step('a device whose stored settings are damaged goes by the account');
};

/** A second account on a device whose settings are kept in the first. */
const secondAccount = async ({ page, proxy }, mine, merged, other) => {
  const from = proxy.log.length;
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await dialog.locator('input[name="usernameInput"]').fill(accounts[1].user);
  await dialog.locator('input[name="passwordInput"]').fill(accounts[1].password);
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await setOf(page)).others.length > 0, PATIENCE);
  await shows(page, merged, 'the screen stays as it was');
  const set = await setOf(page);
  assert.equal(set.keptIn, mine, 'the settings stay in the first account');
  assert.deepEqual(set.others, [{ account: other, seen: false }], 'the other is told of');
  await pause(WRITTEN);
  assert.deepEqual(
    proxy.log
      .slice(from)
      .filter(({ method, path }) => method === 'PUT' && path.includes('chat.dirac')),
    [],
    'and nothing is written for it'
  );
  step('a second account changes nothing');
};

/** `keptIn`, the account the settings are kept in, signs out first. */
const signOutAll = async ({ page }, merged, keptIn) => {
  // The servers go with the account they are kept in; the time zone is this
  // device's, whoever is signed in.
  const zone = 'America/Chicago';
  await change(page, { timeZone: zone, exploreServers: ['one.example'] });
  await page
    .locator(`[data-testid="account-group"][data-account="${keptIn}"]`)
    .getByTestId('account-home')
    .click(PATIENCE);
  await page.waitForFunction(
    (account) => document.documentElement.dataset.account === account,
    keptIn,
    PATIENCE
  );
  for (let left = 2; left > 0; left -= 1) {
    /* eslint-disable no-await-in-loop */
    await logOut(page, PATIENCE);
    await page.getByTestId('logout-dialog').waitFor({ state: 'detached', ...PATIENCE });
    await eventually(async () => (await setOf(page)).keptIn !== keptIn, PATIENCE);
    await shows(page, { ...merged, timeZone: zone, exploreServers: [] }, 'the look stays');
    if (left === 2) {
      // The other account looks different, and the user goes by it.
      await stateIs(page, 'undecided', 'the other account is compared');
      await page.evaluate(async () => {
        const { settings } = await import('/src/app/state/preferences/store.ts');
        settings.actsOf('you').join();
      });
      await stateIs(page, 'together', 'the user goes by the other account');
      await pause(WRITTEN);
      await shows(page, { timeZone: zone }, 'the time zone of this device stays');
      await change(page, merged);
    }
    /* eslint-enable no-await-in-loop */
  }
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await stateIs(page, 'alone', 'nobody is signed in');
  await shows(page, merged, 'the look stays on the login page');
  const kept = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  accounts.slice(0, 2).forEach(({ user }) => {
    assert.ok(!kept.includes(`settingsOf@${user}`), 'nothing of an account is left');
  });
  const { you } = JSON.parse(JSON.parse(kept).settingsOfYou);
  assert.ok(
    Object.values(you.own).every((entry) => !('at' in entry)),
    'nor when something was changed'
  );
  step('after the last sign-out the look alone stays');
};

const infoOf = (page, name) =>
  page.evaluate(async (one) => {
    const { settings } = await import('/src/app/state/preferences/store.ts');
    const { careful, locked, kept } = settings.info(one);
    return { careful, locked, kept };
  }, name);

const verifyWith = async (page, key) => {
  await page.getByTestId('recovery-tab').click(PATIENCE);
  const verify = page.getByTestId('recovery-dialog');
  await verify.locator('input[name="keyInput"]').fill(key, PATIENCE);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  await verify.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await verify.getByRole('button', { name: 'Done', exact: true }).click();
};

/**
 * The question about link previews in encrypted rooms, answered with no on a
 * device that is not verified while the account says yes, which that device
 * cannot read: the answer holds there at once and after a start, and is the
 * account's once the device is verified.
 */
const answeredUnverified = async (me, yes, alsoYes, key) => {
  const room = await me.createRoom({
    name: 'Tides',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const write = (text) => me.send(room, `${text}: https://tides.example/${text}`);
  const opened = async (page, text) => {
    const row = page.locator(`[data-room-id="${room}"]`);
    await row.getByText('Tides', { exact: true }).first().click(PATIENCE);
    await page.getByTestId('timeline').getByText(`${text}:`, { exact: false }).waitFor(PATIENCE);
  };
  const lookedUp = ({ proxy }) => proxy.log.filter(({ path }) => path.includes('preview_url'));
  const question = (page) => page.getByText('Show link previews here?', { exact: true });
  const isOff = async (page, what) => {
    await shows(page, { encryptedPreviews: false }, what);
    const chosen = await page.evaluate(async (account) => {
      const { settings } = await import('/src/app/state/preferences/store.ts');
      return settings.says('encryptedPreviews', account);
    }, me.userId);
    assert.equal(chosen, true, `${what}: by the user's answer`);
  };

  await shows(yes.page, { encryptedPreviews: true }, 'the account says yes');
  // It goes on from the sign-in's prompt before the room asks: one would cover the other.
  const asked = await openDevice('private-asked', { goesOn: false });
  await signIn(asked, accounts[2]);
  await continueForNow(asked.page, PATIENCE);
  await eventually(async () => {
    const { locked } = await infoOf(asked.page, 'encryptedPreviews');
    return locked === 'unverified';
  }, PATIENCE);
  await write('ebb');
  await opened(asked.page, 'ebb');
  await waitForLinkPreviewsOff(asked.page, PATIENCE);
  await isOff(asked.page, 'the answer holds at once');
  // Where the account's yes is read, the same link is looked up.
  await opened(alsoYes.page, 'ebb');
  await eventually(() => lookedUp(alsoYes).length > 0, PATIENCE);

  // Started anew, by a page that answers no question by itself.
  await asked.page.close();
  const again = await asked.context.newPage();
  await goOnUnverified(again);
  await again.goto(`${base}/`);
  await write('flood');
  await opened(again, 'flood');
  await pause(WRITTEN);
  assert.equal(await question(again).count(), 0, 'nobody is asked twice');
  await isOff(again, 'the answer holds after a start');
  assert.equal((await infoOf(again, 'encryptedPreviews')).locked, 'unverified');
  assert.deepEqual(lookedUp(asked), [], 'and no link was looked up');
  assert.equal(asked.writes(PRIVATE), 0, 'nothing is written over what cannot be read');

  await verifyWith(again, key);
  await shows(yes.page, { encryptedPreviews: false }, 'the answer reaches the first device');
  await shows(alsoYes.page, { encryptedPreviews: false }, 'and the second');
  await isOff(again, 'the answer holds once the device is verified');
  await shows(again, { askBeforeLinks: false, activity: false }, 'beside what the account had');
  assert.equal(await question(again).count(), 0, 'still nobody is asked');
  assert.deepEqual(lookedUp(asked), [], 'and still no link was looked up');
  await asked.context.close();
  step('an answer given on an unverified device holds there and becomes the account’s');
};

/**
 * A device that had an earlier version, with a keyword of its own, is updated
 * while the account has others it cannot read: until something is answered or
 * the device is verified its own word marks messages, and counts.
 */
const updatedUnverified = async (me, friend, first) => {
  const room = await me.createRoom({ name: 'Coast', preset: 'public_chat' });
  await friend.join(room);
  const old = await openDevice('private-updated');
  await signIn(old, accounts[2]);
  const row = old.page.locator(`[data-room-id="${room}"]`).first();
  await row.waitFor(PATIENCE);
  await updatedFrom(old.page, { notificationSettings: { keywords: ['lighthouse'] } });
  await row.waitFor(PATIENCE);
  await eventually(async () => {
    const { locked } = await infoOf(old.page, 'encryptedPreviews');
    return locked === 'unverified';
  }, PATIENCE);
  await shows(old.page, { keywords: ['lighthouse'] }, 'the word it had');

  await friend.send(room, 'a teapot on the table');
  await friend.send(room, 'the lighthouse is lit tonight');
  const badge = row.getByTestId('unread-badge');
  await eventually(async () => (await badge.getAttribute('data-highlight')) === 'true', PATIENCE);
  assert.equal((await badge.innerText()).trim(), '1', 'its own word counts, and no other');
  await row.click(PATIENCE);
  const marks = (text) =>
    old.page.getByTestId('timeline').locator('[data-item-id]').filter({ hasText: text });
  await marks('is lit tonight').waitFor(PATIENCE);
  assert.deepEqual(await marks('is lit tonight').locator('mark').allInnerTexts(), ['lighthouse']);
  assert.deepEqual(await marks('on the table').locator('mark').allInnerTexts(), []);
  assert.ok(
    (await shown(first.page, ['keywords'])).keywords.includes('teapot'),
    'the account has its own'
  );
  await old.context.close();
  step('an updated device goes by its own keywords until something is answered');
};

/** What the homeserver must not read: two devices of an account with encryption. */
const encrypted = async (me, friend) => {
  const first = await openDevice('private-first');
  await watchActivity(first.page, me.userId);
  await signIn(first, accounts[2]);
  await shows(first.page, { activity: true }, 'an account without settings has the defaults');
  const early = await activityOf(first.page);
  assert.deepEqual(early[0], { shown: false, said: false }, 'careful before the first word');
  assert.ok(
    early.every(({ shown: on, said }) => said || !on),
    JSON.stringify(early)
  );
  step('nothing is shown to others before it is known what the user chose');
  const mine = {
    askBeforeLinks: false,
    activity: false,
    keywords: ['teapot', 'kettle'],
    dateFormat: 'YYYY-MM-DD',
    exploreServers: ['one.example'],
  };
  await change(first.page, mine);
  // What depends on the device or the place goes nowhere.
  const here = { timeZone: 'America/Chicago', enterForNewline: true, developerTools: true };
  await change(first.page, here);
  let event;
  await eventually(async () => {
    event = await me.getAccountData(PRIVATE).catch(() => undefined);
    return event !== undefined;
  }, PATIENCE);
  assert.deepEqual(Object.keys(event).sort(), ['data', 'key', 'nonce', 'v']);
  const text = JSON.stringify(event);
  ['askBeforeLinks', 'activity', 'keyword', 'teapot', 'kettle', 'YYYY', 'one.example'].forEach(
    (word) => assert.ok(!text.includes(word), `the homeserver does not read ${word}`)
  );
  await pause(WRITTEN);
  assert.equal(first.writes(PRIVATE), 1, 'one write for all of it');
  assert.equal(first.writes(), 0, 'and nothing of it in the open event');
  step('private settings go to the account encrypted');

  // The recovery key, which never leaves this function.
  await first.page.getByTestId('recovery-tab').click(PATIENCE);
  const setup = first.page.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click(PATIENCE);
  await setup.getByTestId('recovery-key').waitFor(PATIENCE);
  await setup.getByText('Show', { exact: true }).click();
  const key = (await setup.getByTestId('recovery-key').innerText()).trim();
  const done = setup.getByRole('button', { name: 'I Have Saved It' });
  await eventually(async () => !(await done.isDisabled()), PATIENCE);
  await done.click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });

  // A new device cannot open them before it is verified. It says so, and
  // keeps to the careful side: it asks, shows nothing of typing, loads no
  // previews.
  const second = await openDevice('private-second');
  await watchActivity(second.page, me.userId);
  await signIn(second, accounts[2]);
  await eventually(async () => {
    const { locked } = await infoOf(second.page, 'askBeforeLinks');
    return locked === 'unverified';
  }, PATIENCE);
  const careful = { askBeforeLinks: true, activity: false, encryptedPreviews: false };
  await shows(second.page, { ...careful, keywords: [] }, 'the careful side');
  assert.equal((await infoOf(second.page, 'askBeforeLinks')).careful, true);
  assert.equal(second.writes(PRIVATE), 0, 'which it does not write');
  const always = await activityOf(second.page);
  assert.ok(always.length > 0 && always.every(({ shown: on }) => !on), JSON.stringify(always));

  await verifyWith(second.page, key);
  await shows(second.page, mine, 'once verified it has them');
  assert.deepEqual(
    await shown(second.page, Object.keys(here)),
    { timeZone: '', enterForNewline: false, developerTools: false },
    'and nothing of what is the first device’s own'
  );
  await shows(first.page, here, 'which keeps it');
  assert.deepEqual(await infoOf(second.page, 'askBeforeLinks'), {
    careful: false,
    locked: undefined,
    kept: 'encrypted',
  });
  assert.equal(second.writes(PRIVATE), 0, 'reading them writes nothing');
  await change(second.page, { encryptedPreviews: true, keywords: ['teapot', 'kettle', 'milk'] });
  await shows(
    first.page,
    { ...mine, encryptedPreviews: true, keywords: ['teapot', 'kettle', 'milk'] },
    'and what it changes reaches the first'
  );
  step('a new device has them once it is verified');

  // Of a list everything stays that was added, in that order.
  second.goAway();
  await change(second.page, { exploreServers: ['one.example', 'two.example'] });
  await pause(50);
  await change(first.page, { exploreServers: ['one.example', 'three.example'] });
  await pause(WRITTEN);
  second.comeBack();
  const servers = { exploreServers: ['one.example', 'two.example', 'three.example'] };
  await shows(second.page, servers, 'the second device has all that was added');
  await shows(first.page, servers, 'and so has the first');
  step('servers added apart come together');

  await answeredUnverified(me, first, second, key);
  await updatedUnverified(me, friend, first);
  await Promise.all([first, second].map(({ context }) => context.close()));
};

/** No device read the settings, and none asked for a classic sync. */
const requestsWere = () => {
  const seen = open.flatMap(({ name, proxy }) =>
    proxy.log.map(({ method, path }) => `${name}: ${method} ${path}`)
  );
  assert.ok(seen.length > 0, 'the devices were listened to');
  const reads = seen.filter((one) => /GET .*account_data\/chat\.dirac\./.test(one));
  assert.deepEqual(reads, [], 'no request reads the settings');
  assert.deepEqual(
    seen.filter((one) => /GET .*\/v3\/sync$/.test(one)),
    [],
    'no classic sync'
  );
  return Object.fromEntries(open.map((one) => [one.name, one.writes()]));
};

try {
  const [me, other, third] = await Promise.all(
    accounts.slice(0, 3).map((one) => device(homeserver, one))
  );
  const [{ first, second, merged }] = await Promise.all([
    oneAccount(me),
    twoAtOnce(other),
    encrypted(third, other),
  ]);
  await first.context.close();
  await startedOver(second, me.userId, merged);
  await secondAccount(second, me.userId, merged, other.userId);
  await signOutAll(second, merged, me.userId);
  const writes = requestsWere();
  assert.deepEqual(errors, [], 'no page error');
  console.log(JSON.stringify({ browser: browserName, writes }));
} catch (error) {
  await Promise.all(
    open.map(({ name, page }) =>
      captureFailure({
        hide: () => page.evaluate(HIDE_SECRETS),
        capture: () => page.screenshot({ path: `tmp/settings-sync-${name}.png` }),
      }).catch(() => undefined)
    )
  );
  if (errors.length + unloaded.size > 0) console.error([...errors, ...unloaded].join('\n'));
  throw error;
} finally {
  await browser.close();
  await Promise.all(open.map(({ proxy }) => proxy.close()));
}
