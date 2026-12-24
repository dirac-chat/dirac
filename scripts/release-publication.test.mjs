import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { ASSETS } from './release-assets.mjs';
import { hostedDigest, releaseMarker, runPublication, verifyPublishedRelease, withoutMentions } from './release-publication.mjs';

const names = [...ASSETS.map(({ name }) => name), 'latest.json'];
const commit = 'a'.repeat(40);
const other = 'b'.repeat(40);

test('nothing in the notes of a release mentions a GitHub account', () => {
  assert.equal(withoutMentions('- Your name, @room and "@mentions + names", (@ada-l).'),
    '- Your name, `@room` and "`@mentions` + names", (`@ada-l`).');
  for (const kept of ['`@room` stays', 'a@example.org', 'https://example.org/@room', 'at 5 @ 6']) {
    assert.equal(withoutMentions(kept), kept);
  }
});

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
  const releaseDir = join(cwd, 'release');
  const notesFile = join(cwd, 'notes.md');
  const output = join(cwd, 'output');
  mkdirSync(releaseDir);
  writeFileSync(notesFile, 'Release notes for @room\n');
  for (const name of names) writeFileSync(join(releaseDir, name), name);

  let state = null;
  const writes = [];
  const baseEnv = {
    GITHUB_OUTPUT: output, RUNNER_TEMP: cwd,
    GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.0.0', GITHUB_SHA: commit,
    GITHUB_REPOSITORY: 'example/dirac', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', WEB_ARTIFACT_ID: '456',
    MOCK_TAG_COMMIT: commit, MOCK_LATEST: 'v1.9.3',
  };

  const makeExec = (env) => (program, args) => {
    const fail = (stderr, stdout = '') => {
      const error = new Error(stderr || stdout || `${program} failed`);
      error.status = 1;
      error.stderr = stderr;
      error.stdout = stdout;
      throw error;
    };
    if (program === 'git') {
      const tag = env.MOCK_TAG || 'v2.0.0';
      return `${env.MOCK_TAG_COMMIT}\trefs/tags/${tag}^{}\nannotation\trefs/tags/${tag}\n`;
    }
    const [kind, operation, tag] = args;
    if (kind === 'api') {
      if (operation === '--paginate' && tag === 'repos/example/dirac/releases?per_page=100') {
        if (env.MOCK_LIST_ERROR) fail('fixture cannot access repository releases');
        return JSON.stringify(env.MOCK_NO_LATEST_WITH_RELEASE ? [{ draft: false, prerelease: false }] : state ? [state] : []);
      }
      if (operation === '--paginate') return env.MOCK_DEPLOYED === 'yes' ? '100\n' : '';
      if (operation === '--include' && tag === 'repos/example/dirac/releases/latest') {
        const latest = env.MOCK_LATEST;
        const status = env.MOCK_LATEST_STATUS || (latest ? '200' : '404');
        const body = env.MOCK_LATEST_BODY || JSON.stringify(status === '200' ? { tag_name: latest } : { message: 'Not Found' });
        const out = `HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n\r\n${body}\n`;
        if (status !== '200') fail(`fixture HTTP ${status}`, out);
        return out;
      }
      return JSON.stringify(state);
    }
    if (operation === 'view') {
      if (env.MOCK_LOOKUP_ERROR) fail('fixture network error');
      if (!state) fail('release not found');
      return JSON.stringify({ apiUrl: 'https://api.github.com/repos/example/dirac/releases/99' });
    }
    const body = () => readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8');
    writes.push(operation);
    if (operation === 'create') {
      state = { tag_name: tag, draft: true, prerelease: false, body: body(), assets: [] };
    } else if (operation === 'upload') {
      state.assets = args.slice(4).map((file) => {
        const bytes = readFileSync(file);
        return {
          name: basename(file), state: 'uploaded', size: bytes.length,
          digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        };
      });
      if (env.MOCK_WRONG_DIGEST) state.assets[0].digest = `sha256:${'0'.repeat(64)}`;
    } else if (operation === 'edit') {
      state = { ...state, draft: false, immutable: false, body: body() };
      if (env.MOCK_LOST_EDIT) fail('edit lost');
    } else {
      fail(`unexpected gh operation ${operation}`);
    }
    return '';
  };

  const call = async (operation, extra = {}) => {
    writeFileSync(output, '');
    const env = { ...baseEnv, ...extra };
    try {
      await runPublication([operation, releaseDir, notesFile], env, makeExec(env));
      return { output: readFileSync(output, 'utf8') };
    } catch (error) {
      return { error: error.stderr || error.message };
    }
  };
  return {
    cwd,
    releaseDir,
    writes,
    getState: () => state,
    setState: (next) => { state = next; },
    call,
  };
}

