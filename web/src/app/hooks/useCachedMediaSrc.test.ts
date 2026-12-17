import test from 'node:test';
import assert from 'node:assert/strict';
import { observeIntersection, selectCachedMediaSrc } from '../utils/media/packMediaVisibility';

test('no http URL yields no src, regardless of error/resolved state', () => {
  assert.equal(selectCachedMediaSrc({ httpUrl: undefined, error: false }), undefined);
  assert.equal(selectCachedMediaSrc({ httpUrl: undefined, error: true }), undefined);
});

test('a failed fetch never bypasses authentication or loading policy', () => {
  assert.equal(
    selectCachedMediaSrc({
      httpUrl: 'https://example.org/media/abc',
      error: true,
    }),
    undefined
  );
});

test('no resolved object URL yet returns nothing (still loading)', () => {
  assert.equal(
    selectCachedMediaSrc({
      httpUrl: 'https://example.org/media/abc',
      error: false,
    }),
    undefined
  );
});

test('returns the resolved object URL once it matches the current httpUrl', () => {
  assert.equal(
    selectCachedMediaSrc({
      httpUrl: 'https://example.org/media/abc',
      error: false,
      resolved: { key: 'https://example.org/media/abc', src: 'blob:abc' },
    }),
    'blob:abc'
  );
});

test('a resolved object URL for a stale (previous) httpUrl is not surfaced', () => {
  assert.equal(
    selectCachedMediaSrc({
      httpUrl: 'https://example.org/media/new',
      error: false,
      resolved: { key: 'https://example.org/media/old', src: 'blob:old' },
    }),
    undefined
  );
});

// --- observeIntersection: shared-observer-per-root bookkeeping ---
//
// observeIntersection() is the piece that keeps the emoji/sticker board from
// creating one IntersectionObserver per mounted item (hundreds, for a large
// pack) by sharing a single observer per root. These tests stand in a fake
// IntersectionObserver to exercise that bookkeeping without a real DOM.

type FakeIntersectionObserverEntry = { target: Element; isIntersecting: boolean };
type FakeIntersectionObserverCallback = (entries: FakeIntersectionObserverEntry[]) => void;

// Self-reference to the class in its own static field type below is fine:
// class declarations are hoisted, and the initializer only runs once the
// class body has fully evaluated.
class FakeIntersectionObserver {
  // eslint-disable-next-line no-use-before-define
  static instances: FakeIntersectionObserver[] = [];

  callback: FakeIntersectionObserverCallback;

  observed = new Set<Element>();

  disconnected = false;

  constructor(callback: FakeIntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(target: Element) {
    this.observed.add(target);
  }

  unobserve(target: Element) {
    this.observed.delete(target);
  }

  disconnect() {
    this.disconnected = true;
    this.observed.clear();
  }

  trigger(target: Element, isIntersecting: boolean) {
    this.callback([{ target, isIntersecting }]);
  }
}

// Installs the fake as `globalThis.IntersectionObserver` for the duration of
// `run`, then restores whatever was there before (observeIntersection only
// touches the global lazily, on first subscribe, so this is enough — no
// import-order dependency to work around).
const withFakeIntersectionObserver = (run: () => void): void => {
  const globalWithIO = globalThis as { IntersectionObserver?: unknown };
  const original = globalWithIO.IntersectionObserver;
  FakeIntersectionObserver.instances = [];
  globalWithIO.IntersectionObserver = FakeIntersectionObserver;
  try {
    run();
  } finally {
    globalWithIO.IntersectionObserver = original;
  }
};

const fakeElement = (): Element => ({} as unknown as Element);

test('two subscribers on the same root share one observer instance', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const a = fakeElement();
    const b = fakeElement();

    observeIntersection(root, a, () => undefined);
    observeIntersection(root, b, () => undefined);

    assert.equal(FakeIntersectionObserver.instances.length, 1);
    const [observer] = FakeIntersectionObserver.instances;
    assert.ok(observer.observed.has(a));
    assert.ok(observer.observed.has(b));
  });
});

