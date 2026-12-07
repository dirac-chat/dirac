import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');

function jobs(workflowText) {
  const [, body] = workflowText.split(/^jobs:\n/m);
  const sections = body.split(/^  ([\w-]+):\n/m);
  const entries = new Map();
  for (let i = 1; i < sections.length; i += 2) {
    entries.set(sections[i], sections[i + 1]);
  }
  return entries;
}

function shellStep(job, name) {
  const step = job.split(/^      - /m).find((section) => section.startsWith(`name: ${name}\n`));
  assert.ok(step, name);
  return step.split(/^        run: \|\n/m)[1].replace(/^ {10}/gm, '');
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a rehearsal and a tag use the same gated builds, with publication reserved for the tag', () => {
  const release = workflow('release');
  assert.match(release, /^  workflow_dispatch:\n    inputs:\n      version:/m);
  assert.match(release, /^  push:\n    tags: \['v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'\]$/m);
  assert.doesNotMatch(release, /^  pull_request(?:_target)?:/m);

  const releaseJobs = jobs(release);
  const preflight = releaseJobs.get('preflight');
  assert.match(preflight, /^          ref: refs\/heads\/master\n          fetch-depth: 0$/m);
  assert.doesNotMatch(preflight, /^    environment:|secrets\./m);
  assert.ok(preflight.indexOf('git merge-base --is-ancestor') < preflight.indexOf('node scripts/release-publication.mjs preflight'));
  const check = releaseJobs.get('check');
  assert.match(check, /^    needs: preflight\n    if: needs\.preflight\.outputs\.build == 'true'$/m);
  for (const [name, dependencies] of [
    ['backend', 'check'], ['desktop', '[check, backend]'], ['android', '[check, backend]'],
    ['assemble', '[check, desktop, android]'],
  ]) {
    assert.ok(releaseJobs.has(name), name);
    assert.doesNotMatch(releaseJobs.get(name), /^    if:/m, name);
    assert.ok(releaseJobs.get(name).split('\n').includes(`    needs: ${dependencies}`), name);
  }
  const tagPush = "github.event_name == 'push' && github.ref_type == 'tag'";
  for (const [name, job] of releaseJobs) {
    if (['publish', 'web'].includes(name)) {
      assert.ok(job.split('\n').includes(`    if: ${tagPush}`), name);
    } else {
      assert.doesNotMatch(job, /contents: write|wrangler-action|release-publication\.mjs publish|uses: .*workflows\/web\.yml/, name);
    }
  }
  assert.match(releaseJobs.get('publish'), /^    needs: \[assemble, backend\]$/m);
  assert.match(releaseJobs.get('web'), /^    name: Web client$/m);
  assert.match(releaseJobs.get('web'), /^    needs: publish$/m);
  assert.match(releaseJobs.get('web'), /^      web_artifact_id: \$\{\{ needs\.publish\.outputs\.web-artifact \}\}$/m);
  assert.doesNotMatch(release, /secrets: inherit/);

  const deployments = jobs(workflow('web'));
  for (const name of ['staging', 'production']) {
    const job = deployments.get(name);
    assert.ok(job.includes(`    needs: route\n    if: needs.route.outputs.target == '${name}'\n`));
    assert.ok(job.includes(`          command: deploy --env ${name}\n`));
  }
  assert.match(deployments.get('production'), /^    name: Deploy production$/m);
  assert.match(deployments.get('production'), /^          artifact-ids: \$\{\{ inputs\.web_artifact_id \}\}$/m);
  assert.match(deployments.get('production'), /name: Deploy to Cloudflare\n        if: steps\.publication\.outputs\.deploy == 'true'/);
});

