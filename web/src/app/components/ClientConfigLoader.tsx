import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { ClientConfig } from '../hooks/useClientConfig';
import {
  type ClientConfigState,
  configWithoutFile,
  followConfigFile,
} from '../utils/clientConfigFile';
import { trimTrailingSlash } from '../utils/common';

const BASE = import.meta.env.BASE_URL;

type ClientConfigLoaderProps = {
  /** Shown until the first answer, and while it is asked again at the user's word. */
  fallback?: () => ReactNode;
  /** Shown from a failure on until the configuration is there. */
  error?: (error: unknown, retry: () => void, ignore: () => void) => ReactNode;
  children: (config: ClientConfig) => ReactNode;
};

/** Reads `config.json` and renders the app with what it says. */
export function ClientConfigLoader({ fallback, error, children }: ClientConfigLoaderProps) {
  const [state, setState] = useState<ClientConfigState>({ status: 'loading' });
  const file = useRef<ReturnType<typeof followConfigFile>>(undefined);

  useEffect(() => {
    const following = followConfigFile(`${trimTrailingSlash(BASE)}/config.json`, setState);
    file.current = following;
    return following.stop;
  }, []);

  const retry = useCallback(() => file.current?.retry(), []);
  const ignore = useCallback(() => {
    file.current?.stop();
    setState({ status: 'ready', config: configWithoutFile(window.location, BASE) });
  }, []);

  if (state.status === 'ready') return children(state.config);
  if (state.status === 'failed') return error?.(state.error, retry, ignore);
  return fallback?.();
}
