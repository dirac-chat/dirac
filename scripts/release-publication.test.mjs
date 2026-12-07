import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ASSETS } from './release-assets.mjs';
import { hostedDigest, releaseMarker, verifyPublishedRelease } from './release-publication.mjs';

const names = [...ASSETS.map(({ name }) => name), 'latest.json'];
const commit = 'a'.repeat(40);
const other = 'b'.repeat(40);
const script = fileURLToPath(new URL('./release-publication.mjs', import.meta.url));

test('a public release must match its recorded commit, run, artifact and complete asset digests', () => {
  const assets = names.map((name) => ({ name, state: 'uploaded', size: 2, digest: `sha256:${'f'.repeat(64)}` }));
  const expected = { commit, run: '123', artifact: '456', assets: hostedDigest(assets) };
  const state = { draft: false, prerelease: false, immutable: false, assets, body: `Notes\n\n${releaseMarker(expected)}\n` };
  assert.doesNotThrow(() => verifyPublishedRelease(state, expected));
  assert.doesNotThrow(() => verifyPublishedRelease(state, { commit }));
  assert.doesNotThrow(() => verifyPublishedRelease({ ...state, immutable: true }, expected));
  assert.doesNotThrow(() => verifyPublishedRelease({ ...state, immutable: undefined }, expected));
  assert.throws(() => verifyPublishedRelease(state, { ...expected, commit: other }), /different commit/);
  assert.throws(() => verifyPublishedRelease(state, { ...expected, run: '777' }), /different run or web artifact/);
  assert.throws(() => verifyPublishedRelease(state, { ...expected, artifact: '888' }), /different run or web artifact/);
  assert.throws(() => verifyPublishedRelease({ ...state, body: 'Notes' }, expected), /no verifiable build provenance/);
  assert.throws(() => verifyPublishedRelease({ ...state, assets: assets.slice(1) }, expected), /eight Dirac release files/);
  const changed = [{ ...assets[0], digest: `sha256:${'0'.repeat(64)}` }, ...assets.slice(1)];
  assert.throws(() => verifyPublishedRelease({ ...state, assets: changed }, expected), /asset digests do not match/);
  for (const change of [{ digest: 'sha256:invalid' }, { size: 0 }, { state: 'starter' }]) {
    assert.throws(() => verifyPublishedRelease({ ...state, assets: [{ ...assets[0], ...change }, ...assets.slice(1)] }, expected),
      /Incomplete release asset/);
  }
});

function publicationFixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'dirac-publication-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  mkdirSync(join(cwd, 'release'));
  writeFileSync(join(cwd, 'state.json'), 'null');
  writeFileSync(join(cwd, 'notes.md'), 'Release notes\n');
  for (const name of names) writeFileSync(join(cwd, 'release', name), name);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
printf '%s\trefs/tags/%s^{}\n' "$MOCK_TAG_COMMIT" "\${MOCK_TAG:-v2.0.0}"
printf 'annotation\trefs/tags/%s\n' "\${MOCK_TAG:-v2.0.0}"
`);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const [kind, operation, tag] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync('state.json'));
if (kind === 'api') {
  if (operation === '--paginate' && tag === 'repos/example/dirac/releases?per_page=100') {
    if (process.env.MOCK_LIST_ERROR) {
      process.exitCode = 1;
      console.error('fixture cannot access repository releases');
    } else console.log(JSON.stringify(process.env.MOCK_NO_LATEST_WITH_RELEASE ?
      [{ draft: false, prerelease: false }] : state ? [state] : []));
  } else if (operation === '--paginate') {
    if (process.env.MOCK_DEPLOYED === 'yes') console.log('100');
  } else if (operation === '--include' && tag === 'repos/example/dirac/releases/latest') {
    const latest = process.env.MOCK_LATEST;
    const status = process.env.MOCK_LATEST_STATUS || (latest ? '200' : '404');
    console.log('HTTP/2.0 ' + status + '\\r\\nContent-Type: application/json\\r\\n');
    console.log(process.env.MOCK_LATEST_BODY || JSON.stringify(status === '200' ?
      { tag_name: latest } : { message: 'Not Found' }));
    if (status !== '200') {
      process.exitCode = 1;
      console.error('fixture HTTP ' + status);
    }
  } else console.log(JSON.stringify(state));
} else if (operation === 'view') {
  if (process.env.MOCK_LOOKUP_ERROR) {
    process.exitCode = 1;
    console.error('fixture network error');
  } else if (!state) {
    process.exitCode = 1;
    console.error('release not found');
  } else {
    console.log(JSON.stringify({ apiUrl: 'https://api.github.com/repos/example/dirac/releases/99' }));
  }
} else {
  const argv = process.argv.slice(2);
  const body = () => fs.readFileSync(argv[argv.indexOf('--notes-file') + 1], 'utf8');
  fs.appendFileSync('writes.log', operation + '\\n');
  if (operation === 'create') {
    fs.writeFileSync('state.json', JSON.stringify({ tag_name: tag, draft: true, prerelease: false, body: body(), assets: [] }));
  } else if (operation === 'upload') {
    state.assets = argv.slice(4).map((file) => {
      const bytes = fs.readFileSync(file);
      return { name: path.basename(file), state: 'uploaded', size: bytes.length,
        digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    if (process.env.MOCK_WRONG_DIGEST) state.assets[0].digest = 'sha256:' + '0'.repeat(64);
    fs.writeFileSync('state.json', JSON.stringify(state));
  } else if (operation === 'edit') {
    fs.writeFileSync('state.json', JSON.stringify({ ...state, draft: false, immutable: false, body: body() }));
    if (process.env.MOCK_LOST_EDIT) process.exitCode = 1;
  } else process.exitCode = 1;
}
`);
  for (const program of ['git', 'gh']) chmodSync(join(bin, program), 0o700);
  const output = join(cwd, 'output');
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, RUNNER_TEMP: cwd,
    GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.0.0', GITHUB_SHA: commit,
    GITHUB_REPOSITORY: 'example/dirac', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', WEB_ARTIFACT_ID: '456',
    MOCK_TAG_COMMIT: commit, MOCK_LATEST: 'v1.9.3',
  };
  const call = (operation, extra = {}) => {
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [script, operation, 'release', 'notes.md'],
      { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
    if (result.status !== 0) return { error: result.stderr };
    return { output: readFileSync(output, 'utf8') };
  };
  return { cwd, call };
}

