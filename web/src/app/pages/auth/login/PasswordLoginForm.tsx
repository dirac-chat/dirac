import React, { FormEvent, useCallback, useId, useRef, useState } from 'react';
import { Box, Text, config } from 'folds';
import { Link, useLocation } from 'react-router-dom';
import type { LoggedIn } from '../../../../backend/protocol.gen';
import { useAppBackend } from '../../../components/BackendLoader';
import { PasswordInput } from '../../../components/password-input';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useServerPending } from '../../../hooks/useAuthServer';
import { clientAllowedServer, useClientConfig } from '../../../hooks/useClientConfig';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { getMxIdServer, isUserId } from '../../../utils/matrix';
import { addAccountRecovery } from '../addAccountPath';
import { useAuthFlow } from '../authFlow';
import { AuthWaiting } from '../AuthWaiting';
import { AS_TYPED, Field, Submit, TextField, fieldId, goTo } from '../formParts';
import { useKeptFields } from '../keptFields';
import { useHandOver } from '../leftLogin';
import { isPickedServer, userToSend } from '../serverAddress';
import * as css from '../styles.css';
import { useSignInUnderWay } from '../signInUnderWay';
import { useLeaveAddress } from '../useLeaveAddress';
import { useSending } from '../useSending';
import { LoginFailure, PasswordLogin, loginWithPassword, useLoginComplete } from './loginUtil';
import { signInReason } from './signInReason';
import { UsernameHelp } from './UsernameHelp';

const FROM_LINK = ['username', 'email'];

type PasswordLoginFormProps = {
  /** What a link filled in; the name comes before the address. */
  defaultUsername?: string;
  defaultEmail?: string;
};

/** Signs in with a name, a full Matrix ID or an email address, and a password. */
export function PasswordLoginForm({ defaultUsername, defaultEmail }: PasswordLoginFormProps) {
  const backend = useAppBackend();
  const clientConfig = useClientConfig();
  const { server, info, account } = useServerInfo();
  const flow = useAuthFlow();
  const deviceName = useDeviceDisplayName();
  const { search } = useLocation();
  const held = useServerPending();
  const keptFields = useKeptFields();
  const handOver = useHandOver();
  // The address names the account whose ended session is signed in to again,
  // also after a reload: it stays.
  useLeaveAddress(FROM_LINK, !addAccountRecovery(search));

  const [login, signIn] = useAsyncCallback<LoggedIn, LoginFailure, [PasswordLogin]>(
    useCallback(
      async (sent) => {
        const result = await loginWithPassword(backend, clientConfig, account, sent);
        handOver(result);
        return result;
      },
      [backend, clientConfig, account, handOver]
    )
  );
  const notOpened = useLoginComplete(login.status === AsyncStatus.Success ? login.data : undefined);
  // Until the app opens, not only until the homeserver answered.
  const pending =
    login.status === AsyncStatus.Loading || (login.status === AsyncStatus.Success && !notOpened);
  const send = useSending(pending);
  const otherUnderWay = useSignInUnderWay(pending);
  const reason = login.status === AsyncStatus.Error ? signInReason(login.error) : undefined;

  const given = defaultUsername ?? defaultEmail ?? '';
  const [typed, setTyped] = useState(given);
  /** The homeserver of a full Matrix ID typed, where that is not the one shown. */
  const otherServerOf = (user: string): string | undefined => {
    const named = isUserId(user) ? getMxIdServer(user) : undefined;
    if (named === undefined || isPickedServer(named, server, info.baseUrl)) return undefined;
    return named.toLowerCase();
  };
  const otherServer = otherServerOf(typed.trim());
  const elsewhere =
    otherServer !== undefined && clientAllowedServer(clientConfig, otherServer)
      ? otherServer
      : undefined;
  const elsewhereId = useId();

  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const onSubmit = (evt: FormEvent) => {
    evt.preventDefault();
    if (held || pending || otherUnderWay) return;
    const user = username.current?.value.trim();
    if (!user) {
      goTo(username.current);
      return;
    }
    const secret = password.current?.value;
    if (!secret) {
      goTo(password.current);
      return;
    }
    if (!send()) return;
    signIn({
      server,
      user: userToSend(user),
      password: secret,
      deviceName,
      otherServer: otherServerOf(user),
    });
  };

  return (
    <Box as="form" ref={keptFields} onSubmit={onSubmit} direction="Column" gap="400">
      <TextField
        {...AS_TYPED}
        ref={username}
        name="usernameInput"
        label="Username"
        autoComplete="username"
        required
        disabled={pending}
        defaultValue={given}
        onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setTyped(evt.target.value)}
        aria-describedby={elsewhere && elsewhereId}
        style={{ paddingRight: config.space.S300 }}
        after={<UsernameHelp server={server} />}
        problem={reason?.field === 'username' ? reason.words : undefined}
        note={
          elsewhere ? (
            <Text id={elsewhereId} size="T200" priority="300">
              {`Signs in at ${elsewhere}`}
            </Text>
          ) : null
        }
      />
      <Field
        name="passwordInput"
        label="Password"
        beside={
          <Text as="span" size="T200">
            <Link to={flow.resetPasswordPath(server)}>Forgot password?</Link>
          </Text>
        }
        problem={reason?.field === 'password' ? reason.words : notOpened}
      >
        <PasswordInput
          ref={password}
          className={css.FieldBox}
          id={fieldId('passwordInput')}
          name="passwordInput"
          variant="Background"
          size="500"
          outlined
          autoComplete="current-password"
          required
          disabled={pending}
        />
      </Field>
      <Submit busy={pending} disabled={pending || held || otherUnderWay}>
        Sign In
      </Submit>
      {pending && <AuthWaiting label="Signing in" told />}
    </Box>
  );
}
