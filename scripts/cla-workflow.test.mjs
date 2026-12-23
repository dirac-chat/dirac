import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

const text = readFileSync(new URL('../.github/workflows/cla.yml', import.meta.url), 'utf8');
const step = text.split(/^      - /m).find((each) => each.startsWith('name: Check who wrote the commits\n'));
const script = step.split(/^        run: \|\n/m)[1].replace(/^ {10}/gm, '');
const hasJq = spawnSync('jq', ['--version']).status === 0;

/** Runs the step on a pull request `opener` opened with `commits`. */
const check = (t, opener, commits, count = commits.length) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-cla-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pull.json'), JSON.stringify({ user: { login: opener }, commits: count }));
  writeFileSync(join(dir, 'commits.json'), JSON.stringify(commits));
  // `gh api <path> --jq <filter>`, on the files above.
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh\ncase "$2" in\n  pulls/7) f=pull ;;\n  'pulls/7/commits?per_page=100') f=commits ;;\n  *) exit 1 ;;\nesac\nexec jq -r "$4" "${dir}/$f.json"\n`
  );
  chmodSync(join(dir, 'gh'), 0o755);
  return spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, PULL: 'pulls/7' },
  });
};

const commit = (sha, author, { committer = author, verified = false } = {}) => ({
  sha,
  author: author && { login: author },
  committer: committer && { login: committer },
  commit: { author: { name: author ?? 'Somebody' }, verification: { verified } },
});

test('every commit is by the account that opened the pull request, or signed by its author', { skip: !hasJq }, (t) => {
  for (const [name, opener, commits, accepted] of [
    ['its own', 'alice', [commit('a1', 'alice'), commit('a2', 'alice')], true],
    ['its own, committed on the website', 'alice', [commit('a1', 'alice', { committer: 'web-flow', verified: true })], true],
    ['signed by another account', 'alice', [commit('a1', 'alice'), commit('b1', 'bob', { verified: true })], true],
    ['an update of the dependencies', 'dependabot[bot]', [commit('d1', 'dependabot[bot]', { committer: 'web-flow', verified: true })], true],
    ['no account', 'alice', [commit('a1', 'alice'), commit('n1', null)], false],
    ['no account, committed by its own', 'alice', [commit('n1', null, { committer: 'alice', verified: true })], false],
    ['another account, not signed', 'alice', [commit('b1', 'bob')], false],
    ['another account, signed by its own', 'alice', [commit('b1', 'bob', { committer: 'alice', verified: true })], false],
  ]) {
    const result = check(t, opener, commits);
    assert.equal(result.status === 0, accepted, `${name}: ${result.stdout}${result.stderr}`);
    if (!accepted) assert.match(result.stdout, /::error::These commits are not by the account/, name);
  }
  assert.match(check(t, 'alice', [commit('a1', 'alice')], 101).stdout, /::error::More than 100 commits/);
});

test('nobody is let through by a pattern of names', () => {
  const [, allowed] = text.match(/^          allowlist: (.+)$/m);
  assert.doesNotMatch(allowed, /\*/);
  assert.doesNotMatch(text, /actions\/checkout/);
});
