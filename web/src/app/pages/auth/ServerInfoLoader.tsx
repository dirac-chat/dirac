import React, { ReactNode, useCallback, useEffect } from 'react';
import { BackendError } from '../../../backend/client';
import { useAppBackend } from '../../components/BackendLoader';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAuthServer } from '../../hooks/useAuthServer';
import { DiscoveredServer, ServerInfoProvider } from '../../hooks/useServerInfo';
import { AuthLayoutError, AuthLayoutLoading } from './AuthLayout';
import { certificateRefused, notSecure, pendingAccount } from './login/loginUtil';
import { knownQrLogin, rememberQrLogin } from './qrLoginKnown';
import { tryAgainIn } from './tryAgainIn';
import { useAuthFlow } from './authFlow';

/**
 * Has the backend look up the picked homeserver, on the pending account the
 * login then runs on, and renders the page once it is known what the server
 * offers.
 */
export function ServerInfoLoader({ children }: { children: ReactNode }) {
  const backend = useAppBackend();
  const server = useAuthServer();
  const { pendingSlot } = useAuthFlow();

  const [state, discover] = useAsyncCallback<DiscoveredServer, BackendError | Error, []>(
    useCallback(async () => {
      const account = await (pendingSlot ? pendingSlot() : pendingAccount(backend));
      const qrLogin = knownQrLogin(server, Date.now());
      const info = await backend.client.request(
        'auth.discover',
        { server, ...(qrLogin && { withoutQr: true }) },
        account
      );
      if (!qrLogin) {
        rememberQrLogin(server, info.qrLogin, Date.now());
        return { server, info, account };
      }
      // What it said before holds where QR codes can be used at all.
      const offered = info.oauth && info.slidingSync ? qrLogin : undefined;
      return { server, info: { ...info, qrLogin: offered }, account };
    }, [backend, server, pendingSlot])
  );

  useEffect(() => {
    // The state carries the error; the rejection has no other consumer.
    discover().catch(() => undefined);
  }, [discover]);

  if (state.status === AsyncStatus.Error) {
    const { error } = state;
    // A homeserver that limits how often it is asked (Continuwuity limits
    // asking how to log in): said at once, with a way to ask again.
    if (error instanceof BackendError && error.matrix?.status === 429) {
      return (
        <AuthLayoutError
          message={`The homeserver is limiting requests right now. ${tryAgainIn(
            error.matrix.retryAfterMs
          )}`}
          onRetry={() => {
            discover().catch(() => undefined);
          }}
        />
      );
    }
    if (error instanceof BackendError && error.code === 'certificate') {
      return (
        <AuthLayoutError
          message={certificateRefused}
          onRetry={() => {
            discover().catch(() => undefined);
          }}
        />
      );
    }
    if (error instanceof BackendError && error.code === 'insecure') {
      return <AuthLayoutError message={notSecure} />;
    }
    const notFound = error instanceof BackendError && error.code === 'not_found';
    return (
      <AuthLayoutError
        message={
          notFound
            ? 'Failed to find homeserver.'
            : 'Failed to connect. Either homeserver is unavailable at this moment or does not exist.'
        }
      />
    );
  }
  if (state.status !== AsyncStatus.Success) {
    return <AuthLayoutLoading message="Looking for homeserver..." />;
  }
  return <ServerInfoProvider value={state.data}>{children}</ServerInfoProvider>;
}
