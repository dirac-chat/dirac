import React, { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { Box, Button, Header, Scroll, Spinner, Text, color } from 'folds';
import {
  Outlet,
  generatePath,
  matchPath,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from 'react-router-dom';
import classNames from 'classnames';

import { AuthFooter } from './AuthFooter';
import * as css from './styles.css';
import * as PatternsCss from '../../styles/Patterns.css';
import {
  clientAllowedServer,
  clientDisplayName,
  clientDefaultServer,
  useClientConfig,
} from '../../hooks/useClientConfig';
import { LOGIN_PATH, REGISTER_PATH, RESET_PASSWORD_PATH } from '../paths';
import CinnySVG from '../../../../public/res/svg/cinny.svg';
import { ServerPicker } from './ServerPicker';
import { AuthServerProvider } from '../../hooks/useAuthServer';
import { tryDecodeURIComponent } from '../../utils/dom';
import { AuthProxySetting } from './AuthProxySetting';
import { leaveAuthFlow, markAuthEntry } from './authHistory';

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
    <Box justifyContent="Center" alignItems="Center" gap="200">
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
      <Text align="Center" style={{ color: color.Critical.Main }} size="T300">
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

  const defaultServer = clientDefaultServer(clientConfig);
  let server: string = urlEncodedServer ? tryDecodeURIComponent(urlEncodedServer) : defaultServer;

  if (!clientAllowedServer(clientConfig, server)) {
    server = defaultServer;
  }

  // Picking the server that is already picked looks it up again.
  const [attempt, setAttempt] = useState(0);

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

  return (
    <Scroll variant="Background" visibility="Hover" size="300" hideTrack>
      <Box
        className={classNames(css.AuthLayout, PatternsCss.BackgroundDotPattern)}
        direction="Column"
        alignItems="Center"
        justifyContent="SpaceBetween"
        gap="400"
      >
        <Box direction="Column" className={css.AuthCard}>
          <Header className={css.AuthHeader} size="600" variant="Surface">
            <Box grow="Yes" direction="Row" gap="300" alignItems="Center">
              <img className={css.AuthLogo} src={CinnySVG} alt={`${displayName} Logo`} />
              <Text size="H3">{displayName}</Text>
            </Box>
          </Header>
          <Box className={css.AuthCardContent} direction="Column">
            <Box direction="Column" gap="100">
              <Text as="label" size="L400" priority="300">
                Homeserver
              </Text>
              <ServerPicker
                server={server}
                serverList={clientConfig.homeserverList ?? []}
                allowCustomServer={clientConfig.allowCustomHomeservers}
                onServerChange={selectServer}
              />
            </Box>
            <AuthServerProvider value={server}>
              <Outlet key={`${server} ${attempt}`} />
            </AuthServerProvider>
            <AuthProxySetting />
          </Box>
        </Box>
        <AuthFooter />
      </Box>
    </Scroll>
  );
}
