import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOSTS, check, coreFeatures } from './check-test-hooks.mjs';

// A shipped build with the backend's test feature would let a raw message
// send through. See check-test-hooks.mjs.
test('no shipped host builds dirac-core with test-hooks', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(await check(root), []);
});

test('reads the features dirac-core is built with', () => {
  const tree = [
    'dirac-host-web v0.0.0 (/w/backend/host-web) default',
    '├── dirac-core v0.0.0 (/w/backend/core) default',
    '│   └── serde v1.0.0 default,std',
  ].join('\n');
  assert.deepEqual(coreFeatures(tree), ['default']);
  assert.deepEqual(coreFeatures('└── dirac-core v0.0.0 (/w/backend/core) default,test-hooks'), [
    'default',
    'test-hooks',
  ]);
  assert.deepEqual(coreFeatures('└── dirac-core v0.0.0 (/w/backend/core)'), []);
  assert.equal(coreFeatures('dirac-host-web v0.0.0 (/w)'), null);
});

test('fails a host that builds dirac-core with test-hooks, or without dirac-core', async () => {
  const trees = {
    'dirac-host-web': '└── dirac-core v0.0.0 (/w/backend/core) test-hooks',
    'dirac-host-tauri': '└── dirac-core v0.0.0 (/w/backend/core)',
    'src-tauri/Cargo.toml': 'dirac v2.0.0 (/w/src-tauri)',
  };
  const problems = await check('/w', (_root, host) => trees[host.pkg ?? host.manifest]);
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.equal(HOSTS.length, 3);
});
