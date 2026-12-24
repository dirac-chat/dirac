/* eslint-disable no-await-in-loop */
// The desktop app started again while its previous copy is still quitting, as
// after Quit and a quick second click on its icon: whenever the second start
// falls, the app ends up open once, and no start fails. Every third round the
// copy before is killed instead, and the next starts in the same moment, or
// is already asking that copy to show itself as it dies.
// Between those, a start beside a running app shows that app's window and
// ends.
//
// On Linux it then has the app leave in two other ways: as the system ends
// the session, and with a restart from the tray menu.
//
// Linux: the app (`DIRAC_APP`), an X display with `xdotool` and a session bus,
// `gdbus`, and fresh XDG folders. Windows: the app installed, with fresh folders, in a
// session with a screen. No account and no homeserver.
// `REOPEN_ROUNDS` is how many quits it makes (60).

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeUi } from './support/nativeUi.mjs';
import { eventually } from './support/webdriver.mjs';
import { askWindowToClose } from './support/x11.mjs';

const app = process.env.DIRAC_APP;
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const config = process.env.XDG_CONFIG_HOME ?? process.env.APPDATA;
if (!app || !config) {
  console.log('skipped: DIRAC_APP and XDG_CONFIG_HOME (or APPDATA) are needed');
  process.exit(0);
}
const onWindows = process.platform === 'win32';
const rounds = Number(process.env.REOPEN_ROUNDS ?? 60);
const PATIENCE = { timeout: 45_000 };
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Closing the window quits the app.
const SETTINGS = {
  closeToTrayEnabled: false,
  closeWarningSeen: true,
  closeToTrayToastSeen: true,
  proxyUrl: null,
  callsDisabled: false,
};
const settings = join(config, identifier, 'desktop-settings.json');
mkdirSync(join(config, identifier), { recursive: true });
writeFileSync(settings, JSON.stringify(SETTINGS));

/** Every copy started, with how it ended. */
const copies = [];
const start = (why) => {
  const copy = { why, at: Date.now(), ended: undefined, said: '' };
  copy.process = spawn(app, [], { stdio: ['ignore', 'ignore', 'pipe'] });
  copy.process.stderr.on('data', (chunk) => {
    copy.said = (copy.said + chunk).slice(-4_000);
  });
  copy.process.on('exit', (code, signal) => {
    copy.ended = { code, signal, after: Date.now() - copy.at };
  });
  copies.push(copy);
  return copy;
};
const living = () => copies.filter(({ ended }) => !ended);

const powershell = (script) =>
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000,
  }).trim();
/** The app's windows on screen, by the copy that shows them. */
const shown = () => {
  if (onWindows) {
    const ids = living().map(({ process: { pid } }) => pid);
    if (ids.length === 0) return [];
    return powershell(
      `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ` +
        'Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.Id }'
    )
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  }
  try {
    return execFileSync(
      process.env.XDOTOOL ?? 'xdotool',
      ['search', '--onlyvisible', '--name', '^Dirac'],
      { encoding: 'utf8' }
    )
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
const close = async (window) => {
  if (onWindows) powershell(`(Get-Process -Id ${window}).CloseMainWindow() | Out-Null`);
  else await askWindowToClose(window);
};
/** The process stops where it is, and keeps all it has. */
const halt = (pid) => {
  if (!onWindows) process.kill(pid, 'SIGSTOP');
  else
    powershell(
      "Add-Type -Name Halt -Namespace Test -MemberDefinition '" +
        '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);\'; ' +
        `exit [Test.Halt]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`
    );
};

/** One copy runs and shows its window, and that stays so. */
const openOnce = async (what) => {
  await eventually(() => (living().length === 1 && shown().length === 1) || undefined, {
    ...PATIENCE,
    what,
  });
  await sleep(300);
  assert.equal(living().length, 1, what);
  assert.equal(shown().length, 1, what);
};
const failed = () =>
  copies.filter(({ ended, killed }) => !killed && ended && (ended.code !== 0 || ended.signal));

let code = 0;
try {
  start('the first start');
  await openOnce('the app to open');
  for (let round = 0; round < rounds; round += 1) {
    // From at once to a second after the window is asked to close, in an
    // order that spreads the early moments over the run.
    const killed = round % 3 === 2;
    const delay = killed ? round % 7 : Math.round(1_000 * ((round * 0.618034) % 1) ** 4);
    const asking = killed && round % 2 === 1;
    const what = asking
      ? `round ${round}: the app open again, started while its copy died`
      : `round ${round}: the app open again, started ${delay} ms after it was ` +
        `${killed ? 'killed' : 'closed'}`;
    const before = living()[0];
    let again;
    if (asking) {
      // It holds its place and answers nobody.
      before.killed = true;
      halt(before.process.pid);
      again = start(what);
      await sleep(1_500);
      assert.equal(again.ended, undefined, again.said);
      before.process.kill('SIGKILL');
    } else {
      if (killed) {
        before.killed = true;
        before.process.kill('SIGKILL');
      } else await close(shown()[0]);
      if (delay > 0) await sleep(delay);
      again = start(what);
    }
    await openOnce(what);
    const late = Date.now() - again.at;
    assert.deepEqual(failed(), [], what);
    if (round % 10 === 0) {
      console.log(
        `${delay} ms after the ${killed ? 'kill' : 'close'}: open after ${late} ms, ` +
          `${living()[0] === before ? 'the same copy' : 'a new copy'}`
      );
      // Beside a running app.
      const beside = start('a start beside the running app');
      await eventually(() => beside.ended, { ...PATIENCE, what: 'the start beside it to end' });
      assert.equal(beside.ended.code, 0, beside.said);
      await openOnce('the running app to stay the only one');
    }
  }
  console.log(`ok: ${rounds} quits and starts again`);

  // However the app leaves, it comes to its end, where it keeps the page's
  // last writes and the window's place, and lets a session renewal finish:
  // also when the system ends the session, and when it starts itself again
  // from the tray menu.
  if (process.platform === 'linux') {
    const place = join(config, identifier, '.window-state.json');
    const endsWhole = async (copy, what) => {
      await eventually(() => copy.ended, { ...PATIENCE, what: `${what} to end the app` });
      assert.equal(copy.ended.code, 0, `${what}: ${JSON.stringify(copy.ended)} ${copy.said}`);
      assert.ok(existsSync(place), `${what} ended the app without its end`);
    };
    const [told] = living();
    rmSync(place, { force: true });
    told.process.kill('SIGTERM');
    await endsWhole(told, 'the end of the session');

    // The entry is there with a proxy alone.
    writeFileSync(settings, JSON.stringify({ ...SETTINGS, proxyUrl: 'http://127.0.0.1:9' }));
    const proxied = start('a start with a proxy');
    await openOnce('the app to open with a proxy');
    rmSync(place, { force: true });
    const ui = nativeUi();
    ui.choose(proxied.process.pid, 'Disable Proxy and Restart');
    await endsWhole(proxied, 'a restart from the tray');
    await eventually(() => shown().length === 1 || undefined, {
      ...PATIENCE,
      what: 'the app to open again',
    });
    ui.pids(realpathSync(app)).forEach((pid) => process.kill(pid, 'SIGKILL'));
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).proxyUrl, null);
    console.log('ok: the app comes to its end with the session and in a restart');
  }
} catch (error) {
  code = 1;
  console.error(error);
  copies
    .slice(-4)
    .forEach(({ why, ended, said }) => console.error(why, ended ?? 'still runs', said));
} finally {
  living().forEach(({ process: child }) => child.kill('SIGKILL'));
}
process.exit(code);
