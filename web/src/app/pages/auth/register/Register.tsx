import React, { useCallback, useEffect } from 'react';
import { Box, Text } from 'folds';
import { Link } from 'react-router-dom';
import type { RegisterFlows } from '../../../../backend/protocol.gen';
import { useAppBackend } from '../../../components/BackendLoader';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { AuthLayoutError, AuthLayoutLoading } from '../AuthLayout';
import { useAuthFlow } from '../authFlow';
import { InsteadOfForm, NoSlidingSync, Or } from '../formParts';
import { SsoWays } from '../SsoWays';
import { TermsNotice } from '../TermsNotice';
import { tryAgainIn } from '../tryAgainIn';
import { RegisterForm } from './RegisterForm';

type SignUpProps = {
  options: RegisterFlows;
  onRetry: () => void;
};

/** The form, or why there is none. */
function SignUp({ options, onRetry }: SignUpProps) {
  const { status, flows, params, retryAfterMs } = options;
  switch (status) {
    case 'open':
      return flows.some((stages) => stages.length > 0) ? (
        <RegisterForm flows={flows} params={params} />
      ) : (
        <InsteadOfForm size="T300">
          Dirac doesn’t support this homeserver’s sign-up methods.
        </InsteadOfForm>
      );
    case 'limited':
      return (
        <AuthLayoutError
          message={`Too many attempts to register. ${tryAgainIn(retryAfterMs)}`}
          onRetry={onRetry}
        />
      );
    case 'disabled':
      return (
        <InsteadOfForm size="T300">
          Registration has been disabled on this homeserver.
        </InsteadOfForm>
      );
    default:
      return (
        <AuthLayoutError
          message="The homeserver didn’t provide any sign-up options."
          onRetry={onRetry}
        />
      );
  }
}

/** The ways to a new account that the homeserver looked up offers. */
export function Register() {
  const backend = useAppBackend();
  const { server, info, account } = useServerInfo();
  const flow = useAuthFlow();
  const { slidingSync, sso } = info;
  const [asked, ask] = useAsyncCallback<RegisterFlows, unknown, []>(
    useCallback(
      () => backend.client.request('auth.registerFlows', { server }, account),
      [backend, server, account]
    )
  );
  useEffect(() => {
    if (slidingSync) ask();
  }, [ask, slidingSync]);

  if (!slidingSync) return <NoSlidingSync server={server} />;

  const options = asked.status === AsyncStatus.Success ? asked.data : undefined;
  const open = options?.status === 'open';
  const form = open && options.flows.some((stages) => stages.length > 0);
  return (
    <Box direction="Column" gap="400">
      {(asked.status === AsyncStatus.Idle || asked.status === AsyncStatus.Loading) && (
        <AuthLayoutLoading message="Loading sign-up options…" />
      )}
      {asked.status === AsyncStatus.Error && (
        <AuthLayoutError message="Couldn’t load the sign-up options." onRetry={ask} />
      )}
      {/* With single sign-on there is a way all the same: nothing is said then. */}
      {options && (open || !sso) && <SignUp options={options} onRetry={ask} />}
      {form && sso && <Or />}
      {options && sso && <SsoWays sso={sso} besideForm={form} action="register" />}
      <Text size="T300" align="Center">
        Already have an account? <Link to={flow.loginPath(server)}>Sign In</Link>
      </Text>
      <TermsNotice />
    </Box>
  );
}
