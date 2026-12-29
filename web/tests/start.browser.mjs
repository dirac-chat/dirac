// The app from its first moment, in the whole app on the mock backend: until
// the file it is set up by has come, when that is late, gone or something
// else, in a browser that keeps nothing, and while its backend waits for
// another tab, stops or was updated. Who is signed in stays so through all of
// it. Signing in, several accounts and reloads are in `shell-accounts`, the
// addresses in `shell-addresses`, and the real files behind the headers of
// their host in `start-again`.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const at = '/home/!harbor:example.org';
const PIER = 'See you at the pier';
const FAILED = 'Failed to load client configuration file.';
const from = (start, config) => {
  const query = new URLSearchParams({ start, ...(config && { config: JSON.stringify(config) }) });
  return { file: 'shell', at, query: `?${query}` };
};

/** Calls `window.shell`: how the start goes on. */
const shell = (page, method, ...args) =>
  page.evaluate(({ name, given }) => window.shell[name](...given), { name: method, given: args });

await mainViewSuite((check) => {
  const loading = ({ page }) => page.getByRole('status', { name: 'Loading' });
  const brand = ({ page }) => page.getByTestId('splash-brand');
  const problem = ({ page }) => page.getByTestId('backend-load-error');
  /** Nobody was taken for signed out, not even for a moment. */
  const watchSignIn = {
    before: ({ page }) =>
      page.addInitScript(() => {
        new MutationObserver(() => {
          if (!document.querySelector('input[name="usernameInput"]')) return;
          sessionStorage.setItem('test:sign-in', 'seen');
        }).observe(document, { childList: true, subtree: true });
      }),
  };
  const sawSignIn = ({ page }) => page.evaluate(() => sessionStorage.getItem('test:sign-in'));
  /** The file it is set up by is read, and the backend is asked: it looks the same until then. */
  const waitsForBackend = async (view) => {
    await eventually(() => shell(view.page, 'asksBackend'), true);
    await view.sees(loading(view));
  };
  const opens = async (view) => {
    await view.sees(view.message(PIER));
    assert.equal(await loading(view).count(), 0);
    assert.equal(await sawSignIn(view), null);
    assert.deepEqual(await view.asked('accounts.remove'), []);
  };

  check(
    'what it is set up by comes late',
    { ...from('lateConfig'), ...watchSignIn },
    async (view) => {
      const { page } = view;
      await view.sees(loading(view));
      await view.sees(brand(view).getByText('Dirac', { exact: true }));
      // However long it takes, it waits, and says nothing wrong.
      await page.waitForTimeout(1_500);
      await view.sees(loading(view));
      assert.equal(await page.getByText(FAILED).count(), 0);
      await shell(page, 'start', 'mine');
      await opens(view);
      assert.equal(await shell(page, 'configAsked'), 1);
      assert.equal(new URL(page.url()).hash, `#${at}`);
    }
  );

  Object.entries({
    'the network is gone': 'noConfig',
    'a page comes in its place': 'pageForConfig',
    'its host has an error': 'errorForConfig',
    'it is empty': 'emptyConfig',
  }).forEach(([what, start]) => {
    check(
      `what it is set up by does not come: ${what}`,
      { ...from(start), ...watchSignIn },
      async (view) => {
        const { page } = view;
        await view.sees(page.getByText(FAILED));
        await view.sees(brand(view).getByText('Dirac', { exact: true }));
        if (start === 'errorForConfig') await view.sees(page.getByText('503', { exact: true }));
        assert.equal(await loading(view).count(), 0);
        // Asked again it is still not there, and can be asked for once more.
        await view.button('Retry').click();
        await view.sees(page.getByText(FAILED));
        await view.sees(view.button('Continue'));
        await shell(page, 'start', 'lateConfig');
        await view.button('Retry').click();
        await view.sees(loading(view));
        await shell(page, 'start', 'mine');
        await opens(view);
        const asked = await shell(page, 'configAsked');
        await page.waitForTimeout(1_500);
        assert.equal(await shell(page, 'configAsked'), asked);
        assert.equal(new URL(page.url()).hash, `#${at}`);
      }
    );
  });

  check(
    'it asks again by itself, and goes on once the file is there',
    { ...from('noConfig'), ...watchSignIn },
    async (view) => {
      const { page } = view;
      await view.sees(page.getByText(FAILED));
      await page.evaluate(() => {
        [...document.querySelectorAll('button')].forEach((button) => {
          button.setAttribute('data-kept', '');
        });
      });
      const kept = page.locator('button[data-kept]');
      const since = Date.now();
      // At once, after 1 s and after 3 s, with the page as it is.
      await eventually(() => shell(page, 'configAsked'), 4);
      assert.ok(Date.now() - since > 2_500, 'the pauses are too short');
      assert.equal(await kept.count(), 2);
      assert.equal(await loading(view).count(), 0);
      // The next pause is 10 s; the network says that it is back.
      await shell(page, 'start', 'mine');
      const back = Date.now();
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await opens(view);
      assert.ok(Date.now() - back < 8_000, 'it waited for its pause');
      assert.equal(await shell(page, 'configAsked'), 5);
    }
  );

  // Without the file the addresses stay of the kind the page was opened with.
  Object.entries({
    'after the #': [undefined, 'hash'],
    'in the path': [at, 'path'],
    'nowhere yet': ['/', 'hash'],
  }).forEach(([where, [opened, kind]]) =>
    check(
      `without it one can go on, with the place ${where}`,
      { ...from('noConfig'), ...watchSignIn },
      async (view) => {
        const { page } = view;
        await view.sees(page.getByText(FAILED));
        if (opened) await page.evaluate((to) => window.history.replaceState(null, '', to), opened);
        await view.button('Continue').click();
        await view.sees(view.link('Harbor Plans'));
        assert.equal(await page.title(), 'Dirac');
        if (opened === '/') await view.link('Harbor Plans').click();
        await view.sees(view.message(PIER));
        assert.equal(await sawSignIn(view), null);
        const { pathname, hash } = new URL(page.url());
        const place = decodeURIComponent(kind === 'hash' ? hash.slice(1) : pathname);
        assert.match(place, /^\/home\/[!#]harbor:example\.org/);
        if (kind === 'path') assert.equal(hash, '');
        // The file is not asked for any more.
        const asked = await shell(page, 'configAsked');
        await page.waitForTimeout(1_500);
        assert.equal(await shell(page, 'configAsked'), asked);
      }
    )
  );

  const named = { ...from('silent', { displayName: 'Harbor Chat' }) };
  check('the app has the name it is given', named, async (view) => {
    const { page } = view;
    await view.sees(brand(view).getByText('Harbor Chat', { exact: true }));
    await view.sees(page.getByRole('img', { name: 'Harbor Chat logo' }));
    await eventually(() => page.title(), 'Harbor Chat');
    await shell(page, 'start', 'mine');
    await view.sees(view.message(PIER));
  });

  const servers = (config) => ({
    file: 'shell',
    at: '/',
    query: `?${new URLSearchParams({ signedOut: '', config: JSON.stringify(config) })}`,
  });
  const LIST = ['one.example', 'two.example'];
  Object.entries({
    'the one it names': [{ homeserverList: LIST, defaultHomeserver: 1 }, 'two.example'],
    'the first, when it names none': [{ homeserverList: LIST }, 'one.example'],
    'matrix.org, when it lists none': [{}, 'matrix.org'],
  }).forEach(([what, [config, server]]) =>
    check(
      `the sign-in begins with a homeserver of the file: ${what}`,
      servers(config),
      async (view) => {
        const { page } = view;
        await page.locator('input[name="usernameInput"]').waitFor();
        assert.equal(new URL(page.url()).hash.replace(/\/$/, ''), `#/login/${server}`);
      }
    )
  );

  const noStorage = {
    ...from('mine'),
    before: ({ page }) =>
      page.addInitScript(() => {
        const { open } = IDBFactory.prototype;
        IDBFactory.prototype.open = function refuse(name, ...rest) {
          if (name.startsWith('checkIndexedDBSupport')) throw new DOMException('Refused');
          return open.call(this, name, ...rest);
        };
      }),
  };
  check('a browser that keeps nothing says so', noStorage, async (view) => {
    const { page } = view;
    await view.sees(page.getByText('Browser storage unavailable'));
    await view.sees(
      page.getByText(
        'IndexedDB storage is unavailable in this browser window. Dirac needs it to keep your accounts and encryption keys. Allow site data or open a regular browser window.'
      )
    );
    const more = view.link('What is IndexedDB?');
    assert.equal(await more.getAttribute('target'), '_blank');
    assert.match(await more.getAttribute('rel'), /noopener/);
    assert.equal(await view.message(PIER).count(), 0);
  });

  const slowStorage = {
    ...from('mine'),
    before: ({ page }) =>
      page.addInitScript(() => {
        const { open } = IDBFactory.prototype;
        // It never answers, as when another tab holds it.
        IDBFactory.prototype.open = function hold(name, ...rest) {
          return name.startsWith('checkIndexedDBSupport') ? {} : open.call(this, name, ...rest);
        };
      }),
  };
  check('the look at the storage holds nothing up', slowStorage, async (view) => {
    await view.sees(view.message(PIER));
  });

  Object.entries({
    call: 'Dirac was updated. This tab will finish loading when the call in the other tab ends.',
    sends:
      'Dirac was updated. This tab will finish loading when the other tab finishes sending messages and files.',
    older:
      'An older version of Dirac is open in another tab. Update, reload or close that tab to continue. Updating keeps the open room and your draft.',
  }).forEach(([why, words]) =>
    check(
      `it waits for another tab: ${why}`,
      { ...from('silent'), ...watchSignIn },
      async (view) => {
        const { page } = view;
        await waitsForBackend(view);
        await shell(page, 'waitsFor', why);
        await view.sees(page.getByTestId('backend-start-wait').getByText(words));
        await view.sees(loading(view));
        assert.equal(await view.button('Update the Other Tab').count(), why === 'older' ? 1 : 0);
        await shell(page, 'start', 'mine');
        await opens(view);
        await page.getByTestId('backend-start-wait').waitFor({ state: 'detached' });
      }
    )
  );

  check(
    'a backend that stops at the start can be tried again',
    { ...from('silent'), ...watchSignIn },
    async (view) => {
      const { page } = view;
      await waitsForBackend(view);
      await shell(page, 'stops', 'it broke');
      await view.sees(problem(view).getByText('Failed to start the app.'));
      await view.sees(problem(view).getByText('worker: it broke'));
      await shell(page, 'start', 'mine');
      await view.button('Retry').click();
      await opens(view);
    }
  );

  check(
    'updated by another tab meanwhile, it asks for a reload',
    { ...from('silent'), ...watchSignIn },
    async (view) => {
      const { page } = view;
      await waitsForBackend(view);
      await shell(page, 'updated');
      await view.sees(problem(view).getByText('Update Ready'));
      await view.button('Reload').click();
      // The page is there anew, and waits for its backend again.
      await problem(view).waitFor({ state: 'detached' });
      await view.sees(loading(view));
      await shell(page, 'start', 'mine');
      await opens(view);
    }
  );
});
