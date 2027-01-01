import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
const lives = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('what a process started ends with it, however it ends', async (t) => {
  const url = new URL('./ends-with.mjs', import.meta.url).href;
  for (const end of ['SIGKILL', 'SIGTERM', 'by itself']) {
    const one = spawn(process.execPath, ['--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      import { endsWithUs } from ${JSON.stringify(url)};
      const bound = endsWithUs();
      const [stays, ends] = ['60', '0.1'].map((s) => bound(spawn('sleep', [s], { detached: true, stdio: 'ignore' })));
      ends.on('exit', () => {
        console.log(JSON.stringify([stays.pid, ends.pid]));
        ${end === 'by itself' ? 'setTimeout(() => process.exit(0), 300);' : 'setInterval(() => {}, 1000);'}
      });`], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => one.kill('SIGKILL'));
    const [stays] = await new Promise((done) => { one.stdout.once('data', (text) => done(JSON.parse(text))); });
    assert.ok(lives(stays), end);
    if (end !== 'by itself') one.kill(end);
    for (let i = 0; i < 50 && lives(stays); i += 1) await pause(100);
    assert.ok(!lives(stays), end);
  }
});
