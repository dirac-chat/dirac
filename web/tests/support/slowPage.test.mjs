import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slowPages } from './slowPage.mjs';

/** A context that writes down which pages are slowed, and when one is handed out. */
const fakeContext = (told) => {
  let opened;
  const context = {
    pages: () => [],
    on: (event, listener) => {
      opened = listener;
    },
    newCDPSession: async (page) => ({
      send: async (method, { rate }) => {
        await Promise.resolve();
        if (page.gone) throw new Error('Target closed');
        told.push(`${page.name} ${rate} times slower`);
      },
    }),
    newPage: async (name) => context.opens({ name, context: () => context }),
    opens: (page) => {
      opened?.(page);
      return page;
    },
  };
  return context;
};
const slowed = (told) => {
  const engine = {
    launch: async () => ({ newContext: async () => fakeContext(told) }),
    connect: async () => ({ newContext: async () => fakeContext(told) }),
    launchPersistentContext: async () => {
      const context = fakeContext(told);
      return { ...context, pages: () => [{ name: 'its first', context: () => context }] };
    },
  };
  slowPages(engine, 2);
  return engine;
};

test('a page is slowed once, before the suite has it', async () => {
  for (const open of ['launch', 'connect']) {
    const told = [];
    const context = await (await slowed(told)[open]()).newContext();
    const page = await context.newPage('first');
    assert.equal(page.name, 'first');
    assert.deepEqual(told, ['first 2 times slower']);
  }
});

test('one that the page opens is slowed too, and may be gone by then', async () => {
  const told = [];
  const context = await (await slowed(told).connect()).newContext();
  context.opens({ name: 'popup', context: () => context });
  context.opens({ name: 'closed', gone: true, context: () => context });
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  assert.deepEqual(told, ['popup 2 times slower']);
});

test('the page a browser starts with is slowed', async () => {
  const told = [];
  await slowed(told).launchPersistentContext();
  assert.deepEqual(told, ['its first 2 times slower']);
});
