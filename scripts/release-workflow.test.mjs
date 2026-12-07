import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
  assert.deepEqual(references(releaseJobs.get('android')), ['ANDROID_GOOGLE_SERVICES_JSON', ...android]);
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
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-alpha.1' }, 'production'],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-beta.12' }, 'production'],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-rc.3' }, 'production'],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-alpha.01' }], [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-alpha' }],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-preview.1' }], [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0+1' }],
    [{ ...production, GITHUB_REF: 'refs/tags/v2.0.0-rc.1.1' }],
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
  for (const [inputs, accepted] of [
    [master, true],
    [{ ...master, GITHUB_REF: 'refs/heads/side' }, false],
    [{ ...master, GITHUB_REF: 'refs/tags/v2.0.0' }, false],
    [{ ...master, GITHUB_REF: 'refs/heads/master ' }, false],
    [{ ...master, GITHUB_REF: 'refs/pull/1/merge' }, false],
    [{ ...master, GITHUB_EVENT_NAME: 'push' }, false],
    [{ ...master, GITHUB_EVENT_NAME: 'pull_request' }, false],
    [{ ...master, GITHUB_SHA: 'master' }, false],
  ]) {
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step], { cwd, env: { ...process.env, ...inputs } });
    assert.equal(result.status === 0, accepted, JSON.stringify(inputs));
  }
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

test('both Android builds cache Gradle and retry only a repository or network failure', () => {
  for (const name of ['release', 'test-builds']) {
    const android = jobs(workflow(name)).get('android');
    const cache = android.indexOf('      - uses: gradle/actions/setup-gradle@v6\n        with:\n          cache-provider: basic\n');
    assert.ok(cache > android.indexOf('bash scripts/prepare-android-icons.sh'), name);
    assert.ok(cache < android.indexOf('name: Build the APK'), name);
    assert.doesNotMatch(android, /cache-read-only: false|cache-write-only|cache-provider: enhanced/, name);
    const build = android.split('\n').filter((line) => line.includes('tauri android build'))
      .map((line) => line.trim().replace(/^run: /, ''));
    assert.deepEqual(build.map((line) => line.startsWith('node scripts/retry-on-network.mjs -- npx tauri android build ')), [true], name);
  }
});

test('Linux release bundles use Debian ordering before signing with the updater version', () => {
  const build = shellStep(jobs(workflow('release')).get('desktop'), 'Build and sign');
  const packageVersion = build.indexOf('bash scripts/set-deb-version.sh "${debs[0]}" "$version"');
  const sign = build.indexOf('npm run tauri -- signer sign --app-version "$version" "${debs[0]}"');
  assert.ok(packageVersion > build.indexOf('npm run tauri build') && sign > packageVersion);
  assert.ok(build.includes('version="${RELEASE_TAG#v}"'));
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
  assert.match(text, /^  pull_request:\n    paths: \[gateway\/\*\*, \.github\/workflows\/gateway\.yml\]$/m);
  assert.doesNotMatch(text, /pull_request_target|secrets: inherit|contents: write/);
  const gatewayJobs = jobs(text);
  assert.deepEqual([...gatewayJobs.keys()], ['test', 'deploy']);
  const testJob = gatewayJobs.get('test');
  assert.doesNotMatch(testJob, /secrets\./);
  const dryRun = shellStep(testJob, 'Dry-run the Worker with a fixture secret');
  assert.ok(dryRun.includes('npx --yes wrangler@4.146.0 deploy --dry-run --secrets-file'));
  for (const binding of ['FCM_SERVICE_ACCOUNT_JSON', 'ADDRESS_LIMITER', 'PUSHKEY_LIMITER']) {
    assert.ok(dryRun.includes(`grep -F 'env.${binding}' "$RUNNER_TEMP/dirac-push-dry-run.log"`), binding);
  }
  const deploy = gatewayJobs.get('deploy');
  assert.ok(deploy.includes("    needs: test\n    if: github.ref == 'refs/heads/master' && github.event_name != 'pull_request'\n"));
  for (const [name, job] of gatewayJobs) {
    assert.equal(job.match(/uses: actions\/checkout@/g).length, 1, name);
    assert.match(job, /uses: actions\/checkout@\S+(?: # v\d+)?\n        with:\n          persist-credentials: false\n/, name);
  }
  const uses = [...deploy.matchAll(/uses: [^@\s]+@(\S+)/g)].map(([, ref]) => ref);
  assert.equal(uses.length, 3);
  for (const ref of uses) assert.match(ref, /^[a-f0-9]{40}$/);
  assert.ok(shellStep(deploy, 'Prepare Worker secret')
    .startsWith('test -n "$FCM_SERVICE_ACCOUNT_JSON" || { echo "::error::The repository secret FCM_SERVICE_ACCOUNT_JSON is missing or empty'));
  // The edge rules need a token permission the deployment does not: without it the
  // Worker still deploys, with a warning, and its own rate limits stay in force.
  const edge = deploy.indexOf('      - name: Apply the push gateway edge rules\n        id: edge\n        continue-on-error: true\n');
  assert.ok(edge > deploy.indexOf('name: Prepare Worker secret'));
  assert.ok(deploy.includes('        run: node gateway/push.dirac.chat/edge-rules.mjs\n'));
  const note = deploy.indexOf("      - name: Note missing edge rules\n        if: steps.edge.outcome == 'failure'\n        run: echo \"::warning::");
  assert.ok(note > edge && note < deploy.indexOf('uses: cloudflare/wrangler-action@'));
  assert.equal(deploy.match(/continue-on-error/g).length, 1);
  assert.match(deploy, /name: Remove temporary Worker secret\n        if: always\(\)\n        run: rm -f "\$RUNNER_TEMP\/dirac-push-secrets\.json"\n/);
});
