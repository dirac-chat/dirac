import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { KeptRead, KeptReadOptions, keptAnswer, keptReadOptions } from './useKeptRead';

const tick = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 5);
  });

/** A read the test answers by hand. */
const held = <T>() => {
  const asked: Array<{ resolve: (value: T) => void; reject: (error: unknown) => void }> = [];
  const read = () =>
    new Promise<T>((resolve, reject) => {
      asked.push({ resolve, reject });
    });
  return { read, asked };
};

/** Watches a kept read as a view would, recording every answer shown. */
const watch = <T>(client: QueryClient, options: KeptReadOptions<T>) => {
  const shown: Array<KeptRead<T>> = [];
  let current = options;
  const observer = new QueryObserver<T, Error, T, T>(client, keptReadOptions(client, options));
  const look = () => shown.push(keptAnswer(client, current.view, observer.getCurrentResult()));
  const stop = observer.subscribe(look);
  look();
  return {
    shown,
    latest: () => keptAnswer(client, current.view, observer.getCurrentResult()),
    set: (next: KeptReadOptions<T>) => {
      current = next;
      observer.setOptions(keptReadOptions(client, next));
      look();
    },
    stop,
  };
};

test('a new revision keeps the last answer until the next one arrives', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'email'];
  const seen = watch(client, { view, revision: 1, read });
  assert.equal(seen.latest().loading, true, 'a new view has nothing yet');
  await tick();
  asked[0].resolve('first');
  await tick();
  assert.equal(seen.latest().data, 'first');
  assert.equal(seen.latest().current, true);

  seen.set({ view, revision: 2, read });
  await tick();
  assert.equal(seen.latest().data, 'first');
  assert.equal(seen.latest().current, false, 'the kept answer is not taken as current');
  asked[1].resolve('second');
  await tick();
  assert.equal(seen.latest().data, 'second');
  assert.equal(seen.latest().current, true);
  const firstShown = seen.shown.findIndex((answer) => answer.data === 'first');
  assert.ok(
    seen.shown.slice(firstShown).every((answer) => answer.data !== undefined),
    'never nothing once something was shown'
  );
  seen.stop();
  client.clear();
});

test('a failed read keeps the last answer, with the error beside it', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'devices'];
  const seen = watch(client, { view, revision: ['DEV1'], read });
  await tick();
  asked[0].resolve('dashboard');
  await tick();
  seen.set({ view, revision: ['DEV1', 'DEV2'], read });
  await tick();
  asked[1].reject(new Error('unreachable'));
  await tick();
  const answer = seen.latest();
  assert.equal(answer.data, 'dashboard');
  assert.equal(answer.current, false);
  assert.ok(answer.error instanceof Error);
  assert.equal(answer.loading, false);
  seen.stop();
  client.clear();
});

test('a view mounted again starts from its last answer, also for a new revision', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'aliases', '!r:example.org'];
  const first = watch(client, { view, revision: 1, read });
  await tick();
  asked[0].resolve('#old:example.org');
  await tick();
  first.stop();
  const again = watch(client, { view, revision: 2, read });
  assert.equal(again.latest().data, '#old:example.org');
  assert.equal(again.latest().current, false);
  again.stop();
  client.clear();
});

test("another view never shows this one's answer", async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const seen = watch(client, { view: ['@a:example.org'], revision: 1, read });
  await tick();
  asked[0].resolve('of a');
  await tick();
  // A view whose key starts the same is still another view.
  seen.set({ view: ['@a:example.org', 'more'], revision: 1, read });
  assert.equal(seen.latest().data, undefined);
  assert.equal(seen.latest().loading, true);
  seen.set({ view: ['@b:example.org'], revision: 1, read });
  assert.equal(seen.latest().data, undefined);
  seen.stop();
  client.clear();
});

test('a revision asked before shows the newest answer while it is read again', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'devices'];
  const seen = watch(client, { view, revision: ['A'], read });
  await tick();
  asked[0].resolve('old answer of A and B');
  await tick();
  seen.set({ view, revision: ['A', 'B'], read });
  await tick();
  asked[1].resolve('answer of A and B');
  await tick();
  seen.set({ view, revision: ['A'], read });
  await tick();
  // A's own answer is older: the newest stays until A answers again.
  assert.equal(seen.latest().data, 'answer of A and B');
  assert.equal(seen.latest().current, false);
  asked[2].resolve('new answer of A');
  await tick();
  assert.equal(seen.latest().data, 'new answer of A');
  assert.equal(seen.latest().current, true);
  seen.stop();
  client.clear();
});
