import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../src-tauri/linux/before-remove.sh', import.meta.url));

test(
  'removing the package removes the certificate of each user who has one, and an update does not',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dirac-before-remove-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const homes = ['anna', 'ben smith', 'carl'].map((name) => join(dir, name));
    for (const home of homes.slice(0, 2)) {
      mkdirSync(join(home, '.local/share/chat.dirac/browser-certificate'), { recursive: true });
    }
    // The second user's removal fails, the first one's does not.
    const asked = join(dir, 'asked');
    const tool = (name, text) => writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    tool('getent', homes.map((home, i) => `echo 'user${i}:x:${1000 + i}:${1000 + i}::${home}:/bin/sh'`).join('\n'));
    // Whether it leads a session of its own, where a system says so in /proc.
    const alone = `[ ! -e /proc/$$/stat ] || [ "$(cut -d' ' -f6 /proc/$$/stat)" = $$ ] || echo 'in the session of the removal' >> '${asked}'`;
    tool('runuser', `${alone}\necho "$@" >> '${asked}'\n[ "$2" = user1 ] && exit 1\nexit 0`);
    if (process.platform !== 'linux') tool('setsid', '[ "$1" = -w ] && shift\nexec "$@"');
    const run = (argument) =>
      spawnSync('sh', [script, argument], { env: { PATH: `${dir}:${process.env.PATH}` } }).status;

    // deb: an update; rpm: how many versions of the package stay.
    for (const update of ['upgrade', '1']) assert.equal(run(update), 0);
    assert.equal(existsSync(asked), false);

    for (const removal of ['remove', '0']) {
      rmSync(asked, { force: true });
      assert.equal(run(removal), 0);
      const lines = readFileSync(asked, 'utf8').trim().split('\n');
      assert.equal(lines.length, 2);
      lines.forEach((line, i) => {
        assert.ok(line.startsWith(`-u user${i} -- env -i HOME=${homes[i]} `), line);
        assert.ok(line.endsWith('/usr/bin/Dirac --remove-browser-certificate'), line);
      });
    }
  }
);
