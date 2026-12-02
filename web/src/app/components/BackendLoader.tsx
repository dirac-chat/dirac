import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import { BackendProvider } from '../../backend/hooks';
import { AppBackend, BackendStartError, startBackend } from '../state/backend';
import { SessionLeftNotice } from './SessionLeftNotice';
import { AlreadySignedInNotice } from './AlreadySignedInNotice';

const AppBackendContext = createContext<AppBackend | null>(null);

/** Hands a backend to what renders inside; the app's comes from `BackendLoader`. */
export const AppBackendProvider = AppBackendContext.Provider;

/** The backend, with the handles the app keeps on it. */
export const useAppBackend = (): AppBackend => {
  const backend = useContext(AppBackendContext);
  if (!backend) throw new Error('The backend is not loaded');
  return backend;
};

type BackendLoaderProps = {
  fallback: () => ReactNode;
  error: (error: BackendStartError | Error, retry: () => void) => ReactNode;
  children: (backend: AppBackend) => ReactNode;
};

/** Starts the backend and renders the app once it answers. */
export function BackendLoader({ fallback, error, children }: BackendLoaderProps) {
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

  // A backend that stops after it started (it broke, or a newer version of
  // the app took over in another tab) takes the app down with it.
  const running = state.status === 'ready' ? state.backend : undefined;
  useEffect(
    () => running?.onLost((stopped) => setState({ status: 'error', error: stopped })),
    [running]
  );

  if (state.status === 'loading') return fallback();
  if (state.status === 'error') return error(state.error, load);
  return (
    <AppBackendContext.Provider value={state.backend}>
      <BackendProvider replica={state.backend.replica}>
        {children(state.backend)}
        <SessionLeftNotice />
        <AlreadySignedInNotice />
      </BackendProvider>
    </AppBackendContext.Provider>
  );
}
