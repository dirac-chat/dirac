import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDENTITY, identity } from './msix.mjs';
import { CREDENTIALS } from './os-signing.mjs';
import { ASSETS } from './release-assets.mjs';
import { hostedDigest, releaseMarker } from './release-publication.mjs';

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');

// Every use of an action, in the workflows and the repository's own actions.
const USES = [
  ...readdirSync(new URL('../.github/workflows/', import.meta.url)).map((name) => `workflows/${name}`),
  ...readdirSync(new URL('../.github/actions/', import.meta.url)).map((name) => `actions/${name}/action.yml`),
].flatMap((file) =>
  [...readFileSync(new URL(`../.github/${file}`, import.meta.url), 'utf8').matchAll(/\buses: (.+)$/gm)]
    .map(([, use]) => ({ file, use })));
/** The line that uses `action`, which every workflow writes the same. */
const use = (action) => `uses: ${USES.find((each) => each.use.startsWith(`${action}@`))?.use}`;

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
  const [, run] = step.match(/^        run: (.+)$/m);
  return run === '|' ? step.split(/^        run: \|\n/m)[1].replace(/^ {10}/gm, '') : run;
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every action is pinned to one commit, the same everywhere, with its version beside it', () => {
  assert.ok(USES.length > 60);
  const pins = new Map();
  for (const { file, use: used } of USES) {
    if (used.startsWith('./')) continue;
    const [, action, pin] = used.match(/^([\w.-]+\/[\w./-]+)@([a-f0-9]{40} # v\d+(?:\.\d+)+)$/) ?? [];
    assert.ok(action, `${file}: ${used}`);
    assert.equal(pins.get(action) ?? pin, pin, `${file}: ${action}`);
    pins.set(action, pin);
  }
});

