import { ComponentType, createElement, use, useSyncExternalStore } from 'react';

/**
 * A part of the app that loads on first use, as `React.lazy` does, but that
 * loads again after a failure. React keeps a `lazy()`'s rejection for the
 * life of the page, so a chunk request that failed once (a dropped
 * connection) would stay failed until a reload. Here the failure is kept
 * only until a `LazyPartBoundary` has caught it; the next render of the part
 * asks for the code again.
 */
export type LazyPart<P extends object> = ComponentType<P> & {
  /** Forgets a failed load, so the next render loads again. */
  forgetFailure: () => void;
};

/** A part's code could not be loaded. Only `LazyPartBoundary` handles it. */
export class LazyPartLoadError extends Error {
  readonly part: { forgetFailure: () => void };

  /** What the import failed with. */
  readonly reason: unknown;

  constructor(part: { forgetFailure: () => void }, reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = 'LazyPartLoadError';
    this.part = part;
    this.reason = reason;
  }
}

export const isLazyPartLoadError = (error: unknown): error is LazyPartLoadError =>
  error instanceof LazyPartLoadError;

/**
 * `load` gives the component, e.g.
 * `lazyPart(() => import('./Board').then((module) => module.Board))`.
 */
export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>): LazyPart<P> {
  let loading: Promise<ComponentType<P>> | undefined;
  let failed = false;

  const forgetFailure = () => {
    if (!failed) return;
    failed = false;
    loading = undefined;
  };

  const handle = { forgetFailure };

  const current = (): Promise<ComponentType<P>> => {
    if (!loading) {
      loading = load().catch((error: unknown) => {
        failed = true;
        throw new LazyPartLoadError(handle, error);
      });
    }
    return loading;
  };

  // The same promise is given to `use` on every render until it settles and,
  // after a failure, until the failure is forgotten: React sees one load.
  function Part(props: P) {
    return createElement(use(current()), props);
  }

  return Object.assign(Part, { forgetFailure });
}

type Loaded<P extends object> = { component?: ComponentType<P>; error?: LazyPartLoadError };

/**
 * A `lazyPart` that needs no `Suspense`: its place shows `Waiting`, given the
 * same props, while it loads, or stays empty. React holds back what a
 * `Suspense` waited for until its fallback has shown for 300 ms, however fast
 * the code came; this one draws the moment its code is there.
 */
export function lazyPlace<P extends object>(
  load: () => Promise<ComponentType<P>>,
  Waiting?: ComponentType<P>
): LazyPart<P> {
  const nothing: Loaded<P> = {};
  let loaded = nothing;
  let loading = false;
  const listeners = new Set<() => void>();

  const forgetFailure = () => {
    if (loaded.error) loaded = nothing;
  };

  const settle = (result: Loaded<P>) => {
    loaded = result;
    loading = false;
    listeners.forEach((listener) => listener());
  };

  const ask = () => {
    if (loading) return;
    loading = true;
    load().then(
      (component) => settle({ component }),
      (reason: unknown) => settle({ error: new LazyPartLoadError({ forgetFailure }, reason) })
    );
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const read = () => loaded;

  function Place(props: P) {
    const { component, error } = useSyncExternalStore(subscribe, read, read);
    if (error) throw error;
    if (component) return createElement(component, props);
    ask();
    return Waiting ? createElement(Waiting, props) : null;
  }

  return Object.assign(Place, { forgetFailure });
}
