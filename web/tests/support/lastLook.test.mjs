import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { lastLooks } from './lastLook.mjs';

/** A browser that writes down what is drawn and closed. */
const fakeBrowser = (told) => {
  const contexts = [];
  return {
    contexts: () => contexts,
    newContext: async () => {
      const pages = [];
      let opened;
      const context = {
        pages: () => pages,
        on: (event, listener) => {
          opened = listener;
        },
        newPage: async (name) => {
          const page = {
            isClosed: () => false,
            screenshot: async ({ path: file }) => {
              told.push(`${name} drawn as ${path.basename(file)}`);
              if (name === 'crashed') throw new Error('Target crashed');
            },
            close: async () => told.push(`${name} closed`),
          };
          pages.push(page);
          opened?.(page);
          return page;
        },
        close: async () => told.push('context closed'),
      };
      contexts.push(context);
      return context;
    },
    close: async () => told.push('browser closed'),
  };
};
/** An engine that opens such browsers, as `lastLooks` leaves it. */
const engineOf = (t, told, options) => {
  for (const name of ['uncaughtException', 'SIGTERM']) {
    const before = process.listeners(name);
    t.after(() =>
      process
        .listeners(name)
        .filter((listener) => !before.includes(listener))
        .forEach((listener) => process.off(name, listener))
    );
  }
  const engine = {
    launch: async () => fakeBrowser(told),
    connect: async () => fakeBrowser(told),
    launchPersistentContext: async () => fakeBrowser(told).newContext(),
  };
  lastLooks([engine], 'pictures', options);
  return engine;
};

test('every page is drawn once before it goes, and one that cannot be is let go', async (t) => {
  const told = [];
  const browser = await engineOf(t, told, { everyPage: true }).connect();
  const context = await browser.newContext();
  const page = await context.newPage('first');
  await context.newPage('crashed');
  await page.close();
  await context.close();
  await (await browser.newContext()).newPage('left');
  await browser.close();
  assert.deepEqual(told, [
    'first drawn as 001.jpg',
    'first closed',
    'crashed drawn as 002.jpg',
    'context closed',
    'left drawn as 003.jpg',
    'browser closed',
  ]);
});

test('a page of a live suite closes at once; only what is left at the end is drawn', async (t) => {
  const told = [];
  const browser = await engineOf(t, told).launch();
  const context = await browser.newContext();
  const page = await context.newPage('quick');
  await context.newPage('left');
  await page.close();
  page.isClosed = () => true;
  await browser.close();
  assert.deepEqual(told, ['quick closed', 'left drawn as 001.jpg', 'browser closed']);
});
