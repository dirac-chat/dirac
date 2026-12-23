import React, { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { Box, Button, Scroll, Spinner, Text, color } from 'folds';
import {
  Outlet,
  generatePath,
  matchPath,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from 'react-router-dom';
import { useAuthKeyboard } from './useAuthKeyboard';

import { AuthFooter } from './AuthFooter';
import * as css from './styles.css';

import {
  clientAllowedServer,
  clientDisplayName,
  clientDefaultServer,
  useClientConfig,
} from '../../hooks/useClientConfig';
import { LOGIN_PATH, REGISTER_PATH, RESET_PASSWORD_PATH } from '../paths';
import { ServerPicker } from './ServerPicker';
import {
  AuthServerProvider,
  ServerPendingProvider,
  ServerLookupProvider,
} from '../../hooks/useAuthServer';
import { tryDecodeURIComponent } from '../../utils/dom';
import { AuthProxySetting } from './AuthProxySetting';
import { useAppBackend } from '../../components/BackendLoader';
import { DiracMark } from '../../components/dirac-mark';
import { pageSignInsOver, settleClaims } from './addAccountAttempt';
import { leaveAuthFlow, markAuthEntry } from './authHistory';
import { KeptFieldsScope } from './keptFields';
import { LeftLogin, onLeftLogin } from './leftLogin';
import { useLoginComplete } from './login/loginUtil';

const currentAuthPath = (pathname: string): string => {
  if (matchPath(LOGIN_PATH, pathname)) {
    return LOGIN_PATH;
  }
  if (matchPath(RESET_PASSWORD_PATH, pathname)) {
    return RESET_PASSWORD_PATH;
  }
  if (matchPath(REGISTER_PATH, pathname)) {
    return REGISTER_PATH;
  }
  return LOGIN_PATH;
};

export function AuthLayoutLoading({ message }: { message: string }) {
  return (
    <Box role="status" justifyContent="Center" alignItems="Center" gap="200">
      <Spinner size="100" variant="Secondary" />
      <Text align="Center" size="T300">
        {message}
      </Text>
    </Box>
  );
}

export function AuthLayoutError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Box direction="Column" justifyContent="Center" alignItems="Center" gap="400">
      <Text role="alert" align="Center" style={{ color: color.Critical.OnContainer }} size="T300">
        {message}
      </Text>
      {onRetry && (
        <Button variant="Secondary" fill="Soft" size="400" onClick={onRetry}>
          <Text as="span" size="B400">
            Try Again
          </Text>
        </Button>
      )}
    </Box>
  );
}

/**
 * The frame of the login, registration and password reset pages: the logo,
 * the homeserver picker and the proxy setting. Each page looks the picked
 * server up itself, below this.
 */
export function AuthLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const { server: urlEncodedServer } = useParams();

  // Each sign-in page's history entry is marked, so that signing in can
  // take them all out of the history (`authHistory.ts`).
  useLayoutEffect(() => {
    markAuthEntry(navigationType);
  }, [location.key, navigationType]);
  useEffect(() => leaveAuthFlow, []);

  const clientConfig = useClientConfig();
  const displayName = clientDisplayName(clientConfig);

  const maxHeight = useAuthKeyboard();
  const defaultServer = clientDefaultServer(clientConfig);
  let server: string = urlEncodedServer ? tryDecodeURIComponent(urlEncodedServer) : defaultServer;

  if (!clientAllowedServer(clientConfig, server)) {
    server = defaultServer;
  }

  // Picking the server that is already picked looks it up again.
  const [attempt, setAttempt] = useState(0);
  // The homeserver field shows another address than `server`.
  const [edited, setEdited] = useState(false);

  // if server is mismatches with path server, update path
  useEffect(() => {
    if (!urlEncodedServer || tryDecodeURIComponent(urlEncodedServer) !== server) {
      navigate(
        generatePath(currentAuthPath(location.pathname), {
          server,
        }),
        { replace: true }
      );
    }
  }, [urlEncodedServer, navigate, location, server]);

  const selectServer = useCallback(
    (newServer: string) => {
      if (newServer === server) {
        setAttempt((n) => n + 1);
        return;
      }
      navigate(generatePath(currentAuthPath(location.pathname), { server: newServer }));
    },
    [navigate, location, server]
  );

  // A sign-in given up is ended, also one another page of the app gave up.
  const backend = useAppBackend();
  useEffect(() => {
    settleClaims(backend);
    const stop = backend.accounts.subscribe(() => settleClaims(backend));
    return () => {
      stop();
      pageSignInsOver();
    };
  }, [backend]);

  // A login whose form went before its answer came opens the app all the same,
  // unless another was sent since.
  const [left, setLeft] = useState<LeftLogin>();
  useEffect(() => onLeftLogin(setLeft), []);
  const leftFailure = useLoginComplete(left);

  const path = currentAuthPath(location.pathname);
  let title = 'Sign in';
  if (path === REGISTER_PATH) title = 'Create an account';
  if (path === RESET_PASSWORD_PATH) title = 'Reset your password';

  return (
    <Scroll style={{ maxHeight }} variant="Surface" visibility="Hover" size="300" hideTrack>
      <main className={css.AuthLayout}>
        <div className={css.AuthBrand}>
          <DiracMark size={88} label={`${displayName} Logo`} />
          <Text size="H1">{displayName}</Text>
        </div>
        <Box
          data-extended={path !== LOGIN_PATH || undefined}
          className={css.AuthContent}
          direction="Column"
          gap="400"
        >
          <Text as="h1" size="H2">
            {title}
          </Text>
          <ServerPicker
            server={server}
            serverList={clientConfig.homeserverList ?? []}
            allowCustomServer={clientConfig.allowCustomHomeservers}
            onServerChange={selectServer}
            onEditedChange={setEdited}
          />
          {leftFailure && <AuthLayoutError message={leftFailure} />}
          <AuthServerProvider value={server}>
            <ServerLookupProvider value={attempt}>
              <ServerPendingProvider value={edited}>
                <KeptFieldsScope key={path}>
                  <Outlet key={path} />
                </KeptFieldsScope>
              </ServerPendingProvider>
            </ServerLookupProvider>
          </AuthServerProvider>
          <AuthProxySetting />
        </Box>
        <AuthFooter />
      </main>
    </Scroll>
  );
}
