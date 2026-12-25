import React, {
  FormEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Button,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  RectCords,
  Spinner,
  Text,
  config,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { Link, useLocation } from 'react-router-dom';

import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { getMxIdServer, isUserId } from '../../../utils/matrix';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAuthServer, useServerPending } from '../../../hooks/useAuthServer';
import { clientAllowedServer, useClientConfig } from '../../../hooks/useClientConfig';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import {
  alreadySignedInMessage,
  certificateRefused,
  notSecure,
  redirected,
  LoginError,
  LoginFailure,
  PasswordLogin,
  loginWithPassword,
  rateLimitedMessage,
  unknownFailureMessage,
  useLoginComplete,
} from './loginUtil';
import type { LoggedIn } from '../../../../backend/protocol.gen';
import { PasswordInput } from '../../../components/password-input';
import { FieldError } from '../FiledError';
import { AuthWaiting } from '../AuthWaiting';
import { addAccountRecovery } from '../addAccountPath';
import { useAuthFlow } from '../authFlow';
import { stopPropagation } from '../../../utils/keyboard';
import { PopOut } from '../../../components/popout';
import { useKeptFields } from '../keptFields';
import { isPickedServer } from '../serverAddress';
import { useLeaveAddress } from '../useLeaveAddress';
import { useHandOver } from '../leftLogin';
import { useSignInUnderWay } from '../signInUnderWay';
import { useSentFrom } from '../useSentFrom';

function UsernameHint({ server }: { server: string }) {
  const [anchor, setAnchor] = useState<RectCords>();

  const handleOpenMenu: MouseEventHandler<HTMLElement> = (evt) => {
    setAnchor(evt.currentTarget.getBoundingClientRect());
  };
  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="End"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu>
            <Header size="300" style={{ padding: `0 ${config.space.S200}` }}>
              <Text size="L400">Hint</Text>
            </Header>
            <Box
              style={{ padding: config.space.S200, paddingTop: 0 }}
              direction="Column"
              tabIndex={0}
              gap="100"
            >
              <Text size="T300">
                <Text as="span" size="Inherit" priority="300">
                  Username:
                </Text>{' '}
                user123
              </Text>
              <Text size="T300">
                <Text as="span" size="Inherit" priority="300">
                  Matrix ID:
                </Text>
                {` @user123:${server}`}
              </Text>
              <Text size="T300">
                <Text as="span" size="Inherit" priority="300">
                  Email:
                </Text>
                {` user123@${server}`}
              </Text>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <IconButton
        aria-label="Username help"
        onClick={handleOpenMenu}
        type="button"
        variant="Background"
        size="300"
        radii="300"
        aria-pressed={!!anchor}
      >
        <Icon style={{ opacity: config.opacity.P300 }} size="100" src={Icons.Info} />
      </IconButton>
    </PopOut>
  );
}

/** What a link to the page fills in. */
const GIVEN = ['username', 'email'];

