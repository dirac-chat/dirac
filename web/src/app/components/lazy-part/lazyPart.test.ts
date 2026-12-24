import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, ErrorInfo, isValidElement } from 'react';
import { prerender } from 'react-dom/static';
import { LazyPartLoadError, isLazyPartLoadError, lazyPart, lazyPlace } from './lazyPart';
import { LazyPartCatcher } from './LazyPartBoundary';

function Loaded({ text }: { text: string }) {
  return createElement('p', null, text);
}

/** Renders to HTML, waiting for every load; resolves to the error a render threw, if any. */
const render = async (
  element: ReturnType<typeof createElement>
): Promise<{ html?: string; error?: unknown }> => {
  try {
    const { prelude } = await prerender(element, { onError: () => undefined });
    return { html: await new Response(prelude).text() };
  } catch (error) {
    return { error };
  }
};

test('a part whose load failed loads again once the failure is forgotten', async () => {
  let calls = 0;
  const Part = lazyPart<{ text: string }>(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('network down')) : Promise.resolve(Loaded);
  });

  const failed = await render(createElement(Part, { text: 'hello' }));
  assert.ok(isLazyPartLoadError(failed.error));
  assert.equal((failed.error as LazyPartLoadError).message, 'network down');
  assert.equal(((failed.error as LazyPartLoadError).reason as Error).message, 'network down');
  assert.equal(calls, 1);

  // Until a boundary has caught it, the failure stands: one load, not one per render.
  const again = await render(createElement(Part, { text: 'hello' }));
  assert.ok(isLazyPartLoadError(again.error));
  assert.equal(calls, 1);

  (failed.error as LazyPartLoadError).part.forgetFailure();
  const loaded = await render(createElement(Part, { text: 'hello' }));
  assert.equal(loaded.error, undefined);
  assert.match(loaded.html ?? '', /<p>hello<\/p>/);
  assert.equal(calls, 2);

  // Loaded, it stays loaded: forgetting does nothing and nothing loads again.
  Part.forgetFailure();
  await render(createElement(Part, { text: 'again' }));
  assert.equal(calls, 2);
});

test('a place stays empty while it loads, and loads again after a forgotten failure', async () => {
  let calls = 0;
  const Place = lazyPlace<{ text: string }>(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('network down')) : Promise.resolve(Loaded);
  });
  const shown = () => render(createElement(Place, { text: 'hello' }));

  // Nothing waits for the load, so nothing can be held back for it.
  assert.deepEqual(await shown(), { html: '' });
  const failed = await shown();
  assert.ok(isLazyPartLoadError(failed.error));
  assert.equal(((failed.error as LazyPartLoadError).reason as Error).message, 'network down');
  assert.ok(isLazyPartLoadError((await shown()).error));
  assert.equal(calls, 1);

  (failed.error as LazyPartLoadError).part.forgetFailure();
  assert.deepEqual(await shown(), { html: '' });
  assert.deepEqual(await shown(), { html: '<p>hello</p>' });
  Place.forgetFailure();
  assert.deepEqual(await shown(), { html: '<p>hello</p>' });
  assert.equal(calls, 2);
});

test('a place shows what it is given to show while it loads', async () => {
  const Place = lazyPlace<{ text: string }>(
    () => Promise.resolve(Loaded),
    ({ text }) => createElement('i', null, `${text} soon`)
  );
  const shown = () => render(createElement(Place, { text: 'hello' }));
  assert.deepEqual(await shown(), { html: '<i>hello soon</i>' });
  assert.deepEqual(await shown(), { html: '<p>hello</p>' });
});

test('the catcher takes a failed load and leaves other errors to the boundary above', () => {
  const failures: unknown[] = [];
  let forgotten = 0;
  const part = {
    forgetFailure: () => {
      forgotten += 1;
    },
  };
  const loadError = new LazyPartLoadError(part, new Error('offline'));
  const catcher = new LazyPartCatcher({
    onFailed: (reason) => failures.push(reason),
    fallback: () => createElement('span', null, 'not loaded'),
    children: createElement('span', null, 'the part'),
  });
  // eslint-disable-next-line no-console
  const { warn } = console;
  // eslint-disable-next-line no-console
  console.warn = () => undefined;
  try {
    // Nothing caught: the part itself renders.
    assert.equal((catcher.render() as { props: { children: string } }).props.children, 'the part');

    catcher.state = LazyPartCatcher.getDerivedStateFromError(loadError);
    catcher.componentDidCatch(loadError, { componentStack: '' } as ErrorInfo);
    const shown = catcher.render();
    assert.ok(isValidElement(shown));
    assert.equal((shown as { props: { children: string } }).props.children, 'not loaded');
    assert.equal(forgotten, 1);
    assert.equal((failures[0] as Error).message, 'offline');

    // Any other error is not the catcher's: it goes on up, as before.
    const crash = new Error('render bug');
    catcher.state = LazyPartCatcher.getDerivedStateFromError(crash);
    catcher.componentDidCatch(crash, { componentStack: '' } as ErrorInfo);
    assert.throws(() => catcher.render(), crash);
    assert.equal(forgotten, 1);
    assert.equal(failures.length, 1);
  } finally {
    // eslint-disable-next-line no-console
    console.warn = warn;
  }
});
