import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JOBS, plan, summary } from './suites.mjs';

const script = fileURLToPath(new URL('suites.mjs', import.meta.url));
const workflow = readFileSync(new URL('../.github/workflows/suites.yml', import.meta.url), 'utf8');

/** A commit with three suites, of 1000, 100 and 5 seconds. */
const FILES = {
  'web/package-lock.json': JSON.stringify({ packages: { 'node_modules/playwright-core': { version: '1.2.3' } } }),
  'web/tests/harness-times.json': JSON.stringify({ chromium: { long: 1000, middle: 100, short: 5 }, webkit: { long: 3000 } }),
  'web/tests/live-times.json': JSON.stringify({ chromium: { long: 2000 } }),
  'web/tests/support/slowPage.mjs': '',
  'web/tests/long.browser.mjs': '',
  'web/tests/middle.browser.mjs': '',
  'web/tests/short.browser.mjs': '',
};
const read = (path) => FILES[path];
const planned = (asked, files = read) => {
  const { matrix, ...rest } = plan({ kind: 'harness', browsers: 'chromium', names: '', repeat: '1', runNumber: 0, ...asked }, files);
  return { ...rest, jobs: JSON.parse(matrix).include };
};

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-suites-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a run has as many jobs as its suites are worth, in the container of its Playwright', () => {
  const { jobs, playwright, suites } = planned();
  assert.equal(playwright, '1.2.3');
  assert.equal(suites, '');
  assert.deepEqual(jobs.map(({ part }) => part), [1, 2, 3], 'no more jobs than runs');
  assert.ok(jobs.every(({ parts, browser }) => parts === 3 && browser === 'chromium'));
  assert.equal(planned({ names: 'short' }).jobs.length, 1);
  assert.equal(planned({ names: 'short', repeat: '100' }).jobs.length, 3);
  assert.equal(planned({ names: 'middle,  short' }).suites, 'middle short');
  assert.equal(planned({ repeat: '20' }).jobs.length, JOBS);
  assert.equal(planned({ kind: 'live', names: 'long' }).jobs.length, 1, 'no more jobs than runs');
});

