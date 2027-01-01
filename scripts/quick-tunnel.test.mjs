import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { quickTunnel } from './quick-tunnel.mjs';

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
const lives = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (...pids) => {
  for (let i = 0; i < 80 && pids.some(lives); i += 1) await pause(100);
  return !pids.some(lives);
};
/** Something that behaves as cloudflared does, or `deaf` to being asked to end. */
const stub = (t, deaf = false) => {
  const folder = mkdtempSync(join(tmpdir(), 'stub-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const program = join(folder, 'cloudflared');
  writeFileSync(program, `#!/bin/sh
${deaf ? "trap '' TERM" : ''}
echo "$HOME $*" > "${folder}/given"
echo 'INF asks https://api.trycloudflare.com/tunnel' >&2
echo 'INF |  https://four-words-of-theirs.trycloudflare.com  |' >&2
while :; do sleep 0.1; done
`);
  chmodSync(program, 0o755);
  return { program, given: () => readFileSync(join(folder, 'given'), 'utf8') };
};
/** A test that has a tunnel open, as a process of its own. */
const holder = async (t, program) => {
  const url = new URL('./quick-tunnel.mjs', import.meta.url).href;
  const one = spawn(process.execPath, ['--input-type=module', '-e', `
    import { quickTunnel } from ${JSON.stringify(url)};
    const { pids } = await quickTunnel({ program: ${JSON.stringify(program)}, port: 9 });
    console.log(JSON.stringify(pids()));
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => one.kill('SIGKILL'));
  const said = await new Promise((done) => { one.stdout.once('data', (text) => done(JSON.parse(text))); });
  assert.ok(lives(said.tunnel) && lives(said.keeper));
  return { one, ...said };
};

test('a tunnel has the address it was given, and no name or account of this machine', async (t) => {
  const { program, given } = stub(t);
  const tunnel = await quickTunnel({ program, port: 24885 });
  assert.equal(tunnel.address, 'https://four-words-of-theirs.trycloudflare.com');
  assert.match(given(), /^\S*\/tunnel-\S+ tunnel .*--label test .*--url http:\/\/127\.0\.0\.1:24885\n$/);
  const { tunnel: pid } = tunnel.pids();
  await tunnel.close();
  assert.ok(!lives(pid));
});

test('it ends with the test, however that ends', async (t) => {
  for (const signal of ['SIGKILL', 'SIGHUP', 'SIGINT', 'SIGTERM']) {
    const { one, keeper, tunnel } = await holder(t, stub(t, signal === 'SIGKILL').program);
    one.kill(signal);
    assert.ok(await gone(keeper, tunnel), signal);
  }
});

test('it does not go on where the process between is killed', async (t) => {
  const { keeper, tunnel } = await holder(t, stub(t, true).program);
  process.kill(keeper, 'SIGKILL');
  assert.ok(await gone(keeper, tunnel));
});

test('it ends by itself after its time', async (t) => {
  const tunnel = await quickTunnel({ program: stub(t).program, port: 9, longest: 1 });
  await tunnel.closed;
  assert.ok(await gone(tunnel.pids().tunnel));
});

test('a program that is not there is said at once', async () => {
  await assert.rejects(quickTunnel({ program: '/nowhere/cloudflared', port: 9 }), /ENOENT/);
});