test('only the original run can finish publication or retry the original web deployment', { skip: process.platform === 'win32' }, (t) => {
  const { cwd, call } = publicationFixture(t);
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'master',
    VERSION_INPUT: '2.0.0' };
  assert.deepEqual(call('preflight'), { output: 'build=true\n' });
  assert.deepEqual(call('preflight', dispatch), { output: 'build=true\n' });
  assert.match(call('preflight', { ...dispatch, VERSION_INPUT: '2.0.0 ' }).error, /Expected a release version/);
  assert.match(call('preflight', { MOCK_TAG_COMMIT: other }).error, /no longer points/);
  assert.match(call('preflight', { MOCK_LOOKUP_ERROR: 'yes' }).error, /fixture network error/);
  assert.match(call('preflight', { MOCK_LATEST: 'v2.1.0' }).error, /Latest does not permit/);
  assert.match(call('publish', { MOCK_WRONG_DIGEST: 'yes' }).error, /uploaded draft asset digests/);

  const save = readFileSync(join(cwd, 'state.json'), 'utf8');
  writeFileSync(join(cwd, 'state.json'), JSON.stringify({ ...JSON.parse(save), prerelease: true }));
  assert.match(call('publish').error, /unexpected release state/);
  writeFileSync(join(cwd, 'state.json'), save);
  assert.ok(call('publish', { MOCK_LOST_EDIT: 'yes' }).error);
  assert.deepEqual(call('publish'), { output: '' });
  assert.equal(readFileSync(join(cwd, 'writes.log'), 'utf8'), 'create\nupload\nupload\nedit\n');

  assert.deepEqual(call('preflight'), { output: 'build=false\n' });
  assert.deepEqual(call('preflight', { GITHUB_RUN_ID: '999' }), { output: 'build=false\n' });
  assert.deepEqual(call('preflight', dispatch), { output: 'build=false\n' });
  assert.match(call('preflight', { GITHUB_SHA: other, MOCK_TAG_COMMIT: other }).error, /different commit/);
  assert.match(call('publish', { WEB_ARTIFACT_ID: '999' }).error, /different run or web artifact/);
  writeFileSync(join(cwd, 'release', 'Dirac.apk'), 'Modified bytes');
  assert.match(call('publish').error, /asset digests do not match/);

  const retry = { MOCK_LATEST: 'v2.0.0', GITHUB_RUN_ATTEMPT: '2' };
  assert.deepEqual(call('deploy', retry), { output: 'deploy=true\n' });
  assert.deepEqual(call('deploy', { ...retry, MOCK_DEPLOYED: 'yes' }), { output: 'deploy=false\n' });
  assert.match(call('deploy', { ...retry, GITHUB_RUN_ID: '999' }).error, /different run or web artifact/);
  assert.match(call('deploy', { ...retry, MOCK_LATEST: 'v2.0.0 ' }).error, /Latest does not permit/);
  assert.match(call('deploy', { ...retry, MOCK_LATEST: 'v2.1.0' }).error, /Latest does not permit/);
  const modified = JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8'));
  modified.assets[0].digest = 'sha256:' + '0'.repeat(64);
  writeFileSync(join(cwd, 'state.json'), JSON.stringify(modified));
  assert.match(call('preflight').error, /asset digests do not match/);
  assert.match(call('deploy', retry).error, /asset digests do not match/);
  assert.equal(readFileSync(join(cwd, 'writes.log'), 'utf8'), 'create\nupload\nupload\nedit\n');
});

