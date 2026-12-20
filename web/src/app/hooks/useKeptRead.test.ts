import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { KeptRead, KeptReadOptions, keptAnswer, keptReadOptions } from './useKeptRead';
import { dropAccountQueries } from '../state/accountQueries';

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

test('superseded revisions of a view are evicted once a newer revision succeeds', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'evict-test'];
  const seen = watch(client, { view, revision: 1, read });
  await tick();
  asked[0].resolve('rev-1');
  await tick();
  assert.equal(client.getQueryCache().findAll({ queryKey: ['kept-read'] }).length, 1);

  seen.set({ view, revision: 2, read });
  await tick();
  // While rev 2 is in flight, rev 1 remains in cache so the UI keeps showing it.
  assert.equal(seen.latest().data, 'rev-1');
  assert.equal(client.getQueryCache().findAll({ queryKey: ['kept-read'] }).length, 2);

  asked[1].resolve('rev-2');
  await tick();
  assert.equal(seen.latest().data, 'rev-2');
  assert.equal(seen.latest().current, true);
  // Once rev 2 succeeds, superseded rev 1 is evicted while rev 2 stays.
  const remaining = client.getQueryCache().findAll({ queryKey: ['kept-read'] });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].queryKey[2], 2);

  // A failed rev 3 does not evict rev 2.
  seen.set({ view, revision: 3, read });
  await tick();
  asked[2].reject(new Error('offline'));
  await tick();
  assert.equal(seen.latest().data, 'rev-2');
  assert.equal(
    client
      .getQueryCache()
      .findAll({ queryKey: ['kept-read'] })
      .some((q) => q.queryKey[2] === 2),
    true
  );

  seen.stop();
  client.clear();
});

test('dropAccountQueries removes kept-read queries with account nested in view', async () => {
  const client = new QueryClient();
  const aRead = held<string>();
  const bRead = held<string>();
  const seenA = watch(client, {
    view: ['@a:example.org', 'devices'],
    revision: 1,
    read: aRead.read,
  });
  const seenB = watch(client, {
    view: ['@b:example.org', 'devices'],
    revision: 1,
    read: bRead.read,
  });
  await tick();
  aRead.asked[0].resolve('a-data');
  bRead.asked[0].resolve('b-data');
  await tick();
  seenA.stop();
  seenB.stop();

  client.setQueryData(['@a:example.org', '!room', '$evt', 'event.raw'], { ok: true });
  dropAccountQueries(client, '@a:example.org');

  const remaining = client.getQueryCache().findAll();
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].queryKey, ['kept-read', ['@b:example.org', 'devices'], 1]);
  client.clear();
});

test('an answer to a superseded revision that comes late never replaces a newer one', async () => {
  const client = new QueryClient();
  const { read, asked } = held<string>();
  const view = ['@a:example.org', 'late-answer'];
  const seen = watch(client, { view, revision: ['A'], read });
  await tick();
  seen.set({ view, revision: ['A', 'B'], read });
  await tick();
  asked[1].resolve('answer of A and B');
  await tick();
  assert.equal(seen.latest().data, 'answer of A and B');
  // The read of the first revision was asked first and answers last.
  asked[0].resolve('answer of A');
  await tick();
  assert.equal(seen.latest().data, 'answer of A and B');
  assert.equal(seen.latest().current, true);
  assert.ok(
    seen.shown.every((answer) => answer.data !== 'answer of A'),
    'the late answer is never shown'
  );
  seen.stop();
  client.clear();
});
