import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configureCiFirebase } from './prepare-android-firebase-ci.mjs';

function run(t, inputs) {
  const root = mkdtempSync(join(tmpdir(), 'dirac-ci-firebase-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'google-services.json');
  const summary = join(root, 'summary.md');
  const logs = [];
  const status = configureCiFirebase({ ...inputs, GITHUB_STEP_SUMMARY: summary }, config,
    (message) => logs.push(message));
  return {
    status,
    logs,
    config: existsSync(config) ? readFileSync(config, 'utf8') : undefined,
    summary: readFileSync(summary, 'utf8'),
  };
}

test('an optional missing secret warns in the log and summary', (t) => {
  const result = run(t, {});
  assert.equal(result.status, 0);
  assert.match(result.logs.join(), /::warning::.*without push/);
  assert.match(result.summary, /without push/);
  assert.equal(result.config, undefined);
});

test('a required missing secret fails and explains why in the summary', (t) => {
  const result = run(t, { DIRAC_REQUIRE_FIREBASE: '1' });
  assert.equal(result.status, 1);
  assert.match(result.logs.join(), /::error::.*ANDROID_GOOGLE_SERVICES_JSON is missing/);
  assert.match(result.summary, /ANDROID_GOOGLE_SERVICES_JSON is missing/);
  assert.equal(result.config, undefined);
});

test('the secret must supply both apps and its contents stay out of annotations', (t) => {
  function json(...apps) {
    return JSON.stringify({ client: apps.map((package_name) => ({
      client_info: { android_client_info: { package_name } },
    })) });
  }
  const raw = json('chat.dirac', 'chat.dirac.dev');
  const enabled = run(t, { ANDROID_GOOGLE_SERVICES_JSON: raw, DIRAC_REQUIRE_FIREBASE: 'true' });
  assert.equal(enabled.status, 0);
  assert.equal(enabled.config, raw);
  assert.deepEqual(enabled.logs, []);
  assert.match(enabled.summary, /Firebase is configured/);

  const invalid = run(t, { ANDROID_GOOGLE_SERVICES_JSON: json('chat.dirac') });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.config, undefined);
  const marker = 'private-test-material';
  const corrupt = run(t, { ANDROID_GOOGLE_SERVICES_JSON: marker });
  assert.equal(corrupt.status, 1);
  assert.ok(!corrupt.logs.join().includes(marker));
  assert.ok(!corrupt.summary.includes(marker));
});

test('both Android workflows use the same secret and optional enforcement variable', () => {
  for (const name of ['release', 'test-builds']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.match(workflow, /DIRAC_REQUIRE_FIREBASE: \$\{\{ vars\.DIRAC_REQUIRE_FIREBASE \}\}/);
    assert.match(workflow, /ANDROID_GOOGLE_SERVICES_JSON: \$\{\{ secrets\.ANDROID_GOOGLE_SERVICES_JSON \}\}\s+run: node scripts\/prepare-android-firebase-ci\.mjs/);
  }
  const ignored = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(ignored, /^\/src-tauri\/google-services\.json$/m);
});