test('release and staging use the existing repository secrets without environments', () => {
  const release = workflow('release');
  const web = workflow('web');
  const releaseJobs = jobs(release);
  const webJobs = jobs(web);
  const references = (job) => [...job.matchAll(/\bsecrets\.([A-Z_]+)/g)].map(([, name]) => name).sort();
  const cloudflare = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'];
  const android = ['ANDROID_KEYSTORE', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];
  const tauri = 'TAURI_SIGNING_PRIVATE_KEY';
  assert.doesNotMatch(release + web, /^    environment:/m);
  assert.deepEqual(references(releaseJobs.get('check')), [...cloudflare, ...android, tauri].sort());
  assert.deepEqual(references(releaseJobs.get('desktop')), [tauri, `${tauri}_PASSWORD`]);
  assert.deepEqual(references(releaseJobs.get('android')), android);
  assert.deepEqual(references(releaseJobs.get('web')), cloudflare);
  assert.deepEqual(references(webJobs.get('staging')), cloudflare);
  assert.deepEqual(references(webJobs.get('production')), cloudflare);
  for (const name of cloudflare) {
    const secret = '$' + `{{ secrets.${name} }}`;
    assert.ok(web.includes(`      ${name}:\n        required: true\n`));
    assert.ok(releaseJobs.get('web').includes(`      ${name}: ${secret}\n`));
  }
});

test('the ancestry step approves master and its ancestor but rejects an existing side commit', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  git('commit', '-qm', 'Ancestor', '--allow-empty');
  const ancestor = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'Master', '--allow-empty');
  const master = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', ancestor);
  git('commit', '-qm', 'Side commit', '--allow-empty');
  const side = git('rev-parse', 'HEAD');
  const step = shellStep(jobs(workflow('release')).get('preflight'), 'Require the triggering commit to be on master');

  for (const [commit, accepted] of [[master, true], [ancestor, true], [side, false], ['bad', false]]) {
    git('checkout', '-q', 'master');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step], { cwd, env: { ...env, GITHUB_SHA: commit } });
    assert.equal(result.status === 0, accepted, commit);
    assert.equal(git('rev-parse', 'HEAD'), accepted ? commit : master);
  }
});

test('the reusable workflow fails closed on malformed deploy requests', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const step = shellStep(jobs(workflow('web')).get('route'), 'Require an exact event and target');
  const repository = 'example/dirac';
  const stage = { GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch', GITHUB_REF: 'refs/heads/master',
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/web.yml@refs/heads/master`, REQUESTED_TARGET: '', WEB_ARTIFACT_ID: '' };
  const production = { ...stage, GITHUB_REF_TYPE: 'tag', GITHUB_REF: 'refs/tags/v2.0.0',
    REQUESTED_TARGET: 'production', WEB_ARTIFACT_ID: '123' };
  const cases = [
    [stage, 'staging'], [{ ...stage, REQUESTED_TARGET: 'staging' }, 'staging'], [production, 'production'],
    [{ ...stage, GITHUB_EVENT_NAME: 'workflow_dispatch' }, 'staging'],
    [{ ...stage, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/side' }],
    [{ ...production, GITHUB_EVENT_NAME: 'workflow_dispatch' }],
    [{ ...stage, REQUESTED_TARGET: 'production ' }], [{ ...stage, REQUESTED_TARGET: 'production' }],
    [{ ...stage, REQUESTED_TARGET: 'staging ' }], [{ ...stage, REQUESTED_TARGET: 'unexpected' }],
    [{ ...stage, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/master` }],
    [{ ...stage, GITHUB_EVENT_NAME: 'pull_request' }], [{ ...stage, GITHUB_REF: 'refs/heads/side' }],
    [{ ...production, REQUESTED_TARGET: 'production\n' }], [{ ...production, REQUESTED_TARGET: 'Production' }],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0 ' }], [{ ...production, WEB_ARTIFACT_ID: '123,124' }],
  ];

  for (const [inputs, target] of cases) {
    const output = join(cwd, 'output');
    rmSync(output, { force: true });
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step], { cwd,
      env: { ...process.env, ...inputs, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: repository } });
    assert.equal(result.status, target ? 0 : 1, JSON.stringify(inputs));
    if (target) assert.equal(readFileSync(output, 'utf8'), `target=${target}\n`);
    else assert.equal(existsSync(output), false);
  }
});
