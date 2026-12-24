import React, { FormEvent, MouseEvent, ReactNode, useCallback, useEffect, useState } from 'react';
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
import { EncryptionNotice } from './EncryptionNotice';
import { SignInUnderWayProvider } from './signInUnderWay';

/** Why the homeserver was not found, with a way to ask it again. */
function discoveryError(error: Error, discover: () => Promise<DiscoveredServer>) {
  const told = error instanceof BackendError ? error : undefined;
  // Asked again, it would still not be reached securely.
  if (told?.code === 'insecure') return <AuthLayoutError message={told.message || notSecure} />;
  let message =
    'Failed to connect. Either homeserver is unavailable at this moment or does not exist.';
  // A homeserver that limits how often it is asked (Continuwuity limits
  // asking how to log in).
  if (told?.matrix?.status === 429) {
    message = `The homeserver is limiting requests right now. ${tryAgainIn(
      told.matrix.retryAfterMs
    )}`;
  } else if (told?.code === 'certificate') message = certificateRefused;
  else if (told?.code === 'not_found') message = 'Failed to find homeserver.';
  return (
    <AuthLayoutError
      message={message}
      onRetry={() => {
        discover().catch(() => undefined);
      }}
    />
  );
}

/** A field's own buttons (show the password, a hint) stay usable. */
const inField = (element: Element): boolean =>
  element.parentElement?.closest('div:has(> input)') !== null;

/** Holds a press of a button or link while the server shown is not found. */
const holdAction = (evt: MouseEvent<HTMLDivElement>) => {
  if (!(evt.target instanceof Element)) return;
  const action = evt.target.closest('a, button, [role="button"], input[type="checkbox"]');
  if (!action || inField(action)) return;
  evt.preventDefault();
  evt.stopPropagation();
};

/** Holds a form sent (Enter in a field) while the server shown is not found. */
const holdSubmit = (evt: FormEvent<HTMLDivElement>) => {
  evt.preventDefault();
  evt.stopPropagation();
};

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

  // The field above shows another address than the server here.
  const edited = useServerPending();
  const failed = state.status === AsyncStatus.Error;
  const busy = !failed && (state.status !== AsyncStatus.Success || answer?.server !== server);
  // Until the address shown is found, what is shown stays usable for typing,
  // but nothing in it may be sent: no form, no button, no link.
  const held = busy || failed || edited;
  return (
    <Box direction="Column" style={{ position: 'relative' }} gap="300">
      {answer && (
        <div
          aria-busy={busy}
          onClickCapture={held ? holdAction : undefined}
          onSubmitCapture={held ? holdSubmit : undefined}
        >
          <AuthServerProvider value={answer.server}>
            <ServerInfoProvider key={answer.server} value={answer}>
              <ServerPendingProvider value={held}>
                <EncryptionNotice server={answer.server} baseUrl={answer.info.baseUrl}>
                  <SignInUnderWayProvider>{children}</SignInUnderWayProvider>
                </EncryptionNotice>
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
