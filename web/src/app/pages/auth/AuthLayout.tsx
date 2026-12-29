import React, { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { Box, Button, Scroll, Spinner, Text, color } from 'folds';
import {
  Outlet,
  matchPath,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from 'react-router-dom';
import { useAppBackend } from '../../components/BackendLoader';
import { DiracMark } from '../../components/dirac-mark';
import {
  AuthServerProvider,
  ServerLookupProvider,
  ServerPendingProvider,
} from '../../hooks/useAuthServer';
import { clientDisplayName, useClientConfig } from '../../hooks/useClientConfig';
import { getLoginPath, getRegisterPath, getResetPasswordPath } from '../pathUtils';
import { REGISTER_PATH, RESET_PASSWORD_PATH } from '../paths';
import { pageSignInsOver, settleClaims } from './addAccountAttempt';
import { leaveAuthFlow, markAuthEntry } from './authHistory';
import { AuthProxySetting } from './AuthProxySetting';
import { Problem } from './formParts';
import { KeptFieldsScope } from './keptFields';
import { LeftLogin, onLeftLogin } from './leftLogin';
import { useLoginComplete } from './login/loginUtil';
import { serverOfAddress } from './serverAddress';
import { ServerPicker } from './ServerPicker';
import * as css from './styles.css';
import { useAuthKeyboard } from './useAuthKeyboard';

/** Shown in the place of a page until it is known what the homeserver offers. */
export function AuthLayoutLoading({ message }: { message: string }) {
  return (
    <Box role="status" alignItems="Center" justifyContent="Center" gap="200">
      <Spinner size="100" variant="Secondary" />
      <Text size="T300">{message}</Text>
    </Box>
  );
}

type AuthLayoutErrorProps = {
  message: string;
  onRetry?: () => void;
};

/** Why there is no page, and a way to try again where that may help. */
export function AuthLayoutError({ message, onRetry }: AuthLayoutErrorProps) {
  return (
    <Box direction="Column" alignItems="Center" gap="400">
      <Text role="alert" size="T300" align="Center" style={{ color: color.Critical.OnContainer }}>
        {message}
      </Text>
      {onRetry && (
        <Button type="button" variant="Secondary" fill="Soft" onClick={onRetry}>
          <Text as="span" size="B400">
            Try Again
          </Text>
        </Button>
      )}
    </Box>
  );
}

type AuthPage = {
  name: string;
  title: string;
  /** Its address for a homeserver. */
  address: (server: string) => string;
  /** It has more fields than signing in. */
  tall: boolean;
};

const SIGN_IN: AuthPage = { name: 'login', title: 'Sign in', address: getLoginPath, tall: false };
const REGISTER: AuthPage = {
  name: 'register',
  title: 'Create an account',
  address: getRegisterPath,
  tall: true,
};
const RESET: AuthPage = {
  name: 'reset',
  title: 'Reset your password',
  address: getResetPasswordPath,
  tall: true,
};

const pageAt = (pathname: string): AuthPage => {
  if (matchPath(REGISTER_PATH, pathname)) return REGISTER;
  if (matchPath(RESET_PASSWORD_PATH, pathname)) return RESET;
  return SIGN_IN;
};

/** The page of the address, its homeserver, and picking another. */
const useAddressedServer = (page: AuthPage) => {
  const config = useClientConfig();
  const navigate = useNavigate();
  const { server: asked = '' } = useParams();

  const { server, refused } = serverOfAddress(config, asked);
  const { search } = useLocation();
  // The rest of a link stays, which the form is filled in from, unless it was
  // for a homeserver that is not the one shown.
  const rest = refused ? '' : search;
  useEffect(() => {
    if (asked !== server) navigate(`${page.address(server)}${rest}`, { replace: true });
  }, [asked, server, rest, page, navigate]);

  /** Counts how often the homeserver shown was picked once more. */
  const [lookup, setLookup] = useState(0);
  const pick = useCallback(
    (picked: string) => {
      if (picked === server) setLookup((times) => times + 1);
      else navigate(page.address(picked));
    },
    [server, page, navigate]
  );
  return { server, pick, lookup, corrected: rest === search };
};

/** Keeps the history and the sign-ins that were sent in order for as long as the pages show. */
const useSignInPages = () => {
  const backend = useAppBackend();
  const location = useLocation();
  const type = useNavigationType();
  // Signing in takes all of these entries out of the history again.
  useLayoutEffect(() => markAuthEntry(type), [location, type]);
  useEffect(() => leaveAuthFlow, []);
  useEffect(() => {
    const settle = () => settleClaims(backend);
    settle();
    return backend.accounts.subscribe(settle);
  }, [backend]);
  useEffect(() => pageSignInsOver, []);
};

/** Opens an account whose form went before it was answered; says why where it cannot. */
const useLeftLogin = (): string | undefined => {
  const [login, setLogin] = useState<LeftLogin>();
  useEffect(() => onLeftLogin(setLogin), []);
  return useLoginComplete(login);
};

function Brand() {
  const name = clientDisplayName(useClientConfig());
  return (
    <div className={css.Brand}>
      <span className={css.Mark}>
        <DiracMark size={88} label={`${name} Logo`} />
      </span>
      <Text size="H1">{name}</Text>
    </div>
  );
}

function Footer() {
  return (
    <div className={css.Footer}>
      <Text size="T200" priority="400">{`v${__APP_VERSION__}`}</Text>
      <Text as="a" size="T200" href="https://matrix.org" target="_blank" rel="noreferrer">
        Powered by Matrix
      </Text>
    </div>
  );
}

/**
 * Around the pages of whoever is not signed in: signing in, registering and
 * resetting a password, each for the homeserver in its address.
 */
export function AuthLayout() {
  const config = useClientConfig();
  const page = pageAt(useLocation().pathname);
  const { server, pick, lookup, corrected } = useAddressedServer(page);
  const [edited, setEdited] = useState(false);
  useSignInPages();
  const leftFailure = useLeftLogin();
  const maxHeight = useAuthKeyboard();

  return (
    <div className={css.Window}>
      <Scroll
        className={css.Around}
        variant="Background"
        size="300"
        hideTrack
        style={{ maxHeight }}
      >
        <main className={css.Frame}>
          <Brand />
          <div className={css.Page} data-tall={page.tall || undefined}>
            <Text as="h1" size="H2">
              {page.title}
            </Text>
            <ServerPicker
              server={server}
              serverList={config.homeserverList ?? []}
              allowCustomServer={config.allowCustomHomeservers}
              onServerChange={pick}
              onEditedChange={setEdited}
            />
            {leftFailure && <Problem>{leftFailure}</Problem>}
            <AuthServerProvider value={server}>
              <ServerLookupProvider value={lookup}>
                <ServerPendingProvider value={edited}>
                  <KeptFieldsScope key={page.name}>
                    {/* No form reads an address that is not for its homeserver. */}
                    {corrected && <Outlet key={page.name} />}
                  </KeptFieldsScope>
                </ServerPendingProvider>
              </ServerLookupProvider>
            </AuthServerProvider>
            <AuthProxySetting />
          </div>
          <Footer />
        </main>
      </Scroll>
    </div>
  );
}
