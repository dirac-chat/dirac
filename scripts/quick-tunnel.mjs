#!/usr/bin/env node
// An address on the internet that leads to one port of this machine for as long as a test runs: a
// quick tunnel of Cloudflare's, which needs no account. `program` is its cloudflared.
//
// It must never outlive the test, however that ends. So whoever wants one does not start it, but this
// file as a process of its own, which starts it and watches the pipe it was started with: the system
// closes that when the other end is gone, also where it was killed or its terminal was lost. And it
// ends by itself after `longest` seconds.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { Resolver } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const ADDRESS = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
const lives = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The process between: see above. What it says, it says to its parent alone, a line of JSON each. */
const keep = ([program, port, longest]) => {
  // It would take an account's settings from the home folder, and tells its own by the machine's
  // name, unless it is given another.
  const home = mkdtempSync(join(tmpdir(), 'tunnel-'));
  const tunnel = spawn(
    program,
    [
      'tunnel', '--no-autoupdate', '--label', 'test', '--management-diagnostics=false',
      '--metrics', '127.0.0.1:0', '--grace-period', '1s', '--url', `http://127.0.0.1:${port}`,
    ],
    { env: { HOME: home, PATH: '/usr/bin:/bin' }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const tell = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);
  process.stdout.on('error', () => {});
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    tunnel.kill();
    setTimeout(() => tunnel.kill('SIGKILL'), 3_000);
  };
  const until = Date.now() + Number(longest) * 1_000;
  // By the clock: a machine that slept has to notice.
  setInterval(() => Date.now() > until && end(), 1_000);
  process.stdin.on('end', end).on('close', end).on('error', end).resume();
  ['SIGHUP', 'SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, end));
  tunnel.on('error', (error) => tell({ failed: error.code }));
  tunnel.on('close', () => {
    rmSync(home, { recursive: true, force: true });
    tell({ ended: true });
    process.exit(0);
  });
  if (tunnel.pid) tell({ pid: tunnel.pid });
  let told = false;
  [tunnel.stdout, tunnel.stderr].forEach((stream) =>
    createInterface({ input: stream }).on('line', (line) => {
      const [address] = line.match(ADDRESS) ?? [];
      if (address && !told) {
        told = true;
        tell({ address });
      }
    })
  );
};

/**
 * Opens one to `port`. Its `address` is for nobody's eyes while it is open; `close` ends it, and
 * answers once its process is gone; `closed` is that it ended, by whomever.
 *
 * @param {{ program: string, port: number, longest?: number }} options
 */
export const quickTunnel = async ({ program, port, longest = 7_200 }) => {
  const keeper = spawn(process.execPath, [self, resolve(program), String(port), String(longest)], {
    // Not of this terminal: what ends all in it would end this before it has ended the tunnel.
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let pid;
  keeper.stdin.on('error', () => {});
  const closed = new Promise((done) => {
    keeper.on('close', () => {
      // Had it been killed itself, the tunnel would go on.
      if (pid && lives(pid)) process.kill(pid, 'SIGKILL');
      done();
    });
  });
  const close = async () => {
    keeper.stdin.end();
    await closed;
    for (let i = 0; i < 50 && pid && lives(pid); i += 1) await pause(100);
    if (pid && lives(pid)) throw new Error('THE TUNNEL DID NOT END');
  };
  const address = await new Promise((done, failed) => {
    const late = setTimeout(() => failed(new Error('no tunnel within a minute')), 60_000);
    createInterface({ input: keeper.stdout }).on('line', (line) => {
      const said = JSON.parse(line);
      if (said.pid) pid = said.pid;
      if (said.address) done(said.address);
      if (said.failed || said.ended) failed(new Error(`the tunnel ended: ${said.failed ?? 'by itself'}`));
      if (said.address || said.failed || said.ended) clearTimeout(late);
    });
  }).catch(async (error) => {
    await close();
    throw error;
  });
  return { address, close, closed, pids: () => ({ keeper: keeper.pid, tunnel: pid }) };
};

/**
 * Waits until the name of `address` is known. Asked at Cloudflare itself: a machine that asks its own
 * resolver too soon is told for a long time that there is none.
 */
export const known = async (address, patience = 60_000) => {
  const resolver = new Resolver();
  resolver.setServers(['1.1.1.1', '1.0.0.1']);
  const end = Date.now() + patience;
  while (Date.now() < end) {
    if ((await resolver.resolve4(new URL(address).hostname).catch(() => [])).length > 0) return;
    await pause(1_000);
  }
  throw new Error('the address of the tunnel does not become known');
};

if (process.argv[1] && resolve(process.argv[1]) === self) keep(process.argv.slice(2));
