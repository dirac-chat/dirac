/* eslint-disable no-await-in-loop, no-console */
// What desktop-quit-renewal.webdriver.mjs checks, on a Mac: Quit in the app's
// menu, and Quit as the Dock and a logout send it, also in full screen, while the
// session is being renewed. The window goes at once, the app ends once the renewal is stored,
// and the account is signed in at the next start. Appium's Mac2 driver signs
// in through the accessibility tree; nothing else sees into the webview there.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renewalUnderWay } from './support/desktopRenewal.mjs';
import { tokenGate } from './support/tokenGate.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';

const { DIRAC_APP: app, DIRAC_TEST_HOMESERVER: homeserver } = process.env;
const bundleId = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
/** The homeserver the build's config.json names first; it leads to the gate. */
const discovery = Number(process.env.DISCOVERY_PORT ?? 17981);
if (process.platform !== 'darwin' || !app || !homeserver || !account) {
  console.log(
    'skipped: a Mac, DIRAC_APP (the .app), DIRAC_TEST_HOMESERVER and an account are needed'
  );
  process.exit(0);
}
const HELD = 12_000;
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = (check, what, timeout = 90_000) =>
  eventually(async () => (await check()) || undefined, { timeout, what });

// Not through the driver, which waits for an app that answers.
const folder = mkdtempSync(join(tmpdir(), 'dirac-quit-'));
const source = join(folder, 'app.swift');
const helper = join(folder, 'app');
writeFileSync(
  source,
  `import AppKit
let pid = pid_t(CommandLine.arguments[2])!
if CommandLine.arguments[1] == "quit" {
  print(NSRunningApplication(processIdentifier: pid)?.terminate() ?? false)
} else {
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
  print(all.filter { $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0 }.count)
}
`
);
execFileSync('swiftc', ['-o', helper, source], { stdio: 'inherit' });
const windows = (pid) =>
  Number(execFileSync(helper, ['windows', String(pid)], { encoding: 'utf8' }));
const pids = () => {
  try {
    return execFileSync('pgrep', ['-f', `^${app}/Contents/MacOS/`], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};

/** @type {any} */
let session;
const start = async () => {
  session = await webdriver(process.env.APPIUM_URL ?? 'http://127.0.0.1:4444').session({
    platformName: 'Mac',
    'appium:automationName': 'Mac2',
    'appium:bundleId': bundleId,
    'appium:appPath': app,
    'appium:skipAppKill': true,
    'appium:newCommandTimeout': 0,
  });
  await until(() => pids().length === 1 && windows(pids()[0]) > 0, "the app's window");
  return pids()[0];
};
const PAGE = '//XCUIElementTypeWebView//';
const control = (xpath, what = xpath) =>
  until(async () => (await session.find(PAGE + xpath, 'xpath'))[0], what);
const signedIn = () =>
  control(
    '*[@label="Settings" or @title="Settings" or .//*[@label="Settings" or @value="Settings"]]',
    'the client'
  );

const gate = await tokenGate(homeserver, { strictRefresh: true });
const wellKnown = createServer((request, response) => {
  const known = request.url === '/.well-known/matrix/client';
  response.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(known ? { 'm.homeserver': { base_url: gate.url } } : {}));
}).listen(discovery, '127.0.0.1');

const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const shot = (name) => {
  if (shots) execFileSync('screencapture', ['-x', join(shots, `${name}.png`)]);
};
const dock = (pid) => {
  assert.equal(execFileSync(helper, ['quit', String(pid)], { encoding: 'utf8' }).trim(), 'true');
};
/** The ways to quit, each away from the driver's own wait. */
const WAYS = {
  menu: async () => {
    await session.click(
      (
        await session.find('//XCUIElementTypeMenuBarItem[@title="Dirac Dev"]', 'xpath')
      )[0]
    );
    const [item] = await session.find('//XCUIElementTypeMenuItem[@title="Quit Dirac"]', 'xpath');
    session.click(item).catch((error) => console.log(`the driver, after Quit: ${error.message}`));
  },
  dock,
  // The window stays there: hidden, it would leave its space behind, black.
  'full screen': dock,
};

let failed;
try {
  let pid = await start();
  await control('XCUIElementTypeSecureTextField', 'the login form');
  // After the homeserver's.
  const [, user] = await session.find(`${PAGE}XCUIElementTypeTextField`, 'xpath');
  await session.type(user, account.user);
  const password = await control('XCUIElementTypeSecureTextField');
  await session.type(password, account.password);
  await session.execute('macos: keys', {
    elementId: password,
    keys: ['XCUIKeyboardKeyReturn'],
  });
  await signedIn();

  // eslint-disable-next-line no-restricted-syntax
  for (const [way, quit] of Object.entries(WAYS)) {
    if (way === 'full screen') {
      // Control, Command, F: Enter Full Screen.
      await session.execute('macos: keys', { keys: [{ key: 'f', modifierFlags: 20 }] });
      await sleep(4000);
    }
    const release = await renewalUnderWay(gate);
    shot(`${way}, before`);
    assert.ok(windows(pid) > 0);
    await quit(pid);
    const at = Date.now();
    const stays = way === 'full screen';
    if (!stays) await until(() => !windows(pid), `the window to go (${way})`, 3000);
    const gone = Date.now() - at;
    await sleep(2000);
    shot(`${way}, quit`);
    while (Date.now() - at < HELD) {
      assert.ok(
        pids().includes(pid),
        `${way}: ended after ${Date.now() - at} ms, the renewal under way`
      );
      assert.equal(windows(pid) > 0, stays, `${way}: windows on the screen: ${windows(pid)}`);
      await sleep(250);
    }
    release();
    await until(() => pids().length === 0, 'the end once the renewal is stored', 15_000);
    const ended = Date.now() - at;
    await session.end().catch(() => undefined);

    gate.taken = 0;
    pid = await start();
    await signedIn();
    await until(() => gate.taken > 0, 'a request with the new token');
    await sleep(5000);
    assert.equal(gate.refused, 0, `${way}: a spent refresh token was sent`);
    console.log(
      `ok: ${way}: the window ${
        stays ? 'stays' : `is gone after ${gone} ms`
      }, ended after ${ended} ms, the login lives`
    );
  }
} catch (error) {
  console.error(error);
  shot('failed');
  console.log(`the app: ${JSON.stringify(pids().map((pid) => [pid, windows(pid)]))}`);
  failed = error;
} finally {
  gate.close();
  wellKnown.close();
  await session?.end().catch(() => undefined);
  pids().forEach((pid) => process.kill(pid));
}
process.exit(failed ? 1 : 0);
