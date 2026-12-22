// A Dirac server (backend/host-server) for a browser suite: the built binary
// on a data folder of its own, serving the built web client, and the way a
// page signs in to it with its secret.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventually } from './homeserver.mjs';

const PATIENCE = { timeout: 60_000 };

/** The secret every server a suite starts takes, for tests only. */
export const SERVER_SECRET = 'correct horse battery staple, for tests only';

/**
 * A server on `port` serving `web` from `binary`, not started yet. `start`
 * and `stop` may be called again: the data folder stays until `remove`.
 * `log` keeps what it wrote, for a failure's report. With `storeKey`, it
 * keeps its data encrypted with a key of its own, as the media pre-fetch
 * requires. `start` may be given another binary and web client, as an upgrade
 * brings them, on the same data folder.
 */
export const diracServer = async ({
  binary,
  web,
  port,
  deviceName = 'Dirac server (suite)',
  env = {},
  storeKey = false,
}) => {
  const folder = await mkdtemp(join(tmpdir(), 'dirac-server-suite-'));
  const secretFile = join(folder, 'secret');
  await writeFile(secretFile, `${SERVER_SECRET}\n`, { mode: 0o600 });
  const keyFile = join(folder, 'store-key');
  if (storeKey) {
    await writeFile(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  }
  const base = `http://127.0.0.1:${port}`;
  /** @type {string[]} */
  const log = [];
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let running;
  const start = async ({ binary: version = binary, web: client = web } = {}) => {
    running = spawn(version, [], {
      env: {
        ...process.env,
        DIRAC_SERVER_LISTEN: `127.0.0.1:${port}`,
        DIRAC_SERVER_DATA: join(folder, 'data'),
        DIRAC_SERVER_WEB: client,
        DIRAC_SERVER_SECRET_FILE: secretFile,
        DIRAC_SERVER_DEVICE_NAME: deviceName,
        // Calls go through the server by default: its relay on a free port of
        // loopback, and to the test's SFU, which is on a private address.
        DIRAC_SERVER_TURN_LISTEN: process.env.DIRAC_SERVER_TURN_LISTEN ?? '127.0.0.1:0',
        DIRAC_SERVER_RELAY_PRIVATE: process.env.DIRAC_SERVER_RELAY_PRIVATE ?? '1',
        ...(storeKey ? { DIRAC_SERVER_STORE_KEY_FILE: keyFile } : {}),
        RUST_LOG: process.env.RUST_LOG ?? 'warn',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    [running.stdout, running.stderr].forEach((stream) =>
      stream?.on('data', (chunk) => log.push(String(chunk)))
    );
    await eventually(
      async () => (await fetch(`${base}/_dirac/health`).catch(() => undefined))?.ok === true,
      PATIENCE
    );
  };
  const stop = async () => {
    const child = running;
    running = undefined;
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await once(child, 'exit');
  };
  const remove = async () => {
    await stop();
    await rm(folder, { recursive: true, force: true });
  };
  /** The last lines it wrote. */
  const tail = (lines = 40) => log.join('').split('\n').slice(-lines).join('\n');
  return { base, start, stop, remove, log, tail, data: join(folder, 'data') };
};

/** Whether `url` is the server's sign-in page (a redirect keeps the fragment). */
export const onServerSignIn = (url) => url.pathname === '/_dirac/signin';

/** Signs `page` in to the server at `base`, which leaves it on the app. */
export const signInToServer = async (page, base) => {
  await page.goto(`${base}/`);
  await page.waitForURL(onServerSignIn, PATIENCE);
  await page.locator('input[name="secret"]').fill(SERVER_SECRET);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => !onServerSignIn(url), PATIENCE);
};
