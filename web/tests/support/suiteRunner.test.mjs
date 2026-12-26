import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { web } from './suiteRunner.mjs';

const RUNNER = new URL('./suiteRunner.mjs', import.meta.url).href;

/**
 * Runs suites of these names and contents, two at once, and resolves to the
 * last line and the exit code. `stopAt`: words in the output to stop it at.
 */
const lastLine = async (t, contents, stopAt) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dirac-suites-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  Object.entries(contents).forEach(([name, text]) =>
    fs.writeFileSync(path.join(folder, `${name}.browser.mjs`), text)
  );
  const at = path.relative(path.join(web, 'tests'), folder);
  const names = Object.keys(contents).map((name) => path.join(at, name));
  const child = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    `import { runSuites } from ${JSON.stringify(RUNNER)};
    await runSuites({ part: 1, parts: 1, repeat: 1 }, {
      kind: 'made-up', suites: ${JSON.stringify(names)}, browser: 'none', concurrency: 2,
      times: 'harness-times.json', secondsUntilStopped: () => 60,
      start: async () => ({ env: () => ({}), close: async () => {} }),
    });`,
  ]);
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (stopAt && output.includes(stopAt)) child.kill('SIGTERM');
  });
  child.stderr.pipe(process.stderr);
  const code = await new Promise((resolve) => {
    child.on('close', resolve);
  });
  return { code, line: output.trim().split('\n').at(-1).replaceAll(`${at}${path.sep}`, '') };
};

const PASSES = '';
const FAILS = 'process.exit(1);';
const GOES_ON = 'setInterval(() => {}, 1000);';

test('a run that got to its end says what passed and what failed', async (t) => {
  assert.deepEqual(await lastLine(t, { one: PASSES, two: PASSES }), {
    code: 0,
    line: '2 of 2 made-up suites passed',
  });
  assert.deepEqual(await lastLine(t, { one: PASSES, two: FAILS }), {
    code: 1,
    line: '1 of 2 made-up suites passed; failed: two',
  });
});

test(
  'a run that is stopped counts nothing as passed that did not end',
  { skip: process.platform === 'win32' && 'a program there cannot be asked to stop' },
  async (t) => {
    const { code, line } = await lastLine(
      t,
      { quick: PASSES, slow: GOES_ON, slower: GOES_ON, last: PASSES },
      'quick: passed'
    );
    assert.equal(code, 143);
    assert.match(line, /^1 of 4 made-up suites passed; did not finish: /);
    assert.deepEqual(line.split(': ')[1].split(', ').sort(), ['last', 'slow', 'slower']);
  }
);
