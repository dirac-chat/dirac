import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('a rehearsal reaches assembly, while publishing jobs require a pushed tag', () => {
  const release = workflow('release');
  assert.match(release, /^  workflow_dispatch:\n    inputs:\n      version:/m);

  const releaseJobs = jobs(release);
  for (const name of ['check', 'backend', 'desktop', 'android', 'assemble']) {
    assert.ok(releaseJobs.has(name), name);
    assert.doesNotMatch(releaseJobs.get(name), /^    if:/m, name);
  }
  const tagPush = "github.event_name == 'push' && github.ref_type == 'tag'";
  for (const [name, job] of releaseJobs) {
    if (['publish', 'web'].includes(name)) {
      assert.ok(job.split('\n').includes(`    if: ${tagPush}`), name);
    } else {
      assert.doesNotMatch(job, /contents: write|wrangler-action|gh release (create|upload|edit)|uses: .*workflows\/web\.yml/, name);
    }
  }
  assert.match(releaseJobs.get('publish'), /^    needs: assemble$/m);
  assert.match(releaseJobs.get('web'), /^    needs: publish$/m);

  const deploy = jobs(workflow('web')).get('deploy');
  assert.ok(deploy.split('\n').includes(`    if: inputs.target != 'production' || (${tagPush})`));
});