test('the first release can publish and must be latest before deployment', { skip: process.platform === 'win32' }, (t) => {
  const { cwd, call } = publicationFixture(t);
  const empty = { MOCK_LATEST: '' };
  assert.match(call('preflight', { ...empty, MOCK_LATEST_STATUS: '403' }).error, /fixture HTTP 403/);
  assert.match(call('preflight', { ...empty, MOCK_LIST_ERROR: 'yes' }).error, /cannot access repository releases/);
  assert.match(call('preflight', { ...empty, MOCK_NO_LATEST_WITH_RELEASE: 'yes' }).error, /published releases but no latest/);
  assert.ok(call('preflight', { ...empty, MOCK_LATEST_BODY: '<html>' }).error);
  assert.deepEqual(call('preflight', empty), { output: 'build=true\n' });
  assert.deepEqual(call('publish', empty), { output: '' });
  assert.equal(readFileSync(join(cwd, 'writes.log'), 'utf8'), 'create\nupload\nedit\n');
  assert.match(call('deploy', empty).error, /fixture HTTP 404/);
  assert.match(call('deploy', { MOCK_LATEST: 'v1.9.3' }).error, /Latest does not permit/);
  assert.deepEqual(call('deploy', { MOCK_LATEST: 'v2.0.0' }), { output: 'deploy=true\n' });
});

test('pre-releases publish as normal latest releases in version order', { skip: process.platform === 'win32' }, (t) => {
  const tag = (name) => ({ GITHUB_REF_NAME: name, MOCK_TAG: name });
  {
    const { call } = publicationFixture(t);
    const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'master' };
    assert.deepEqual(call('preflight', { ...dispatch, VERSION_INPUT: '2.0.0-alpha.1' }), { output: 'build=true\n' });
    for (const version of ['2.0.0-alpha.01', '2.0.0-alpha.0', '2.0.0-preview.1', '2.0.0+7', '2.0.0-alpha', '2.0.0-rc.1.1']) {
      assert.match(call('preflight', { ...dispatch, VERSION_INPUT: version }).error, /Expected a release version/, version);
    }
    for (const [name, latest] of [
      ['v2.0.0-alpha.2', 'v2.0.0-alpha.1'], ['v2.0.0-alpha.10', 'v2.0.0-alpha.9'], ['v2.0.0-beta.1', 'v2.0.0-alpha.10'],
      ['v2.0.0-rc.1', 'v2.0.0-beta.3'], ['v2.0.0', 'v2.0.0-rc.2'], ['v2.0.0-alpha.1', 'v1.9.3'], ['v2.1.0-alpha.1', 'v2.0.0'],
    ]) {
      assert.deepEqual(call('preflight', { ...tag(name), MOCK_LATEST: latest }), { output: 'build=true\n' }, `${name} after ${latest}`);
    }
    for (const [name, latest] of [
      ['v2.0.0-alpha.9', 'v2.0.0-alpha.10'], ['v2.0.0-rc.1', 'v2.0.0'], ['v2.0.0-alpha.3', 'v2.0.0-beta.1'],
      ['v2.0.0-beta.1', 'v2.0.0-rc.1'], ['v2.0.0', 'v2.0.1-alpha.1'],
    ]) {
      assert.match(call('preflight', { ...tag(name), MOCK_LATEST: latest }).error, /Latest does not permit/, `${name} after ${latest}`);
    }
  }
  // The first release of all is a pre-release; it becomes latest, and only then deploys.
  const { cwd, call } = publicationFixture(t);
  const first = { ...tag('v2.0.0-alpha.1'), MOCK_LATEST: '' };
  assert.deepEqual(call('preflight', first), { output: 'build=true\n' });
  assert.deepEqual(call('publish', first), { output: '' });
  assert.equal(readFileSync(join(cwd, 'writes.log'), 'utf8'), 'create\nupload\nedit\n');
  assert.equal(JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8')).prerelease, false);
  assert.deepEqual(call('deploy', { ...first, MOCK_LATEST: 'v2.0.0-alpha.1' }), { output: 'deploy=true\n' });
  assert.match(call('deploy', { ...first, MOCK_LATEST: 'v2.0.0-alpha.2' }).error, /Latest does not permit/);
});