type PasswordLoginFormProps = {
  defaultUsername?: string;
  defaultEmail?: string;
};
export function PasswordLoginForm({ defaultUsername, defaultEmail }: PasswordLoginFormProps) {
  const server = useAuthServer();
  const flow = useAuthFlow();
  const clientConfig = useClientConfig();
  const displayName = useDeviceDisplayName();

  const backend = useAppBackend();
  const { account, info, server: lookedUpServer } = useServerInfo();
  // The page is not yet on the address the homeserver field shows: the
  // password is never sent to a server the user does not see.
  const serverPending = useServerPending();

  const handOver = useHandOver();
  const [loginState, startLogin] = useAsyncCallback<LoggedIn, LoginFailure, [PasswordLogin]>(
    useCallback(
      async (login) => {
        const result = await loginWithPassword(backend, clientConfig, account, login);
        handOver(result);
        return result;
      },
      [backend, clientConfig, account, handOver]
    )
  );

  const switchFailure = useLoginComplete(
    loginState.status === AsyncStatus.Success ? loginState.data : undefined
  );

  const loginPending =
    loginState.status === AsyncStatus.Loading ||
    // Until the account opens; a switch that failed gives the form
    // back, with why.
    (loginState.status === AsyncStatus.Success && !switchFailure);
  const letGoOfFocus = useSentFrom(loginPending);
  const otherUnderWay = useSignInUnderWay(loginPending);

  // Synchronous guard for rapid double-taps or keyboard submits before
  // `useAsyncCallback` commits `AsyncStatus.Loading`.
  const submittingRef = useRef(false);
  useEffect(() => {
    if (switchFailure) submittingRef.current = false;
  }, [switchFailure]);

  // What was typed stays when another homeserver is picked.
  const keepFields = useKeptFields();
  // An ended session signed in to again is named in the address anyway.
  const { search } = useLocation();
  useLeaveAddress(GIVEN, !addAccountRecovery(search));

  // A full Matrix ID may name another server than the one picked above;
  // the login then goes to that server. The backend tells user names,
  // Matrix IDs and email addresses apart itself.
  const otherServerOf = (username: string): string | undefined => {
    const named = isUserId(username) ? getMxIdServer(username) : undefined;
    return named && !isPickedServer(named, server, info.baseUrl) ? named.toLowerCase() : undefined;
  };
  const [typed, setTyped] = useState(defaultUsername ?? defaultEmail ?? '');
  const otherServer = otherServerOf(typed.trim());
  const signsInAt =
    otherServer && clientAllowedServer(clientConfig, otherServer) ? otherServer : undefined;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (submittingRef.current || loginPending || serverPending || otherUnderWay) return;
    const { usernameInput, passwordInput } = evt.target as HTMLFormElement & {
      usernameInput: HTMLInputElement;
      passwordInput: HTMLInputElement;
    };

    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username) {
      usernameInput.focus();
      return;
    }
    if (!password) {
      passwordInput.focus();
      return;
    }

    letGoOfFocus();
    submittingRef.current = true;
    startLogin({
      server: lookedUpServer,
      user: username,
      password,
      deviceName: displayName,
      otherServer: otherServerOf(username),
    }).then(
      () => undefined,
      () => {
        submittingRef.current = false;
      }
    );
  };

  return (
    <Box as="form" ref={keepFields} onSubmit={handleSubmit} direction="Inherit" gap="400">
      <Box direction="Column" gap="100">
        <Text as="label" htmlFor="auth-usernameInput" size="L400">
          Username
        </Text>
        <Input
          defaultValue={defaultUsername ?? defaultEmail}
          style={{ paddingRight: config.space.S300 }}
          name="usernameInput"
          id="auth-usernameInput"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          variant="Background"
          size="500"
          disabled={loginPending}
          required
          outlined
          onChange={(evt) => setTyped(evt.currentTarget.value)}
          aria-describedby={signsInAt && 'auth-usernameServer'}
          after={<UsernameHint server={server} />}
        />
        {signsInAt && (
          <Text id="auth-usernameServer" size="T200" priority="300" aria-live="polite">
            {`Signs in at ${signsInAt}`}
          </Text>
        )}
        {loginState.status === AsyncStatus.Error && (
          <>
            {loginState.error.errcode === LoginError.ServerNotAllowed && (
              <FieldError message="This version of Dirac doesn’t allow sign-in with a custom homeserver." />
            )}
            {loginState.error.errcode === LoginError.InvalidServer && (
              <FieldError message="Couldn’t find the homeserver for your Matrix ID." />
            )}
            {loginState.error.errcode === LoginError.UntrustedCertificate && (
              <FieldError message={certificateRefused} />
            )}
            {loginState.error.errcode === LoginError.NotSecure && (
              <FieldError message={notSecure} />
            )}
            {loginState.error.errcode === LoginError.Redirected && (
              <FieldError message={redirected} />
            )}
          </>
        )}
      </Box>
      <Box direction="Column" gap="100">
        <Box justifyContent="SpaceBetween" alignItems="Center">
          {' '}
          <Text as="label" htmlFor="auth-passwordInput" size="L400">
            Password
          </Text>
          <Box grow="Yes" shrink="No" justifyContent="End">
            <Text as="span" size="T200" align="Right">
              <Link to={flow.resetPasswordPath(server)}>Forgot password?</Link>
            </Text>
          </Box>
        </Box>{' '}
        <PasswordInput
          name="passwordInput"
          id="auth-passwordInput"
          autoComplete="current-password"
          variant="Background"
          size="500"
          disabled={loginPending}
          outlined
          required
        />
        {loginState.status === AsyncStatus.Error && (
          <>
            {loginState.error.errcode === LoginError.Forbidden && (
              <FieldError message="Incorrect username or password." />
            )}
            {loginState.error.errcode === LoginError.UserDeactivated && (
              <FieldError message="This account has been deactivated." />
            )}
            {loginState.error.errcode === LoginError.InvalidRequest && (
              <FieldError message="Couldn’t sign in. The server rejected part of the request." />
            )}
            {loginState.error.errcode === LoginError.RateLimited && (
              <FieldError message={rateLimitedMessage(loginState.error)} />
            )}
            {loginState.error.errcode === LoginError.AlreadySignedIn && (
              <FieldError message={alreadySignedInMessage(loginState.error.detail)} />
            )}
            {loginState.error.errcode === LoginError.UnsupportedServer && (
              <FieldError message="This homeserver doesn’t support simplified sliding sync, which Dirac needs to sign you in." />
            )}
            {loginState.error.errcode === LoginError.Expired && (
              <FieldError message={loginState.error.detail ?? unknownFailureMessage(undefined)} />
            )}
            {loginState.error.errcode === LoginError.Unknown && (
              <FieldError message={unknownFailureMessage(loginState.error.detail)} />
            )}
          </>
        )}
        {switchFailure && <FieldError message={switchFailure} />}
      </Box>
      <Button
        type="submit"
        variant="Primary"
        size="500"
        disabled={loginPending || serverPending || otherUnderWay}
        aria-busy={loginPending}
        before={loginPending && <Spinner size="200" variant="Primary" />}
      >
        <Text as="span" size="B500">
          Sign In
        </Text>
      </Button>
      {loginPending && <AuthWaiting label="Signing in" told />}
    </Box>
  );
}