test('only the original run can finish publication or retry the original web deployment', async (t) => {
  const { releaseDir, writes, getState, setState, call } = publicationFixture(t);
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'master',
    VERSION_INPUT: '2.0.0' };
  assert.deepEqual(await call('preflight'), { output: 'build=true\n' });
  assert.deepEqual(await call('preflight', dispatch), { output: 'build=true\n' });
  assert.match((await call('preflight', { ...dispatch, VERSION_INPUT: '2.0.0 ' })).error, /Expected a release version/);
  assert.match((await call('preflight', { MOCK_TAG_COMMIT: other })).error, /no longer points/);
  assert.match((await call('preflight', { MOCK_LOOKUP_ERROR: 'yes' })).error, /fixture network error/);
  assert.match((await call('preflight', { MOCK_LATEST: 'v2.1.0' })).error, /Latest does not permit/);
  assert.match((await call('publish', { MOCK_WRONG_DIGEST: 'yes' })).error, /uploaded draft asset digests/);

  const saved = structuredClone(getState());
  setState({ ...saved, prerelease: true });
  assert.match((await call('publish')).error, /unexpected release state/);
  setState(saved);
  assert.ok((await call('publish', { MOCK_LOST_EDIT: 'yes' })).error);
  assert.deepEqual(await call('publish'), { output: '' });
  assert.deepEqual(writes, ['create', 'upload', 'upload', 'edit']);

  assert.deepEqual(await call('preflight'), { output: 'build=false\n' });
  assert.deepEqual(await call('preflight', { GITHUB_RUN_ID: '999' }), { output: 'build=false\n' });
  assert.deepEqual(await call('preflight', dispatch), { output: 'build=false\n' });
  assert.match((await call('preflight', { GITHUB_SHA: other, MOCK_TAG_COMMIT: other })).error, /different commit/);
  assert.match((await call('publish', { WEB_ARTIFACT_ID: '999' })).error, /different run or web artifact/);
  writeFileSync(join(releaseDir, 'Dirac.apk'), 'Modified bytes');
  assert.match((await call('publish')).error, /asset digests do not match/);

  const retry = { MOCK_LATEST: 'v2.0.0', GITHUB_RUN_ATTEMPT: '2' };
  assert.deepEqual(await call('deploy', retry), { output: 'deploy=true\n' });
  assert.deepEqual(await call('deploy', { ...retry, MOCK_DEPLOYED: 'yes' }), { output: 'deploy=false\n' });
  assert.match((await call('deploy', { ...retry, GITHUB_RUN_ID: '999' })).error, /different run or web artifact/);
  assert.match((await call('deploy', { ...retry, MOCK_LATEST: 'v2.0.0 ' })).error, /Latest does not permit/);
  assert.match((await call('deploy', { ...retry, MOCK_LATEST: 'v2.1.0' })).error, /Latest does not permit/);
  const modified = structuredClone(getState());
  modified.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  setState(modified);
  assert.match((await call('preflight')).error, /asset digests do not match/);
  assert.match((await call('deploy', retry)).error, /asset digests do not match/);
  assert.deepEqual(writes, ['create', 'upload', 'upload', 'edit']);
});

test('the first release can publish and must be latest before deployment', async (t) => {
  const { writes, call } = publicationFixture(t);
  const empty = { MOCK_LATEST: '' };
  assert.match((await call('preflight', { ...empty, MOCK_LATEST_STATUS: '403' })).error, /fixture HTTP 403/);
  assert.match((await call('preflight', { ...empty, MOCK_LIST_ERROR: 'yes' })).error, /cannot access repository releases/);
  assert.match((await call('preflight', { ...empty, MOCK_NO_LATEST_WITH_RELEASE: 'yes' })).error, /published releases but no latest/);
  assert.ok((await call('preflight', { ...empty, MOCK_LATEST_BODY: '<html>' })).error);
  assert.deepEqual(await call('preflight', empty), { output: 'build=true\n' });
  assert.deepEqual(await call('publish', empty), { output: '' });
  assert.deepEqual(writes, ['create', 'upload', 'edit']);
  assert.match((await call('deploy', empty)).error, /fixture HTTP 404/);
  assert.match((await call('deploy', { MOCK_LATEST: 'v1.9.3' })).error, /Latest does not permit/);
  assert.deepEqual(await call('deploy', { MOCK_LATEST: 'v2.0.0' }), { output: 'deploy=true\n' });
});

test('pre-releases publish as normal latest releases in version order', async (t) => {
  const tag = (name) => ({ GITHUB_REF_NAME: name, MOCK_TAG: name });
  {
    const { call } = publicationFixture(t);
    const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'master' };
    assert.deepEqual(await call('preflight', { ...dispatch, VERSION_INPUT: '2.0.0-alpha.1' }), { output: 'build=true\n' });
    assert.match((await call('preflight', { ...dispatch, VERSION_INPUT: '2.0.0-preview.1' })).error, /Expected a release version/);
    assert.deepEqual(await call('preflight', { ...tag('v2.0.0-alpha.10'), MOCK_LATEST: 'v2.0.0-alpha.9' }), { output: 'build=true\n' });
    assert.deepEqual(await call('preflight', { ...tag('v2.0.0'), MOCK_LATEST: 'v2.0.0-rc.2' }), { output: 'build=true\n' });
    assert.match((await call('preflight', { ...tag('v2.0.0-alpha.9'), MOCK_LATEST: 'v2.0.0-alpha.10' })).error, /Latest does not permit/);
    assert.match((await call('preflight', { ...tag('v2.0.0-rc.1'), MOCK_LATEST: 'v2.0.0' })).error, /Latest does not permit/);
  }
  const { writes, getState, call } = publicationFixture(t);
  const first = { ...tag('v2.0.0-alpha.1'), MOCK_LATEST: '' };
  assert.deepEqual(await call('preflight', first), { output: 'build=true\n' });
  assert.deepEqual(await call('publish', first), { output: '' });
  assert.deepEqual(writes, ['create', 'upload', 'edit']);
  assert.equal(getState().prerelease, false);
  assert.deepEqual(await call('deploy', { ...first, MOCK_LATEST: 'v2.0.0-alpha.1' }), { output: 'deploy=true\n' });
  assert.match((await call('deploy', { ...first, MOCK_LATEST: 'v2.0.0-alpha.2' })).error, /Latest does not permit/);
});
