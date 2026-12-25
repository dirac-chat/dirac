import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import { BackendProvider } from '../../backend/hooks';
import type { Capability } from '../../backend/protocol.gen';
import {
  AppBackend,
  BackendStartError,
  StartWait,
  onStartWait,
  startBackend,
} from '../state/backend';
import { SessionLeftNotice } from './SessionLeftNotice';
import { AlreadySignedInNotice } from './AlreadySignedInNotice';
import { BackendFrozenNotice } from './BackendFrozenNotice';

const AppBackendContext = createContext<AppBackend | null>(null);

/** Hands a backend to what renders inside; the app's comes from `BackendLoader`. */
export const AppBackendProvider = AppBackendContext.Provider;

/** The backend, with the handles the app keeps on it. */
export const useAppBackend = (): AppBackend => {
  const backend = useContext(AppBackendContext);
  if (!backend) throw new Error('The backend is not loaded');
  return backend;
};

/** The app's backend, or null where none is loaded (the harness pages). */
export const useOptionalAppBackend = (): AppBackend | null => useContext(AppBackendContext);

/**
 * Whether the host offers `capability`; false where no backend is loaded
 * (the harness pages that render parts of the app alone).
 */
export const useHostCapability = (capability: Capability): boolean =>
  useContext(AppBackendContext)?.capabilities.includes(capability) ?? false;

type BackendLoaderProps = {
  /** Shown while the backend starts, with why it waits if it does. */
  fallback: (wait: StartWait | undefined) => ReactNode;
  /** Shown beside the app when that wait comes while a kept start is on the screen. */
  waiting: (wait: StartWait) => ReactNode;
  error: (error: BackendStartError | Error, retry: () => void) => ReactNode;
  children: (backend: AppBackend) => ReactNode;
};

/** Starts the backend and renders the app once it answers. */
export function BackendLoader({ fallback, waiting, error, children }: BackendLoaderProps) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; backend: AppBackend }
    | { status: 'error'; error: Error }
  >({ status: 'loading' });

  const load = useCallback(() => {
    setState({ status: 'loading' });
    startBackend().then(
      (backend) => setState({ status: 'ready', backend }),
      (err) =>
        setState({ status: 'error', error: err instanceof Error ? err : new Error(String(err)) })
    );
  }, []);

  useEffect(load, [load]);

  const [wait, setWait] = useState<StartWait | undefined>();
  useEffect(() => onStartWait(setWait), []);

  // A backend that stops after it started (it broke, or a newer version of
  // the app took over in another tab) takes the app down with it.
  const running = state.status === 'ready' ? state.backend : undefined;
  useEffect(
    () => running?.onLost((stopped) => setState({ status: 'error', error: stopped })),
    [running]
  );

  if (state.status === 'loading') return fallback(wait);
  if (state.status === 'error') return error(state.error, load);
  return (
    <AppBackendContext.Provider value={state.backend}>
      <BackendProvider replica={state.backend.replica}>
        {children(state.backend)}
        {wait && waiting(wait)}
        <SessionLeftNotice />
        <AlreadySignedInNotice />
        <BackendFrozenNotice client={state.backend.client} />
      </BackendProvider>
    </AppBackendContext.Provider>
  );
}
