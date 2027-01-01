// The page of an iOS app over the Web Inspector alone, on an iPad at the cable or in a simulator: the
// same words to both, and nothing of a test installed on the device. INSPECTOR names Appium's library
// that speaks it (appium-remote-debugger, build/lib/index.js), which is no part of this package.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { eventually } from './webdriver.mjs';

const run = promisify(execFile);
const PAGE = 'tauri://localhost';

/** The socket of a simulator's inspector: its launchd holds it open. */
const simulatorSocket = async (udid) => {
  const { stdout } = await run('lsof', ['-aUc', 'launchd_sim'], { maxBuffer: 1 << 24 });
  const sockets = new Map();
  stdout.split('\n').forEach((line) => {
    const pid = line.match(/^launchd_s\S*\s+(\d+)/)?.[1];
    const path = line.match(/\s(\/\S+com\.apple\.webinspectord_sim\.socket)/)?.[1];
    if (pid && path) sockets.set(pid, path);
  });
  const { stdout: processes } = await run('ps', ['-Aww', '-o', 'pid=,command='], {
    maxBuffer: 1 << 24,
  });
  const mine = processes
    .split('\n')
    .find((line) => line.includes('launchd_sim') && line.includes(udid));
  const path = sockets.get(mine?.trim().split(/\s+/)[0]);
  if (!path) throw new Error('the simulator has no inspector');
  return path;
};

const quiet = Object.fromEntries(
  ['silly', 'verbose', 'debug', 'info', 'http', 'warn', 'error'].map((level) => [level, () => {}])
);

/**
 * What runs `script` in the function body of the app's page, as WebDriver does, with `args` as its
 * `arguments`; `isOurs` tells by what the inspector calls an app whether it may be touched at all.
 *
 * @param {{ udid: string, device: boolean, isOurs: (bundleId: string) => boolean }} options
 */
export const inspected = async ({ udid, device, isOurs }) => {
  if (!process.env.INSPECTOR) throw new Error('INSPECTOR names no library');
  // Else it writes down all that is said to the page, with what it knows of the device.
  process.env._TESTING = '1';
  const { createRemoteDebugger } = await import(process.env.INSPECTOR);
  const options = { additionalBundleIds: ['*'], isSafari: false, log: quiet, pageLoadMs: 30_000 };
  const debug = device
    ? createRemoteDebugger({ ...options, udid, transport: 'usbmux' }, true)
    : createRemoteDebugger({ ...options, socketPath: await simulatorSocket(udid) }, false);
  const close = () => debug.disconnect().catch(() => {});
  const js = async (script, ...args) => {
    const body = `(function () { try {
      const value = (function () { ${script} }).apply(window, ${JSON.stringify(args)});
      return JSON.stringify({ done: { value } });
    } catch (error) { return JSON.stringify({ done: { failed: String(error) } }); } })()`;
    let timer;
    const late = new Promise((_, failed) => {
      timer = setTimeout(() => failed(new Error('the page does not answer')), 20_000);
    });
    const answer = await Promise.race([debug.execute(body), late]).finally(() =>
      clearTimeout(timer)
    );
    const { done } = typeof answer === 'string' ? JSON.parse(answer) : answer;
    if (done.failed) throw new Error(done.failed);
    return done.value;
  };
  try {
    await debug.connect(10_000);
    const page = await eventually(
      async () =>
        (
          await debug.selectApp(null, 2, true)
        ).find(({ url, bundleId }) => url?.startsWith(PAGE) && isOurs(bundleId)),
      { timeout: 60_000, interval: 500, what: "the app's page in the inspector" }
    );
    const [app, id] = String(page.id).split('.');
    await debug.selectPage(app, Number(id), true);
    await eventually(() => js('return !!document.body'), {
      timeout: 60_000,
      what: "the app's page",
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { js, close, connected: () => debug.isConnected };
};
