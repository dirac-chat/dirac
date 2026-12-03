import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { dropSearchCache, searchCountKey, searchKey } from './searchKeys';

test("one account's results never show in another's search", async () => {
  const client = new QueryClient();
  const params = ['messages', 'marker', 'newest'];
  await client.fetchQuery({
    queryKey: searchKey('@a:x', ...params),
    queryFn: async () => ['found by A'],
  });
  // B asks the same, and its answer is held.
  const observer = new QueryObserver<string[]>(client, {
    queryKey: searchKey('@b:x', ...params),
    queryFn: () =>
      new Promise<string[]>(() => {
        // Held.
      }),
  });
  const seen: Array<string[] | undefined> = [];
  const stop = observer.subscribe((result) => seen.push(result.data));
  seen.push(observer.getCurrentResult().data);
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  stop();
  assert.ok(seen.length > 0);
  assert.ok(
    seen.every((data) => data === undefined),
    `B saw ${JSON.stringify(seen)}`
  );
  client.clear();
});

test("a removed account's search cache goes, and only its", async () => {
  const client = new QueryClient();
  const keys = [
    searchKey('@a:x', 'marker'),
    searchCountKey('@a:x', 'marker'),
    searchKey('@b:x', 'marker'),
  ];
  await Promise.all(
    keys.map((queryKey) => client.fetchQuery({ queryKey, queryFn: async () => 1 }))
  );
  dropSearchCache(client, '@a:x');
  assert.deepEqual(
    keys.map((queryKey) => client.getQueryData(queryKey)),
    [undefined, undefined, 1]
  );
  client.clear();
});
