import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createWebUpdateMonitor,
  parseWebBuild,
  reloadIntoUpdate,
  setUpdateReload,
  takeUpdate,
} from './webUpdate';

const build = (builtAt: number, retained: number[] = []) => ({
  builtAt,
  commit: 'a'.repeat(40),
  version: `2.0.0-alpha.${builtAt}`,
  protocol: 45,
  retained,
});

test('an update asked for in another tab is followed, not taken at once', () => {
  const done: string[] = [];
  setUpdateReload(
    () => done.push('reload'),
    () => done.push('follow')
  );
  takeUpdate('2');
  takeUpdate(undefined);
  assert.deepEqual(done, []);
  takeUpdate(2);
  assert.deepEqual(done, ['follow']);
  reloadIntoUpdate();
  assert.deepEqual(done, ['follow', 'reload'], 'the user of this tab asked');
});

test('accepts build metadata and rejects partial or invalid data', () => {
  const valid = build(2, [1]);
  assert.deepEqual(parseWebBuild(valid), valid);
  for (const invalid of [null, [], {}, { ...valid, builtAt: 0 }, { ...valid, retained: ['1'] }]) {
    assert.equal(parseWebBuild(invalid), undefined);
  }
});

test('an older tab can tell whether its assets are still served, including after a rollback', async () => {
  let latest = build(1);
  const monitor = createWebUpdateMonitor(
    1,
    async () => latest,
    () => undefined
  );
  await monitor.check();
  assert.equal(monitor.getSnapshot(), null);
  latest = build(2, [1]);
  await monitor.check();
  const available = {
    version: latest.version,
    builtAt: 2,
    assetsAvailable: true,
    reloadRequired: false,
  };
  assert.deepEqual(monitor.getSnapshot(), available);
  const previous = monitor.getSnapshot();
  await monitor.check();
  assert.equal(monitor.getSnapshot(), previous);
  latest = build(3, [2]);
  await monitor.check();
  assert.deepEqual(monitor.getSnapshot(), {
    ...available,
    version: latest.version,
    builtAt: 3,
    assetsAvailable: false,
  });
  latest = build(1);
  await monitor.check();
  assert.equal(monitor.getSnapshot(), null);
});

test('tabs agree on a deployment and check retention for the build each has loaded', async () => {
  let latest = build(1);
  let another: ReturnType<typeof createWebUpdateMonitor>;
  let current: ReturnType<typeof createWebUpdateMonitor>;
  const first = createWebUpdateMonitor(
    1,
    async () => latest,
    (message) => {
      void another.receive(message);
      void current.receive(message);
    }
  );
  another = createWebUpdateMonitor(
    1,
    async () => latest,
    () => undefined
  );
  current = createWebUpdateMonitor(
    2,
    async () => latest,
    () => undefined
  );

  latest = build(2, [1]);
  await first.check();
  await another.check();
  assert.deepEqual(first.getSnapshot(), {
    version: latest.version,
    builtAt: 2,
    assetsAvailable: true,
    reloadRequired: false,
  });
  assert.deepEqual(another.getSnapshot(), first.getSnapshot());
  assert.equal(current.getSnapshot(), null);

  await first.requireReload();
  assert.equal(another.getSnapshot()?.reloadRequired, true);
  assert.equal(current.getSnapshot(), null);
});

test('a failed asset or backend handoff sets state immediately, including while offline', async () => {
  let offline = true;
  const monitor = createWebUpdateMonitor(
    1,
    async () => {
      if (offline) throw new Error('offline');
      return build(2);
    },
    () => undefined
  );
  const check = monitor.requireReload();
  assert.deepEqual(monitor.getSnapshot(), {
    version: null,
    builtAt: null,
    assetsAvailable: null,
    reloadRequired: true,
  });
  await check;
  assert.equal(monitor.getSnapshot()?.reloadRequired, true);
  offline = false;
  await monitor.check();
  assert.deepEqual(monitor.getSnapshot(), {
    version: build(2).version,
    builtAt: 2,
    assetsAvailable: false,
    reloadRequired: true,
  });
});

test('checks again when a peer sees a deployment before an older response arrives', async () => {
  let answer!: (result: ReturnType<typeof build>) => void;
  let requests = 0;
  const monitor = createWebUpdateMonitor(
    1,
    () => {
      requests += 1;
      return requests === 1
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(build(2, [1]));
    },
    () => undefined
  );
  const old = monitor.check();
  assert.equal(monitor.check(), old);
  await Promise.resolve();
  const fresh = monitor.receive({ type: 'deployed', build: 2 });
  answer(build(1));
  await fresh;
  assert.equal(requests, 2);
  assert.equal(monitor.getSnapshot()?.version, build(2).version);
});