test('every browser has its own parts, and no more than twelve jobs run at once', () => {
  const { jobs } = planned({ browsers: 'all', repeat: '10' });
  for (const browser of ['chromium', 'firefox', 'webkit', 'slow']) {
    assert.deepEqual(jobs.filter((job) => job.browser === browser).map(({ part }) => part), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  }
  const machines = jobs.map(({ machine }) => machine);
  assert.deepEqual([...new Set(machines)].sort((one, other) => one - other), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  // Two small runs do not wait for the same machine.
  assert.notEqual(planned({ names: 'short', runNumber: 7 }).jobs[0].machine, planned({ names: 'short', runNumber: 8 }).jobs[0].machine);
});

test('pages are slowed down only for harness suites of a commit that can', () => {
  const browsers = (asked, files) => [...new Set(planned({ browsers: 'all', ...asked }, files).jobs.map(({ browser }) => browser))];
  const before = (path) => (path.endsWith('slowPage.mjs') ? undefined : read(path));
  assert.deepEqual(browsers({}), ['chromium', 'firefox', 'webkit', 'slow']);
  assert.deepEqual(browsers({}, before), ['chromium', 'firefox', 'webkit']);
  assert.deepEqual(browsers({ kind: 'live' }), ['chromium', 'firefox', 'webkit']);
  assert.throws(() => planned({ browsers: 'slow' }, before), /no slow browser/);
  assert.throws(() => planned({ browsers: 'slow', kind: 'live' }), /no slow browser/);
});

test('on a Mac each browser has one job, of harness suites only', () => {
  const { jobs } = planned({ system: 'macos', browsers: 'all', names: 'middle short', repeat: '5' });
  assert.deepEqual(jobs.map(({ browser, part, parts }) => [browser, part, parts]), [
    ['chromium', 1, 1],
    ['firefox', 1, 1],
    ['webkit', 1, 1],
  ]);
  assert.throws(() => planned({ system: 'macos', kind: 'live' }), /only the harness suites/);
  assert.throws(() => planned({ system: 'macos', browsers: 'slow' }), /no slow browser/);
  assert.throws(() => planned({ system: 'macos', names: 'long', repeat: '4' }), /too much for one run/);
  assert.throws(() => planned({ system: 'windows' }), /Not a system/);
  // Unless asked for, a run is as it was.
  assert.deepEqual(planned({ system: 'linux', browsers: 'all' }), planned({ browsers: 'all' }));
  assert.match(workflow, /^      system:\n.*\n        type: choice\n        options: \[linux, macos\]\n        default: linux$/m);
  assert.match(workflow, /^    runs-on: macos-15$/m);
  assert.match(workflow, /^      group: suites-machine-mac$/m);
});

test('what cannot run is refused before any job starts', () => {
  assert.throws(() => planned({ kind: 'other' }), /Not a kind/);
  assert.throws(() => planned({ browsers: 'msedge' }), /Not a browser/);
  assert.throws(() => planned({ names: 'gone' }), /No such suite/);
  assert.throws(() => planned({ names: '$(id)' }), /No such suite/);
  assert.throws(() => planned({ names: '--results' }), /No such suite/);
  for (const repeat of ['0', '-1', '1.5', '', '1000', '2; id']) assert.throws(() => planned({ repeat }), /Not a number of times/);
  assert.throws(() => planned({ browsers: 'webkit', repeat: '20' }), /too much for one run/);
  assert.throws(() => planned({}, (path) => (path.endsWith('times.json') ? undefined : read(path))), /merge master/);
});

const JOB = { browser: 'webkit', part: 1, parts: 2 };
const OTHER = { ...JOB, part: 2 };

test('the report names what failed, what passed at the second try and what did not run', () => {
  const { text, passed, times } = summary(
    [JOB, OTHER, { ...JOB, browser: 'firefox' }],
    [
      {
        ...JOB,
        planned: ['good', 'flaky', 'broken'],
        runs: [
          { suite: 'good', seconds: 4 },
          { suite: 'flaky', seconds: 9, failed: 'with exit code 1' },
          { suite: 'broken', seconds: 8, failed: 'stopped after 900 s' },
          { suite: 'flaky', seconds: 7, again: true },
          { suite: 'broken', seconds: 8, failed: 'with exit code 1', again: true },
        ],
      },
      { ...OTHER, planned: ['cut-off'], runs: [] },
    ]
  );
  assert.equal(passed, false);
  assert.equal(
    text,
    [
      '## Not all suites passed',
      '',
      '4 runs planned in 3 jobs.',
      '',
      '### Failed',
      '',
      '- **broken** (webkit, part 1 of 2): stopped after 900 s',
      '',
      '### Passed at the second try',
      '',
      '- **flaky** (webkit, part 1 of 2): with exit code 1',
      '',
      '### Not run to the end',
      '',
      '- cut-off (webkit, part 2 of 2): 0 of 1 runs ended',
      '- firefox, part 1 of 2: no result, see its log',
      '',
    ].join('\n')
  );
  assert.deepEqual(times, { webkit: { flaky: 7, good: 4 } });
});

test('a suite that passed at the second try does not fail the run, one of many repeated runs does', () => {
  const flaky = { suite: 'flaky', seconds: 9, failed: 'with exit code 1' };
  const good = { suite: 'flaky', seconds: 7 };
  assert.equal(summary([JOB], [{ ...JOB, planned: ['flaky'], runs: [flaky, { ...good, again: true }] }]).passed, true);
  const repeated = summary([JOB], [{ ...JOB, planned: ['flaky', 'flaky', 'flaky'], runs: [good, flaky, good] }]);
  assert.equal(repeated.passed, false);
  assert.match(repeated.text, /\*\*flaky\*\* .*: with exit code 1, 1 of 3 runs$/m);
});

test('the report is read from the folders of the jobs and ends with whether all passed', (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'suites-webkit-1'));
  const run = (matrix) =>
    spawnSync(process.execPath, [script, 'summary', dir], {
      encoding: 'utf8',
      env: { ...process.env, SUITES_MATRIX: JSON.stringify({ include: matrix }), GITHUB_STEP_SUMMARY: join(dir, 'page.md') },
    });
  writeFileSync(join(dir, 'suites-webkit-1/results.json'), JSON.stringify({ ...JOB, planned: ['good'], runs: [{ suite: 'good', seconds: 4 }] }));
  const passed = run([JOB]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^## All suites passed$/m);
  assert.match(passed.stdout, /"good": 4/);
  assert.match(readFileSync(join(dir, 'page.md'), 'utf8'), /^## All suites passed$/m);
  const missing = run([JOB, OTHER]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /webkit, part 2 of 2: no result/);
});

test('the workflow starts by hand only, reads only, and has no secret', () => {
  const [, on] = workflow.match(/^on:\n((?: .*\n|\n)+)/m);
  assert.deepEqual([...on.matchAll(/^  (\w+):/gm)].map(([, event]) => event), ['workflow_dispatch']);
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.doesNotMatch(workflow, /secrets\.|: write|environment:|cache: npm|actions\/cache/);
  // One run of a ref and browser at a time, and twelve machines for the jobs of all runs.
  assert.equal([...workflow.matchAll(/^ *concurrency:\n(?: *#.*\n)* +group: .+\n +queue: max$/gm)].length, 5);
  assert.equal([...workflow.matchAll(/^      group: suites-machine-\$\{\{ matrix\.machine \}\}$/gm)].length, 2);
  assert.doesNotMatch(workflow, /^ +max-parallel:/m);
  assert.match(workflow, /^          retention-days: 3$/m);
});

test('no input or output reaches a shell line except through the environment', () => {
  for (const [, inline, block] of workflow.matchAll(/^        run: (?!\|)(.+)$|^        run: \|\n((?: {10}.*\n|\n)+)/gm)) {
    assert.doesNotMatch(inline ?? block, /\$\{\{/);
  }
});

test('only commits on a branch or tag of the repository are tested', { skip: process.platform === 'win32' }, (t) => {
  const dir = scratch(t);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  const commit = (message) => {
    git('commit', '--quiet', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=master');
  const first = commit('first');
  const branch = commit('branch');
  git('update-ref', 'refs/remotes/origin/topic/one', branch);
  const tagged = commit('tagged');
  git('tag', 'v1.0.0');
  const stray = commit('stray');
  const [, step] = workflow.split('      - name: Find the commit\n');
  const run = step.split('        run: |\n')[1].split(/^ {0,9}\S/m)[0].replace(/^ {10}/gm, '');
  const find = (ref) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const { status } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
      cwd: dir,
      env: { ...process.env, REF: ref, GITHUB_OUTPUT: output },
    });
    return status === 0 ? readFileSync(output, 'utf8') : status;
  };
  assert.equal(find('topic/one'), `commit=${branch}\n`);
  assert.equal(find('v1.0.0'), `commit=${tagged}\n`);
  assert.equal(find(first), `commit=${first}\n`);
  for (const ref of [stray, 'gone', '0'.repeat(40), '', '--all', '$(id)', 'topic/one; id']) assert.equal(find(ref), 1, ref);
});

test('live suites get a backend that no build of master can pick up', () => {
  const action = readFileSync(new URL('../.github/actions/backend-web/action.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^      - uses: \.\/\.github\/actions\/backend-web\n        with:\n(?: *#.*\n)*          read-cache-of: staging$/m);
  assert.match(action, /^        save-if: \$\{\{ inputs\.read-cache-of == '' \}\}$/m);
  // The job it reads from, which has the cache under its name.
  assert.match(readFileSync(new URL('../.github/workflows/web.yml', import.meta.url), 'utf8'), /^  staging:$/m);
});
