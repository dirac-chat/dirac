import React, { ReactNode, useCallback, useEffect, useState } from 'react';
import { Box, Spinner } from 'folds';
import { BackendError } from '../../../backend/client';
import { useAppBackend } from '../../components/BackendLoader';
import { AsyncState, AsyncStatus, useAsync } from '../../hooks/useAsyncCallback';
import {
  AuthServerProvider,
  ServerPendingProvider,
  useAuthServer,
  useServerPending,
  useServerLookup,
} from '../../hooks/useAuthServer';
import { DiscoveredServer, ServerInfoProvider } from '../../hooks/useServerInfo';
import { AuthLayoutError, AuthLayoutLoading } from './AuthLayout';
import { certificateRefused, notSecure, pendingAccount } from './login/loginUtil';
import { knownQrLogin, rememberQrLogin } from './qrLoginKnown';
import { tryAgainIn } from './tryAgainIn';
import { useAuthFlow } from './authFlow';

function discoveryError(error: Error, discover: () => Promise<DiscoveredServer>) {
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

/**
 * Has the backend look up the picked homeserver, on the pending account the
 * login then runs on, and renders the page once it is known what the server
 * offers.
 */
export function ServerInfoLoader({ children, lookup }: { children: ReactNode; lookup?: number }) {
  const backend = useAppBackend();
  const server = useAuthServer();
  const { pendingSlot } = useAuthFlow();

  const pageLookup = useServerLookup();
  const attempt = lookup ?? pageLookup;
  // Discovery opens a pending sign-in slot. Keep it local to this attempt,
  // and let useAsync discard replies that arrive out of order.
  const [answer, setAnswer] = useState<DiscoveredServer>();
  const [state, setState] = useState<AsyncState<DiscoveredServer, Error>>({
    status: AsyncStatus.Idle,
  });
  const discover = useAsync<DiscoveredServer, Error, []>(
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
    }, [backend, server, pendingSlot]),
    useCallback((next: AsyncState<DiscoveredServer, Error>) => {
      if (next.status === AsyncStatus.Success) setAnswer(next.data);
      setState(next);
    }, [])
  );

  useEffect(() => {
    // The state carries the error; the rejection has no other consumer.
    discover().catch(() => undefined);
  }, [discover, attempt]);

  // The field above shows another address than the server here: what is
  // shown stays, but nothing in it may be used until that address is looked
  // up.
  const edited = useServerPending();
  const failed = state.status === AsyncStatus.Error;
  const busy = !failed && (state.status !== AsyncStatus.Success || answer?.server !== server);
  return (
    <Box direction="Column" style={{ position: 'relative' }} gap="300">
      {answer && (
        <div inert={busy || failed || edited} aria-busy={busy}>
          <AuthServerProvider value={answer.server}>
            <ServerInfoProvider key={answer.server} value={answer}>
              <ServerPendingProvider value={busy || failed || edited}>
                {children}
              </ServerPendingProvider>
            </ServerInfoProvider>
          </AuthServerProvider>
        </div>
      )}
      {busy &&
        (answer ? (
          <div
            role="status"
            aria-label="Looking for homeserver"
            style={{
              position: 'absolute',
              right: 0,
              bottom: 'calc(100% + 4.25rem)',
              display: 'flex',
            }}
          >
            <Spinner size="100" variant="Secondary" />
          </div>
        ) : (
          <AuthLayoutLoading message="Looking for homeserver..." />
        ))}
      {failed && discoveryError(state.error, discover)}
    </Box>
  );
}
