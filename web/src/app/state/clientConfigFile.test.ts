import test from 'node:test';
import assert from 'node:assert/strict';
import { readClientConfig, readClientConfigAhead } from './clientConfigFile';

let asked = 0;
let answer: () => Promise<unknown>;
Object.assign(globalThis, {
  fetch: () => {
    asked += 1;
    return answer();
  },
});
const says = (config: object) => () => Promise.resolve({ json: () => Promise.resolve(config) });

test('the configuration asked for ahead is not asked for twice, and a retry reads it anew', async () => {
  asked = 0;
  answer = says({ defaultHomeserver: 1 });
  readClientConfigAhead();
  assert.deepEqual(await readClientConfig(), { defaultHomeserver: 1 });
  assert.equal(asked, 1);
  answer = says({ defaultHomeserver: 2 });
  assert.deepEqual(await readClientConfig(), { defaultHomeserver: 2 });
  assert.equal(asked, 2);
});

test('who waits for the configuration hears that it failed, and can try again', async () => {
  answer = () => Promise.reject(new Error('offline'));
  readClientConfigAhead();
  await assert.rejects(readClientConfig(), /offline/);
  answer = says({});
  assert.deepEqual(await readClientConfig(), {});
});