test('subscribers on different roots get separate observer instances', () => {
  withFakeIntersectionObserver(() => {
    observeIntersection(fakeElement(), fakeElement(), () => undefined);
    observeIntersection(fakeElement(), fakeElement(), () => undefined);

    assert.equal(FakeIntersectionObserver.instances.length, 2);
  });
});

test('a trigger only calls back the subscriber for that target', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const a = fakeElement();
    const b = fakeElement();
    const aCalls: boolean[] = [];
    const bCalls: boolean[] = [];

    observeIntersection(root, a, (isIntersecting) => aCalls.push(isIntersecting));
    observeIntersection(root, b, (isIntersecting) => bCalls.push(isIntersecting));

    const [observer] = FakeIntersectionObserver.instances;
    observer.trigger(a, true);

    assert.deepEqual(aCalls, [true]);
    assert.deepEqual(bCalls, []);
  });
});

test('unsubscribing one of several subscribers stops observing it without disconnecting the shared observer', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const a = fakeElement();
    const b = fakeElement();

    const unsubscribeA = observeIntersection(root, a, () => undefined);
    observeIntersection(root, b, () => undefined);

    unsubscribeA();

    const [observer] = FakeIntersectionObserver.instances;
    assert.ok(!observer.observed.has(a));
    assert.ok(observer.observed.has(b));
    assert.equal(observer.disconnected, false);
  });
});

test('unsubscribing the last subscriber disconnects the observer and drops it from the registry', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const a = fakeElement();

    const unsubscribe = observeIntersection(root, a, () => undefined);
    unsubscribe();

    const [firstObserver] = FakeIntersectionObserver.instances;
    assert.equal(firstObserver.disconnected, true);

    // Subscribing again on the same root creates a brand new observer
    // rather than reusing the disconnected one, proving the registry entry
    // was actually dropped and not just left with an empty subscriber map.
    observeIntersection(root, fakeElement(), () => undefined);
    assert.equal(FakeIntersectionObserver.instances.length, 2);
  });
});

test('unsubscribe is idempotent: calling it twice does not double-disconnect or throw', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const a = fakeElement();

    const unsubscribe = observeIntersection(root, a, () => undefined);
    unsubscribe();
    assert.doesNotThrow(() => unsubscribe());

    assert.equal(FakeIntersectionObserver.instances.length, 1);
    assert.equal(FakeIntersectionObserver.instances[0].disconnected, true);
  });
});

test('prefetch and playback observers have independent callbacks on the same element', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const target = fakeElement();
    const calls: string[] = [];
    const stopVisible = observeIntersection(root, target, () => calls.push('visible'));
    const stopNear = observeIntersection(root, target, () => calls.push('near'), '600px 0px');
    assert.equal(FakeIntersectionObserver.instances.length, 2);
    FakeIntersectionObserver.instances[0].trigger(target, true);
    FakeIntersectionObserver.instances[1].trigger(target, true);
    assert.deepEqual(calls, ['visible', 'near']);
    stopVisible();
    assert.equal(FakeIntersectionObserver.instances[1].disconnected, false);
    stopNear();
  });
});

test('two subscribers on one element and margin both hear it, and one leaving keeps the other', () => {
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const target = fakeElement();
    const calls: string[] = [];
    const stopFirst = observeIntersection(root, target, (on) => calls.push(`first ${on}`));
    observeIntersection(root, target, (on) => calls.push(`second ${on}`));
    assert.equal(FakeIntersectionObserver.instances.length, 1);
    const [observer] = FakeIntersectionObserver.instances;
    observer.trigger(target, true);
    assert.deepEqual(calls, ['first true', 'second true']);
    stopFirst();
    assert.ok(observer.observed.has(target));
    assert.equal(observer.disconnected, false);
    observer.trigger(target, false);
    assert.deepEqual(calls, ['first true', 'second true', 'second false']);
  });
});

test('a subscriber joining a target observed already hears what the observer last said', async () => {
  const calls: boolean[] = [];
  withFakeIntersectionObserver(() => {
    const root = fakeElement();
    const target = fakeElement();
    observeIntersection(root, target, () => undefined);
    FakeIntersectionObserver.instances[0].trigger(target, true);
    observeIntersection(root, target, (on) => calls.push(on));
  });
  await Promise.resolve();
  assert.deepEqual(calls, [true]);
});