test('a command on the line of its `run:` is one YAML reads as text', () => {
  const files = ['workflows', 'actions'].flatMap((folder) =>
    readdirSync(new URL(`../.github/${folder}/`, import.meta.url)).map((name) =>
      folder === 'actions' ? `${folder}/${name}/action.yml` : `${folder}/${name}`));
  let commands = 0;
  for (const file of files) {
    const text = readFileSync(new URL(`../.github/${file}`, import.meta.url), 'utf8');
    for (const [, command] of text.matchAll(/^ *(?:- )?run: ([^|>"'].*)$/gm)) {
      commands += 1;
      // A colon at the end or before a space makes a key, a # after a space a comment.
      assert.doesNotMatch(command, /:\s|:$|\s#/, file);
    }
  }
  assert.ok(commands > 10);
});

test('workflows compile with the versions of the lock files, and updates wait a week', () => {
  const commands = [];
  for (const file of new Set(USES.map(({ file }) => file))) {
    const text = readFileSync(new URL(`../.github/${file}`, import.meta.url), 'utf8');
    for (const [command] of text.matchAll(/\bcargo (?:build|test|clippy|run|install) .*/g)) {
      commands.push(command);
      assert.match(command, / --locked\b/, `${file}: ${command}`);
    }
  }
  assert.ok(commands.length > 10);
  const updates = readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8').split(/^  - package-ecosystem: /m).slice(1);
  assert.ok(updates.length >= 2);
  for (const update of updates) assert.match(update, /^    cooldown:\n      default-days: 7$/m);
});

test('no workflow gives its jobs more than reading the code, and no checkout keeps the token', () => {
  const writes = new Map([['release publish', ['contents']], ['cla cla', ['actions', 'contents', 'pull-requests']]]);
  for (const file of readdirSync(new URL('../.github/workflows/', import.meta.url))) {
    const name = file.replace(/\.yml$/, '');
    const text = workflow(name);
    assert.match(text, /^permissions:(?: \{\}|\n  contents: read)\n\n/m, name);
    for (const [job, body] of jobs(text)) {
      const granted = [...body.matchAll(/^      ([\w-]+): write\b/gm)].map(([, scope]) => scope);
      assert.deepEqual(granted, writes.get(`${name} ${job}`) ?? [], `${name} ${job}`);
      for (const step of body.split(/^      - /m).filter((each) => each.startsWith('uses: actions/checkout@'))) {
        assert.match(step, /^          persist-credentials: false$/m, `${name} ${job}`);
      }
    }
  }
});

test('a rehearsal and a tag use the same gated builds, with publication reserved for the tag', () => {
  const release = workflow('release');
  assert.match(release, /^  workflow_dispatch:\n    inputs:\n      version:/m);
  assert.ok(release.includes([
    '  push:', '    # scripts/version.mjs checks the exact form before anything is built.', '    tags:',
    "      - 'v[0-9]+.[0-9]+.[0-9]+'", "      - 'v[0-9]+.[0-9]+.[0-9]+-alpha.[0-9]+'",
    "      - 'v[0-9]+.[0-9]+.[0-9]+-beta.[0-9]+'", "      - 'v[0-9]+.[0-9]+.[0-9]+-rc.[0-9]+'", '',
  ].join('\n')));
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
    ['sign', '[check, desktop]'], ['assemble', '[check, desktop, sign, android]'],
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
      assert.doesNotMatch(job, /contents: write|wrangler|release-publication\.mjs publish|uses: .*workflows\/web\.yml/, name);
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
    const needs = name === 'staging' ? '[route, staging-build]' : 'route';
    assert.ok(job.includes(`    needs: ${needs}\n    if: needs.route.outputs.target == '${name}'\n`));
    assert.ok(shellStep(job, 'Deploy to Cloudflare').endsWith(` deploy --env ${name}`));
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
  const signing = Object.values(CREDENTIALS).flat().filter((name) => name !== 'SIGNPATH_ORGANIZATION_ID');
  const distinct = (job) => [...new Set(references(job))];
  assert.doesNotMatch(release + web, /^    environment:/m);
  assert.deepEqual(references(releaseJobs.get('check')), [...cloudflare, ...android, tauri, ...signing].sort());
  assert.deepEqual(distinct(releaseJobs.get('desktop')), signing.sort());
  assert.deepEqual(references(releaseJobs.get('sign')), [tauri, `${tauri}_PASSWORD`]);
  const upload = ['ANDROID_UPLOAD_KEYSTORE', 'ANDROID_UPLOAD_KEYSTORE_PASSWORD', 'ANDROID_UPLOAD_KEY_ALIAS', 'ANDROID_UPLOAD_KEY_PASSWORD'];
  assert.deepEqual(references(releaseJobs.get('android')), ['ANDROID_GOOGLE_SERVICES_JSON', ...android, ...upload]);
  assert.deepEqual(references(releaseJobs.get('web')), cloudflare);
  assert.deepEqual(references(webJobs.get('staging')), cloudflare);
  assert.deepEqual(references(webJobs.get('production')), cloudflare);
  for (const name of cloudflare) {
    const secret = '$' + `{{ secrets.${name} }}`;
    assert.ok(web.includes(`      ${name}:\n        required: true\n`));
    assert.ok(releaseJobs.get('web').includes(`      ${name}: ${secret}\n`));
  }
});

test("jobs with Cloudflare's token build nothing and install only the locked Wrangler, without install scripts", () => {
  const locked = 'npm ci --ignore-scripts --prefix scripts/wrangler';
  const manifest = JSON.parse(readFileSync(new URL('./wrangler/package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('./wrangler/package-lock.json', import.meta.url), 'utf8'));
  assert.match(manifest.dependencies.wrangler, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages['node_modules/wrangler'].version, manifest.dependencies.wrangler);
  for (const [path, { resolved, integrity }] of Object.entries(lock.packages)) {
    if (!path) continue;
    assert.ok(resolved.startsWith('https://registry.npmjs.org/') && integrity.startsWith('sha512-'), path);
  }
  const deploying = [];
  for (const file of readdirSync(new URL('../.github/workflows/', import.meta.url))) {
    const text = workflow(file.replace(/\.yml$/, ''));
    assert.doesNotMatch(text, /uses: cloudflare\/|npx [^\n]*wrangler|wrangler@/, file);
    for (const [name, job] of jobs(text)) {
      // "check" only looks whether it is set; "web" hands it to web.yml.
      if (!job.includes('secrets.CLOUDFLARE_API_TOKEN') || (file === 'release.yml' && ['check', 'web'].includes(name))) continue;
      deploying.push(`${file} ${name}`);
      const installs = [...job.matchAll(/\b(?:npm|npx|cargo) .+/g)].map(([command]) => command);
      assert.deepEqual(installs, [locked], `${file} ${name}`);
      assert.doesNotMatch(job, /uses: \.\//);
      assert.equal(shellStep(job, 'Install Wrangler'), locked);
      const deploy = job.split(/^      - /m).find((step) => step.startsWith('name: Deploy to Cloudflare\n'));
      assert.match(deploy, /^        run: node \S*scripts\/wrangler\/node_modules\/wrangler\/bin\/wrangler\.js"? deploy /m);
    }
  }
  assert.deepEqual(deploying, ['gateway.yml deploy', 'web.yml staging', 'web.yml production']);

  // Staging's builds are made, and so deployed, one after the other, from the run's own artifact.
  const web = jobs(workflow('web'));
  assert.match(web.get('staging-build'), /^    concurrency:\n(?:      #.*\n)*      group: web-staging-build\n      cancel-in-progress: false$/m);
  assert.match(web.get('staging-build'), /^      artifact: \$\{\{ steps\.web\.outputs\.artifact-id \}\}$/m);
  assert.match(web.get('staging-build'), /^        id: web\n        with:\n          name: staging-web-\$\{\{ github\.run_attempt \}\}\n          path: web\/dist\n          include-hidden-files: true$/m);
  assert.match(web.get('staging'), /^          artifact-ids: \$\{\{ needs\.staging-build\.outputs\.artifact \}\}\n          path: web\/dist$/m);
});

test('production deploy shell steps work in a checkout with no installed packages', {
  skip: process.platform === 'win32',
}, (t) => {
  const cwd = scratch(t);
  const copy = (path) => cpSync(new URL(`../${path}`, import.meta.url), join(cwd, path), {
    recursive: true,
    filter: (source) => !source.endsWith('/node_modules'),
  });
  copy('scripts');
  mkdirSync(join(cwd, 'web'));
  copy('web/element-call');
  copy('web/deploymentHeaders.mjs');
  copy('web/wrangler.jsonc');
  assert.ok(!existsSync(join(cwd, 'node_modules')));
  assert.ok(!existsSync(join(cwd, 'web/node_modules')));

  const repository = 'example/dirac';
  const commit = 'a'.repeat(40);
  const previous = 'b'.repeat(40);
  const tag = 'v2.0.0-alpha.2';
  const assets = [...ASSETS.map(({ name }) => name), 'latest.json'].map((name) => ({
    name, size: 10, state: 'uploaded', digest: `sha256:${'c'.repeat(64)}`,
  }));
  const release = (tag_name, sha, run, artifact) => ({
    tag_name, draft: false, prerelease: false, assets,
    body: releaseMarker({ commit: sha, run, artifact, assets: hostedDigest(assets) }),
  });
  const api = `repos/${repository}`;
  const created = '2026-01-01T00:00:00Z';
  const outputs = {
    [`release view ${tag} --json apiUrl`]: { apiUrl: `https://api.github.com/${api}/releases/1` },
    [`api ${api}/releases/1`]: release(tag, commit, '10', '20'),
    [`api --include ${api}/releases/latest`]: `HTTP/2 200 OK\n\n${JSON.stringify({ tag_name: tag })}`,
    [`api ${api}/actions/workflows/release.yml/runs?event=push&status=success&per_page=1`]: {
      workflow_runs: [{ id: 8, head_branch: 'v2.0.0-alpha.1', head_sha: previous }],
    },
    [`api ${api}/releases/tags/v2.0.0-alpha.1`]: release('v2.0.0-alpha.1', previous, '8', '9'),
    [`api ${api}/actions/artifacts/9`]: {
      id: 9, expired: false, workflow_run: { id: 8 }, created_at: created,
    },
    [`ls-remote --exit-code origin refs/tags/${tag} refs/tags/${tag}^{}`]: `${commit}\trefs/tags/${tag}\n`,
  };
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  const fixture = `#!/usr/bin/env node
const answer = ${JSON.stringify(outputs)}[process.argv.slice(2).join(' ')];
if (answer === undefined) process.exit(1);
console.log(typeof answer === 'string' ? answer : JSON.stringify(answer));
`;
  for (const command of ['gh', 'git']) writeFileSync(join(bin, command), fixture, { mode: 0o755 });

  const temp = join(cwd, 'runner');
  const dist = join(temp, 'dirac-web/dist');
  const prior = join(temp, 'dirac-web-previous');
  const oldChunk = 'assets/previous-abcdefgh.js';
  const buildId = Date.parse(created) + 60_000;
  for (const [dir, file] of [[dist, 'assets/current-abcdefgh.js'], [prior, oldChunk]]) {
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, file), file);
    writeFileSync(join(dir, 'index.html'), dir === prior ? '<p>Previous</p>' : '<p>Current</p>');
  }
  writeFileSync(join(dist, 'web-build.json'), JSON.stringify({
    commit, version: tag.slice(1), protocol: 45, builtAt: buildId,
  }));
  writeFileSync(join(cwd, 'site.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
globalThis.fetch = async (url, options) => {
  assert.equal(url.origin, 'https://app.dirac.chat');
  if (!process.env.FIXTURE_DEPLOYED) {
    if (url.pathname === '/') return new Response('<p>Previous</p>');
    assert.equal(url.pathname, '/web-asset-history.json');
    return new Response(null, { status: 404 });
  }
  if (url.pathname === '/web-build.json') {
    return new Response(readFileSync(join(process.env.FIXTURE_DEPLOYED, 'web-build.json')), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  assert.equal(url.pathname, '/${oldChunk}');
  assert.equal(options.method, 'HEAD');
  assert.equal(readFileSync(join(process.env.FIXTURE_DEPLOYED, url.pathname), 'utf8'), '${oldChunk}');
  return new Response(null, { status: 200 });
};
`);
  const output = join(temp, 'output');
  const env = {
    PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
    NODE_OPTIONS: '--import=./site.mjs',
    GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: tag, GITHUB_SHA: commit,
    GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: '10', GITHUB_RUN_ATTEMPT: '1',
    WEB_ARTIFACT_ID: '20', GITHUB_OUTPUT: output, RUNNER_TEMP: temp,
  };
  const job = jobs(workflow('web')).get('production');
  const step = (name, extra) => execFileSync(
    'bash', ['-eo', 'pipefail', '-c', shellStep(job, name)], { cwd, env: { ...env, ...extra } }
  );
  step('Verify the published release and original web artifact');
  assert.equal(readFileSync(output, 'utf8'), 'deploy=true\n');
  step('Copy the production deployment configuration');
  assert.ok(existsSync(join(temp, 'dirac-web/wrangler.jsonc')));
  step("Find the previous release's web artifact for the first deployment with retention");
  assert.match(readFileSync(output, 'utf8'), new RegExp(`run=8\nartifact=9\ncreated=${Date.parse(created)}\n$`));
  step('Keep recently deployed assets', {
    PREVIOUS_ARTIFACT: 'success',
    PREVIOUS_CREATED: String(Date.parse(created)),
  });
  assert.deepEqual(JSON.parse(readFileSync(join(temp, 'web-assets-to-verify.json'), 'utf8')), {
    id: buildId, paths: [oldChunk],
  });
  step('Check that the previous build still loads', { FIXTURE_DEPLOYED: dist });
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
    [{ ...stage, REQUESTED_TARGET: 'production' }], [{ ...stage, REQUESTED_TARGET: 'staging ' }],
    [{ ...stage, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/master` }],
    [{ ...stage, GITHUB_EVENT_NAME: 'pull_request' }], [{ ...stage, GITHUB_REF: 'refs/heads/side' }],
    [{ ...production, REQUESTED_TARGET: 'production\n' }], [{ ...production, REQUESTED_TARGET: 'Production' }],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0 ' }], [{ ...production, WEB_ARTIFACT_ID: '123,124' }],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-alpha.1' }, 'production'],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-rc.3' }, 'production'],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-alpha.01' }], [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-preview.1' }],
  ];
  // Run all cases inside one bash process using subshells so we don't spawn 19 bash processes.
  const script = join(cwd, 'route.sh');
  writeFileSync(script, `set -eo pipefail\n${step}\n`);
  const runner = cases.map(([inputs], i) => {
    const out = join(cwd, `out-${i}`);
    const assigns = Object.entries({ ...inputs, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: repository })
      .map(([k, v]) => `${k}=${JSON.stringify(v).replace(/\$/g, '\\$')}`).join(' ');
    return `(export ${assigns}; bash ${JSON.stringify(script)}) >/dev/null 2>&1; printf '%d\\n' "$?"`;
  }).join('\n');
  const res = spawnSync('bash', ['-c', runner], { cwd, encoding: 'utf8' });
  const statuses = res.stdout.trim().split('\n').map(Number);
  cases.forEach(([inputs, target], i) => {
    const out = join(cwd, `out-${i}`);
    assert.equal(statuses[i], target ? 0 : 1, JSON.stringify(inputs));
    if (target) assert.equal(readFileSync(out, 'utf8'), `target=${target}\n`);
    else assert.equal(existsSync(out), false);
  });
});

test('test builds are started by hand on master and publish nothing', () => {
  const text = workflow('test-builds');
  const [, triggers] = text.match(/^on:\n([\s\S]*?)^\S/m);
  assert.deepEqual([...triggers.matchAll(/^  (\S+):/gm)].map(([, name]) => name), ['workflow_dispatch']);
  assert.match(text, /^permissions:\n  contents: read\n\n/m);
  assert.doesNotMatch(text, /: write\b|^\s*permissions:\s*write-all|^    permissions:|^    environment:/m);
  // No release, deployment, tag or push of any kind, and no token to make one with.
  assert.doesNotMatch(text,
    /release-publication|release-assets|gh release|action-gh-release|wrangler|deploy|workflows\/web\.yml|git tag|git push|GH_TOKEN|github\.token|secrets: inherit/i);

  const testJobs = jobs(text);
  assert.deepEqual([...testJobs.keys()], ['check', 'backend', 'android', 'desktop']);
  const check = testJobs.get('check');
  assert.ok(check.indexOf('name: Require master\n') < check.indexOf('uses: actions/checkout'));
  assert.ok(check.indexOf('git merge-base --is-ancestor') < check.indexOf('scripts/test-build.mjs'));
  assert.match(testJobs.get('backend'), /^    needs: check$/m);
  assert.match(testJobs.get('android'), /^    needs: \[check, backend\]$/m);

  // The test app, never the production one, at the test version, in one artifact.
  const android = testJobs.get('android');
  assert.match(android, /npx tauri android init --config src-tauri\/tauri\.dev\.conf\.json\n/);
  assert.match(android, /npx tauri android build --apk .*\\\n +--config src-tauri\/tauri\.dev\.conf\.json --config "\$RUNNER_TEMP\/test-build\.conf\.json"\n/);
  assert.match(android, /test "\$PACKAGE" = chat\.dirac\.dev \|\|/);
  assert.match(android, / versionName='\$TEST_VERSION'/);
  assert.match(android, / versionCode='\$TEST_VERSION_CODE'/);
  assert.match(android, /apksigner" verify --print-certs/);
  assert.match(android, /^          name: dirac-test-android\n          path: out\/dirac-test-\*\.apk\n          if-no-files-found: error\n          retention-days: 7$/m);
  const devConfig = JSON.parse(readFileSync(new URL('../src-tauri/tauri.dev.conf.json', import.meta.url), 'utf8'));
  assert.equal(devConfig.identifier, 'chat.dirac.dev');
  assert.match(android, new RegExp(`application-label:'${devConfig.productName}'`));
});

test('test builds scope signing and optional Firebase secrets to the Android build', () => {
  const text = workflow('test-builds');
  const testJobs = jobs(text);
  const references = (job) => [...job.matchAll(/\bsecrets\.([A-Z_]+)/g)].map(([, name]) => name).sort();
  const android = ['ANDROID_KEYSTORE', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];
  const androidBuild = ['ANDROID_GOOGLE_SERVICES_JSON', ...android];
  assert.deepEqual([...new Set(references(text))], androidBuild);
  assert.deepEqual(references(testJobs.get('check')), android);
  assert.deepEqual(references(testJobs.get('backend')), []);
  assert.deepEqual(references(testJobs.get('android')), androidBuild);
  assert.deepEqual(references(testJobs.get('desktop')), []);
  assert.doesNotMatch(text, /TAURI_SIGNING/);
  assert.doesNotMatch(text, /echo "\$ANDROID_|printf '%s' "\$ANDROID_(?!KEYSTORE" \| base64 -d > "\$KEYSTORE")/);
});

test('test builds refuse anything but a manual run of master', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const step = shellStep(jobs(workflow('test-builds')).get('check'), 'Require master');
  const sha = 'c0ffee1d2e3f40516273849a5b6c7d8e9f0a1b2c';
  const master = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/master', GITHUB_SHA: sha };
  const cases = [
    [master, true],
    [{ ...master, GITHUB_REF: 'refs/heads/side' }, false],
    [{ ...master, GITHUB_REF: 'refs/tags/v2.0.0' }, false],
    [{ ...master, GITHUB_REF: 'refs/heads/master ' }, false],
    [{ ...master, GITHUB_EVENT_NAME: 'push' }, false],
    [{ ...master, GITHUB_SHA: 'master' }, false],
  ];
  const script = join(cwd, 'master.sh');
  writeFileSync(script, `set -eo pipefail\n${step}\n`);
  const runner = cases.map(([inputs]) => {
    const assigns = Object.entries(inputs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    return `(export ${assigns}; bash ${JSON.stringify(script)}) >/dev/null 2>&1; printf '%d\\n' "$?"`;
  }).join('\n');
  const statuses = spawnSync('bash', ['-c', runner], { cwd, encoding: 'utf8' }).stdout.trim().split('\n').map(Number);
  cases.forEach(([inputs, accepted], i) => {
    assert.equal(statuses[i] === 0, accepted, JSON.stringify(inputs));
  });
});

test('both Android builds check the signed APK for stripped libraries and size', () => {
  for (const [name, apk] of [['release', 'out/Dirac.apk'], ['test-builds', '"$OUT"']]) {
    const step = shellStep(jobs(workflow(name)).get('android'), 'Check and sign the universal APK');
    const check = step.indexOf(`node scripts/check-android-size.mjs ${apk}\n`);
    assert.ok(check > step.indexOf('apksigner" sign'), name);
  }
  const android = jobs(workflow('test-builds')).get('android');
  assert.match(android, /^          name: dirac-test-android-symbols\n          path: \|\n            src-tauri\/target\/aarch64-linux-android\/release\/libdirac_lib\.so\n            src-tauri\/target\/armv7-linux-androideabi\/release\/libdirac_lib\.so\n          if-no-files-found: error\n          retention-days: 7$/m);
});

test('no CI build opens the webview to an attached computer', () => {
  // webview_inspectable in src-tauri/src/lib.rs: only a build made with the flag.
  for (const name of ['release', 'test-builds', 'checks', 'web', 'desktop-smoke']) {
    assert.doesNotMatch(workflow(name), /DIRAC_WEBVIEW_INSPECTION/, name);
  }
  const lib = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  assert.match(lib, /option_env!\("DIRAC_WEBVIEW_INSPECTION"\)/);
  assert.match(lib, /identifier == TEST_IDENTIFIER && \(debug \|\| requested == Some\("1"\)\)/);
  const local = readFileSync(new URL('./build-android.ps1', import.meta.url), 'utf8');
  assert.match(local, /^  \$env:DIRAC_WEBVIEW_INSPECTION = '1'$/m);
});

test('the release APK carries the versionCode of its version, pre-releases included', () => {
  const android = jobs(workflow('release')).get('android');
  const build = shellStep(android, 'Build the APK');
  assert.ok(build.includes('node scripts/version.mjs android-config "$RELEASE_TAG" "$RUNNER_TEMP/version-code.conf.json"\n'));
  assert.ok(build.includes('npx tauri android build --apk --target aarch64 --target armv7 --config "$RUNNER_TEMP/version-code.conf.json"\n'));
  const check = shellStep(android, 'Check and sign the universal APK');
  assert.ok(check.includes('version_code="$(node scripts/version.mjs android-code "$RELEASE_TAG")"\n'));
  assert.ok(check.includes(`grep -Fq " versionCode='$version_code'" <<< "$package_badging"`));
  assert.ok(check.includes(`grep -Fq " versionName='\${RELEASE_TAG#v}'" <<< "$package_badging"`));
  assert.doesNotMatch(android, /1000000/);
});

test('the app bundle for Google Play comes from the same build and cannot hold up the release', () => {
  const android = jobs(workflow('release')).get('android');
  const steps = android.split(/^      - /m);
  const at = (start) => steps.findIndex((step) => step.startsWith(start));
  const apk = at(`${use('actions/upload-artifact')}\n        with:\n          name: android\n`);
  const build = at('name: Build the app bundle for Google Play\n');
  const check = at('name: Check and sign the app bundle\n');
  const upload = at(`${use('actions/upload-artifact')}\n        if: steps.bundle-check.outcome`);
  assert.ok(apk > 0 && apk < build && build < check && check < upload, 'the bundle comes after the APK is uploaded');
  for (const index of [build, check, upload]) {
    assert.match(steps[index], /^        continue-on-error: true$/m);
  }
  for (const index of [build, check]) assert.match(steps[index], /^        timeout-minutes: \d+$/m);
  // Gradle packages the libraries the APK build compiled; nothing is compiled again.
  assert.match(steps[build], /\.\/gradlew bundleUniversalRelease\n *-x rustBuildUniversalRelease\n/);
  assert.doesNotMatch(steps[build], /tauri android build/);
  assert.match(steps[check], /^        if: steps\.bundle\.outcome == 'success'$/m);
  const script = shellStep(android, 'Check and sign the app bundle');
  for (const required of [
    'test "$PACKAGE" = chat.dirac',
    'node scripts/check-android-apk.mjs "$AAB"',
    'node scripts/check-android-size.mjs "$AAB"',
    'node scripts/check-android-page-size.mjs "$RUNNER_TEMP/dirac.apks"',
    'sha256sum -c --quiet -',
    '"$(cat scripts/android-upload-cert.sha256)"',
  ]) {
    assert.ok(script.includes(required), required);
  }
  // Unsigned while none of the upload key's secrets are set; half a set is an error.
  assert.ok(script.indexOf('if [ "$set_count" = 0 ]; then') < script.indexOf('jarsigner -keystore'));
  assert.match(steps[upload], /^          name: android-bundle\n          path: out\/Dirac\.aab$/m);
  assert.match(readFileSync(new URL('./android-upload-cert.sha256', import.meta.url), 'utf8'), /^[0-9a-f]{64}\n$/);
  // The release itself never waits for or contains the bundle.
  const assemble = jobs(workflow('release')).get('assemble');
  assert.ok(assemble.includes("pattern: '{desktop-*,signatures,android,notes}'"));
  assert.ok(!ASSETS.some((asset) => asset.name.endsWith('.aab')));
});

test('a release takes no compiled code from a cache', () => {
  const release = workflow('release');
  assert.doesNotMatch(release, /rust-cache@|actions\/cache/);
  for (const [name, job] of jobs(release)) {
    for (const step of job.split(/^      - /m).filter((each) => /setup-gradle@|backend-web$/m.test(each.split('\n')[0]))) {
      assert.match(step, step.includes('setup-gradle@') ? /^          cache-disabled: true$/m : /^          cache: 'false'$/m, name);
    }
  }
  const action = readFileSync(new URL('../.github/actions/backend-web/action.yml', import.meta.url), 'utf8');
  assert.match(action, /^inputs:\n  cache:\n    description: .+\n    default: 'true'$/m);
  const caches = action.split(/^    - /m).filter((step) => /cache@/.test(step));
  assert.equal(caches.length, 1);
  assert.match(caches[0], /^      if: inputs\.cache == 'true'$/m);
  assert.equal(release.match(/uses: \.\/\.github\/actions\/backend-web\n        with:\n          cache: 'false'\n/g).length, 1);
});

test('both Android builds check the Gradle wrapper and retry only a repository or network failure', () => {
  for (const name of ['release', 'test-builds']) {
    const android = jobs(workflow(name)).get('android');
    const cache = android.indexOf(`      - ${use('gradle/actions/setup-gradle')}\n        with:\n          cache-provider: basic\n`);
    assert.doesNotMatch(android, /validate-wrappers: false/, name);
    assert.ok(cache > android.indexOf('bash scripts/prepare-android-icons.sh'), name);
    assert.ok(cache < android.indexOf('name: Build the APK'), name);
    assert.doesNotMatch(android, /cache-read-only: false|cache-write-only|cache-provider: enhanced/, name);
    const build = android.split('\n').filter((line) => line.includes('tauri android build'))
      .map((line) => line.trim().replace(/^run: /, ''));
    assert.deepEqual(build.map((line) => line.startsWith('node scripts/retry-on-network.mjs -- npx tauri android build ')), [true], name);
  }
});

test('Linux release bundles use Debian ordering', () => {
  const build = shellStep(jobs(workflow('release')).get('desktop'), 'Build and sign');
  const packageVersion = build.indexOf('bash scripts/set-deb-version.sh "${debs[0]}" "${RELEASE_TAG#v}"');
  assert.ok(packageVersion > build.indexOf('npm run tauri build') && build.includes('npm run tauri build'));
  const testBuild = shellStep(jobs(workflow('test-builds')).get('desktop'), 'Check and collect the test app');
  assert.ok(testBuild.includes('bash scripts/set-deb-version.sh "$deb" "$TEST_VERSION"'));
});

test('desktop test builds are the test app with its updater off, on the release runners', async () => {
  const { desktopPlatforms } = await import('./test-build.mjs');
  const release = jobs(workflow('release')).get('desktop');
  for (const { name, os, args } of Object.values(desktopPlatforms)) {
    assert.ok(release.includes(`          - name: ${name}\n            os: ${os}\n            args: ${args || "''"}\n`), name);
  }
  const desktop = jobs(workflow('test-builds')).get('desktop');
  assert.match(desktop, /^    needs: \[check, backend\]\n    if: needs\.check\.outputs\.desktop-count != '0'$/m);
  assert.match(desktop, /^        include: \$\{\{ fromJSON\(needs\.check\.outputs\.desktop\) \}\}$/m);
  assert.match(desktop, /tauri\.js build \$BUNDLE_ARGS \\\n +--config src-tauri\/tauri\.dev\.conf\.json --config src-tauri\/tauri\.desktop-test\.conf\.json \\\n +--config "\$RUNNER_TEMP\/test-build\.conf\.json"\n/);
  assert.match(desktop, /fail "The build made updater payloads"/);
  assert.match(desktop, /Not signed by the operating system:/);
  assert.match(desktop, /^          name: dirac-test-\$\{\{ matrix\.name \}\}\n          path: out\/\n          if-no-files-found: error\n          retention-days: 7$/m);

  const config = (name) => JSON.parse(readFileSync(new URL(`../src-tauri/${name}`, import.meta.url), 'utf8'));
  const test = config('tauri.desktop-test.conf.json');
  assert.deepEqual(test.plugins, { updater: { endpoints: [] } });
  assert.equal(test.bundle.createUpdaterArtifacts, false);
  assert.notEqual(test.mainBinaryName, config('tauri.conf.json').mainBinaryName);
  // An update installs on Windows without the setup wizard: a progress
  // window with nothing to answer (basicUi walks through every page).
  assert.equal(config('tauri.conf.json').plugins.updater.windows.installMode, 'passive');
  assert.equal(config('tauri.dev.conf.json').identifier, 'chat.dirac.dev');
  assert.equal(test.identifier, undefined);

  const check = jobs(workflow('test-builds')).get('check');
  assert.match(check, /node scripts\/test-build\.mjs desktop "\$LINUX" "\$WINDOWS" "\$MACOS"/);
  assert.match(jobs(workflow('test-builds')).get('backend'), /^    if: inputs\.android \|\| needs\.check\.outputs\.desktop-count != '0'$/m);
});

test('a test build run must choose a platform', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const step = shellStep(jobs(workflow('test-builds')).get('check'), 'Desktop platforms');
  const script = fileURLToPath(new URL('./test-build.mjs', import.meta.url));
  for (const [inputs, accepted, count] of [
    [{ ANDROID: 'true', LINUX: 'false', WINDOWS: 'false', MACOS: 'false' }, true, 0],
    [{ ANDROID: 'false', LINUX: 'true', WINDOWS: 'false', MACOS: 'true' }, true, 2],
    [{ ANDROID: 'false', LINUX: 'false', WINDOWS: 'false', MACOS: 'false' }, false, 0],
  ]) {
    const output = join(cwd, 'output');
    rmSync(output, { force: true });
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.replace('scripts/test-build.mjs', script)], {
      cwd, env: { ...process.env, ...inputs, GITHUB_OUTPUT: output },
    });
    assert.equal(result.status === 0, accepted, JSON.stringify(inputs));
    assert.match(readFileSync(output, 'utf8'), new RegExp(`^desktop=.*\ndesktop-count=${count}\n$`));
  }
});

test('the push gateway deploys only from master and keeps its secrets out of pull requests', () => {
  const text = workflow('gateway');
  assert.match(text, /^permissions:\n  contents: read\n/m);
  assert.match(text, /^  pull_request:\n    paths: \[gateway\/\*\*, scripts\/wrangler\/\*\*, \.github\/workflows\/gateway\.yml\]$/m);
  assert.doesNotMatch(text, /pull_request_target|secrets: inherit|contents: write/);
  const gatewayJobs = jobs(text);
  assert.deepEqual([...gatewayJobs.keys()], ['test', 'deploy']);
  const testJob = gatewayJobs.get('test');
  assert.doesNotMatch(testJob, /secrets\./);
  const dryRun = shellStep(testJob, 'Dry-run the Worker with a fixture secret');
  assert.ok(dryRun.includes('node ../../scripts/wrangler/node_modules/wrangler/bin/wrangler.js deploy --dry-run --secrets-file'));
  for (const binding of ['FCM_SERVICE_ACCOUNT_JSON', 'ADDRESS_LIMITER', 'PUSHKEY_LIMITER']) {
    assert.ok(dryRun.includes(`grep -F 'env.${binding}' "$RUNNER_TEMP/dirac-push-dry-run.log"`), binding);
  }
  const deploy = gatewayJobs.get('deploy');
  assert.ok(deploy.includes("    needs: test\n    if: github.ref == 'refs/heads/master' && github.event_name != 'pull_request'\n"));
  for (const [name, job] of gatewayJobs) {
    assert.equal(job.match(/uses: actions\/checkout@/g).length, 1, name);
    assert.match(job, /uses: actions\/checkout@\S+(?: # v[\d.]+)?\n        with:\n          persist-credentials: false\n/, name);
  }
  const uses = [...deploy.matchAll(/uses: [^@\s]+@(\S+)/g)].map(([, ref]) => ref);
  assert.equal(uses.length, 2);
  for (const ref of uses) assert.match(ref, /^[a-f0-9]{40}$/);
  assert.ok(shellStep(deploy, 'Prepare Worker secret')
    .startsWith('test -n "$FCM_SERVICE_ACCOUNT_JSON" || { echo "::error::The repository secret FCM_SERVICE_ACCOUNT_JSON is missing or empty'));
  // The edge rules need a token permission the deployment does not: without it the
  // Worker still deploys, with a warning, and its own rate limits stay in force.
  const edge = deploy.indexOf('      - name: Apply the push gateway edge rules\n        id: edge\n        continue-on-error: true\n');
  assert.ok(edge > deploy.indexOf('name: Prepare Worker secret'));
  assert.ok(deploy.includes('        run: node gateway/push.dirac.chat/edge-rules.mjs\n'));
  const note = deploy.indexOf("      - name: Note missing edge rules\n        if: steps.edge.outcome == 'failure'\n        run: echo \"::warning::");
  assert.ok(note > edge && note < deploy.indexOf('name: Deploy to Cloudflare\n'));
  assert.equal(deploy.match(/continue-on-error/g).length, 1);
  assert.match(deploy, /name: Remove temporary Worker secret\n        if: always\(\)\n        run: rm -f "\$RUNNER_TEMP\/dirac-push-secrets\.json"\n/);
});

// A step of the desktop job with its name or its action.
const desktopSteps = () => jobs(workflow('release')).get('desktop').split(/^      - /m).slice(1);

// Runs the desktop build step with stand-ins for npm and Tauri, and returns what they got.
function desktopBuild(t, env) {
  const cwd = scratch(t);
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  cpSync(new URL('./os-signing.mjs', import.meta.url), join(cwd, 'scripts/os-signing.mjs'));
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('APPLE_')));
if (env.APPLE_API_KEY_PATH) env.key = readFileSync(env.APPLE_API_KEY_PATH, 'utf8');
const config = args.includes('--config') && JSON.parse(readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
writeFileSync('called.json', JSON.stringify({ args, env, config }));
`, { mode: 0o755 });
  writeFileSync(join(bin, 'cygpath'), '#!/bin/sh\necho "$2"\n', { mode: 0o755 });
  const step = shellStep(jobs(workflow('release')).get('desktop'), 'Build and sign');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step], {
    cwd, encoding: 'utf8', env: {
      PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
      RUNNER_TEMP: cwd, RELEASE_TAG: 'v2.0.0', SIGN_WINDOWS: 'false', SIGN_MACOS: 'false',
      // Unset secrets, as the workflow passes them.
      DEVELOPER_ID: '', DEVELOPER_ID_PASSWORD: '', NOTARY_KEY: '', NOTARY_KEY_ID: '', NOTARY_ISSUER: '', ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const called = JSON.parse(readFileSync(join(cwd, 'called.json'), 'utf8'));
  if (called.env.APPLE_API_KEY_PATH) assert.ok(!existsSync(called.env.APPLE_API_KEY_PATH));
  return called;
}

test('without signing credentials the desktop builds are exactly the unsigned ones', { skip: process.platform === 'win32' }, (t) => {
  for (const [PLATFORM, BUNDLE_ARGS] of [['windows', '--bundles nsis'], ['macos', '--target universal-apple-darwin --bundles app,dmg']]) {
    assert.deepEqual(desktopBuild(t, { PLATFORM, BUNDLE_ARGS }), {
      args: ['run', 'tauri', 'build', '--', ...BUNDLE_ARGS.split(' ')], env: {}, config: false,
    });
  }
  // Everything signing adds to the job waits for the credentials.
  const steps = desktopSteps();
  const added = steps.filter((step) => /SignPath|signpath|unsigned-(?:app|setup)|os-signing|windows-signature|windows-install|notarize-macos/.test(step)
    && !step.startsWith('name: Build and sign\n') && !step.startsWith('uses: Swatinem/'));
  assert.equal(added.length, 10);
  for (const step of added) {
    assert.match(step, /^        if: env\.SIGN_(?:WINDOWS|MACOS) == 'true'$/m, step.split('\n')[0]);
  }
  const job = jobs(workflow('release')).get('desktop');
  assert.match(job, /^      SIGN_WINDOWS: \$\{\{ matrix\.name == 'windows' && needs\.check\.outputs\.windows-signing \|\| 'false' \}\}$/m);
  assert.match(job, /^      SIGN_MACOS: \$\{\{ matrix\.name == 'macos' && needs\.check\.outputs\.macos-signing \|\| 'false' \}\}$/m);
});

test('with its credentials each system signs, and only its own build sees them', { skip: process.platform === 'win32' }, (t) => {
  const mac = desktopBuild(t, {
    PLATFORM: 'macos', SIGN_MACOS: 'true', BUNDLE_ARGS: '--target universal-apple-darwin --bundles app,dmg',
    DEVELOPER_ID: 'certificate', DEVELOPER_ID_PASSWORD: 'password', NOTARY_KEY: 'key', NOTARY_KEY_ID: 'id', NOTARY_ISSUER: 'issuer',
  });
  // Tauri refuses a certificate that does not match the configured identity, here "-".
  assert.deepEqual(mac.config, { bundle: { macOS: { signingIdentity: 'Developer ID Application' } } });
  const { APPLE_API_KEY_PATH: path, ...names } = mac.env;
  assert.ok(path);
  assert.deepEqual(names, {
    APPLE_CERTIFICATE: 'certificate', APPLE_CERTIFICATE_PASSWORD: 'password',
    APPLE_API_KEY: 'id', APPLE_API_ISSUER: 'issuer', key: 'key\n',
  });
  const windows = desktopBuild(t, { PLATFORM: 'windows', SIGN_WINDOWS: 'true', BUNDLE_ARGS: '--bundles nsis' });
  assert.deepEqual(windows.env, {});
  assert.deepEqual(windows.config.bundle.windows.signCommand.args.slice(1, 3), ['windows-hook', 'collect']);
  const build = desktopSteps().find((step) => step.startsWith('name: Build and sign\n'));
  for (const secret of CREDENTIALS.macos.filter((name) => name !== 'APPLE_TEAM_ID')) {
    assert.ok(build.includes(`{{ matrix.name == 'macos' && secrets.${secret} || '' }}`), secret);
  }
});

test('the Microsoft Store package cannot touch, stop or delay a release, and publishes nothing', () => {
  for (const name of ['release', 'web', 'test-builds']) assert.doesNotMatch(workflow(name), /vars\.STORE_|msix|microsoft-store/i, name);
  const text = workflow('microsoft-store');
  assert.match(text, /^on:\n  workflow_run:\n    workflows: \[Release\]\n    types: \[completed\]\n  workflow_dispatch:\n/m);
  assert.match(workflow('release'), /^name: Release$/m);
  assert.match(text, /^permissions:\n  contents: read\n\n/m);
  assert.doesNotMatch(text, /: write\b|write-all|^    permissions:|environment:|secrets[.:]|wrangler|git push|git tag/m);
  assert.deepEqual([...text.matchAll(/\bgh [\w-]+ [\w-]+/g)].map(([command]) => command), ['gh release download']);
  assert.deepEqual([...jobs(text).keys()], ['pack']);
  // By itself only after a release was published, and with the whole identity set.
  const job = jobs(text).get('pack');
  const [, condition] = job.match(/^    if: >-\n((?: {6}.+\n)+)/m);
  const words = condition.trim().split(/\s+/).join(' ');
  const set = Object.values(IDENTITY).map((name) => `vars.${name} != ''`).join(' && ');
  assert.equal(words, "github.event_name == 'workflow_dispatch' || (github.event.workflow_run.event == 'push' && " +
    `github.event.workflow_run.conclusion == 'success' && ${set})`);
  assert.match(job, /^    timeout-minutes: \d+$/m);
  assert.ok(job.includes('--pattern Dirac_x64-setup.exe '));
  assert.ok(ASSETS.some(({ name }) => name === 'Dirac_x64-setup.exe'));
});

test('without a Store identity the package is a test one, and half an identity packs nothing', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const step = shellStep(jobs(workflow('microsoft-store')).get('pack'), 'The Store identity');
  const names = Object.values(IDENTITY);
  const run = (values) => {
    for (const file of ['env', 'output']) writeFileSync(join(cwd, file), '');
    const env = { PATH: process.env.PATH, GITHUB_ENV: join(cwd, 'env'), GITHUB_OUTPUT: join(cwd, 'output') };
    const { status } = spawnSync('bash', ['-eo', 'pipefail', '-c', step], { cwd, env: { ...env, ...values } });
    const kept = Object.fromEntries(readFileSync(env.GITHUB_ENV, 'utf8').split('\n').filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return { status, kept, output: readFileSync(env.GITHUB_OUTPUT, 'utf8') };
  };
  const none = Object.fromEntries(names.map((name) => [name, '']));
  const made = run(none);
  assert.equal(made.status, 0);
  assert.equal(made.output, 'artifact=microsoft-store-test\n');
  assert.equal(identity(made.kept).name, '00000Test.DiracTest');
  const all = { ...none, STORE_IDENTITY_NAME: '12345Example.App', STORE_PUBLISHER: 'CN=0=1', STORE_PUBLISHER_DISPLAY_NAME: 'Example & Sons', STORE_APP_NAME: 'Example' };
  assert.deepEqual(run(all), { status: 0, kept: all, output: 'artifact=microsoft-store\n' });
  for (const name of names) {
    const { status, output } = run({ ...all, [name]: '' });
    assert.deepEqual([status, output], [1, ''], name);
  }
});

test('a release from before the Store package is packed for a test only', { skip: process.platform === 'win32' }, (t) => {
  const cwd = scratch(t);
  const step = shellStep(jobs(workflow('microsoft-store')).get('pack'), 'The app knows that the Store updates it');
  const address = readFileSync(new URL('../src-tauri/src/store.rs', import.meta.url), 'utf8').match(/"(ms-windows-store:[^"]+)"/)[1];
  mkdirSync(join(cwd, 'programs'));
  const run = (program, ARTIFACT) => {
    writeFileSync(join(cwd, 'programs/Dirac.exe'), program);
    return spawnSync('bash', ['-eo', 'pipefail', '-c', step],
      { env: { PATH: process.env.PATH, RUNNER_TEMP: cwd, VERSION: 'v2.0.0', ARTIFACT } }).status;
  };
  const knows = Buffer.concat([Buffer.from([0, 255, 10]), Buffer.from(address), Buffer.from([0])]);
  assert.equal(run(knows, 'microsoft-store'), 0);
  assert.equal(run('\0older\0', 'microsoft-store'), 1);
  assert.equal(run('\0older\0', 'microsoft-store-test'), 0);
});

test("the updater's key is in one job, which builds nothing and signs the finished files", { skip: process.platform === 'win32' }, (t) => {
  const release = jobs(workflow('release'));
  const holders = [...release].filter(([, job]) => job.includes('secrets.TAURI_SIGNING_PRIVATE_KEY')).map(([name]) => name);
  // "check" only looks whether it is set, before anything is installed.
  assert.deepEqual(holders, ['check', 'sign']);
  const check = release.get('check');
  assert.doesNotMatch(check, /npm |npx |cargo /);
  const sign = release.get('sign');
  assert.deepEqual([...sign.matchAll(/npm .*|npx .*|tauri\.js .*/g)].map(([command]) => command), [
    'npm ci --ignore-scripts', 'tauri.js signer sign --app-version "$RELEASE_VERSION" "$file"',
  ]);
  const withKey = sign.split(/^      - /m).filter((step) => step.includes('secrets.TAURI_SIGNING'));
  assert.equal(withKey.length, 1);
  assert.doesNotMatch(withKey[0], /npm ci/);
  // No signature the bundler made with its own key reaches the release.
  const collect = shellStep(release.get('desktop'), 'Collect installers and updater payloads');
  assert.doesNotMatch(collect, /\.sig/);

  const cwd = scratch(t);
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(cwd, 'node_modules'));
  const env = { PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, HOME: cwd, RUNNER_TEMP: cwd };
  const run = (job, name, extra) => {
    const { status, stdout, stderr } = spawnSync('bash', ['-eo', 'pipefail', '-c', shellStep(release.get(job), name)],
      { cwd, encoding: 'utf8', env: { ...env, ...extra } });
    return { status, output: stdout + stderr };
  };

  const githubEnv = join(cwd, 'env');
  assert.equal(run('desktop', 'Make a key for this build alone', { GITHUB_ENV: githubEnv }).status, 0);
  const path = join(cwd, 'this-build.key');
  assert.equal(readFileSync(githubEnv, 'utf8'), `TAURI_SIGNING_PRIVATE_KEY=${path}\nTAURI_SIGNING_PRIVATE_KEY_PASSWORD=\n`);

  // That key stands in for the release's here.
  const bundles = ['desktop-linux/a.AppImage', 'desktop-linux/a.deb', 'desktop-linux/a.rpm', 'desktop-windows/a-setup.exe', 'desktop-macos/a.app.tar.gz'];
  for (const file of [...bundles, 'desktop-macos/a.dmg']) {
    mkdirSync(dirname(join(cwd, 'built', file)), { recursive: true });
    writeFileSync(join(cwd, 'built', file), `content of ${file}`);
  }
  const key = { TAURI_SIGNING_PRIVATE_KEY: readFileSync(path, 'utf8'), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '', RELEASE_VERSION: '2.0.0-alpha.1' };
  const signed = run('sign', 'Sign what the updater installs', key);
  assert.equal(signed.status, 0, signed.output);
  assert.ok(!signed.output.includes(key.TAURI_SIGNING_PRIVATE_KEY));
  assert.ok(!existsSync(join(cwd, 'built/desktop-macos/a.dmg.sig')));
  const unpack = (text) => Buffer.from(text, 'base64').toString('utf8').split('\n');
  const packed = Buffer.from(unpack(readFileSync(`${path}.pub`, 'utf8'))[1], 'base64');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: packed.subarray(10).toString('base64url') } });
  for (const file of bundles) {
    const [, line, comment] = unpack(readFileSync(join(cwd, 'built', `${file}.sig`), 'utf8'));
    const digest = createHash('blake2b512').update(`content of ${file}`).digest();
    assert.ok(verify(null, digest, publicKey, Buffer.from(line, 'base64').subarray(10)), file);
    assert.ok(comment.startsWith('trusted comment: ') && comment.split('\t').includes('version:2.0.0-alpha.1'), comment);
  }

  rmSync(join(cwd, 'built/desktop-linux/a.rpm'));
  const missing = run('sign', 'Sign what the updater installs', key);
  assert.equal(missing.status, 1);
  assert.match(missing.output, /Expected 5 files to sign, found 4/);
});

test('Windows is signed inside out', () => {
  const steps = desktopSteps();
  const at = (start) => {
    const index = steps.findIndex((step) => step.startsWith(start));
    assert.ok(index >= 0, start);
    return index;
  };
  const order = [
    'name: Build and sign\n', 'name: The installer\'s programs are there to be signed\n',
    `${use('actions/upload-artifact')}\n        id: unsigned-app\n`, 'name: Have SignPath sign the installer\'s programs\n',
    'name: Make the installer again, with the signed files\n', `${use('actions/upload-artifact')}\n        id: unsigned-setup\n`,
    'name: Have SignPath sign the installer\n', 'name: Windows accepts the signatures\n',
    'name: Everything the installer installs is signed\n',
    'name: Take the signed installer for the release\n', 'name: Collect installers and updater payloads\n',
  ].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const requests = steps.filter((step) => step.includes('uses: SignPath/'));
  assert.equal(requests.length, 2);
  for (const [request, name] of [[requests[0], 'app'], [requests[1], 'setup']]) {
    // The action gets SignPath's token, so it is pinned to one commit.
    assert.match(request, /uses: SignPath\/github-action-submit-signing-request@[a-f0-9]{40} # v/);
    assert.ok(request.includes(`          artifact-configuration-slug: ${name}\n`));
    assert.ok(request.includes(`steps.unsigned-${name}.outputs.artifact-id }}`));
    assert.ok(request.includes('          signing-policy-slug: ${{ env.SIGNPATH_POLICY }}\n'));
  }
  // Only a tag's run signs with the release certificate.
  assert.ok(jobs(workflow('release')).get('desktop').includes("github.event_name == 'push' && (vars.SIGNPATH_RELEASE_POLICY || 'release-signing') || (vars.SIGNPATH_TEST_POLICY || 'test-signing')"));
  // Both passes hold the same programs: "tauri bundle" takes no features from the configuration.
  const { features } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.windows.conf.json', import.meta.url), 'utf8')).build;
  assert.ok(steps[at('name: Make the installer again')].includes(` bundle --bundles nsis --features ${features.join(',')} --config `));
  const last = steps[at('name: Take the signed installer for the release\n')];
  assert.ok(last.includes('os-signing.mjs windows-same') && last.indexOf('os-signing.mjs windows-same') < last.indexOf('cp '));
  // The unsigned files are not among what is assembled into the release.
  assert.ok(jobs(workflow('release')).get('assemble').includes("pattern: '{desktop-*,signatures,android,notes}'"));
});

test('Windows release checks installer contents even without signing credentials', { skip: process.platform === 'win32' }, (t) => {
  const step = desktopSteps().find((s) => s.startsWith('name: Check Windows installer contents\n'));
  assert.ok(step, 'missing Check Windows installer contents step');
  assert.match(step, /^        if: matrix\.name == 'windows'$/m);
  const script = shellStep(jobs(workflow('release')).get('desktop'), 'Check Windows installer contents');
  const runWith = (entries) => {
    const cwd = scratch(t);
    const bin = join(cwd, 'bin');
    mkdirSync(bin);
    mkdirSync(join(cwd, 'src-tauri/target/release/bundle/nsis'), { recursive: true });
    writeFileSync(join(cwd, 'src-tauri/target/release/bundle/nsis/Dirac_x64-setup.exe'), '');
    writeFileSync(
      join(bin, '7z'),
      `#!/bin/sh\nprintf '%s\\n' ${entries.map((e) => `'Path = ${e}'`).join(' ')}\n`,
      { mode: 0o755 }
    );
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) },
    });
  };
  assert.equal(runWith(['Dirac.exe', 'dirac-thumbnails.exe', 'dirac-update.exe']).status, 0);
  const missing = runWith(['Dirac.exe', 'dirac-thumbnails.exe']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /does not contain dirac-update\.exe/);
});
