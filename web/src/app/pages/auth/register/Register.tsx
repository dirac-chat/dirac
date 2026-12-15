import React, { useCallback, useEffect, useMemo } from 'react';
import { Box, Text, color } from 'folds';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuthServer } from '../../../hooks/useAuthServer';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { PasswordRegisterForm } from './PasswordRegisterForm';
import { OrDivider } from '../OrDivider';
import { SSOLogin } from '../SSOLogin';
import { BrowserSSOLogin } from '../login/BrowserSSOLogin';
import { providerIconUrl } from '../login/Login';
import { useAuthFlow } from '../authFlow';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { usablePendingAccount } from '../login/loginUtil';
import { RegisterPathSearchParams } from '../../paths';
import { REGISTER_STAGES } from '../../../components/uia';
import { tryAgainIn } from '../tryAgainIn';
import { AuthLayoutError, AuthLayoutLoading } from '../AuthLayout';
import { desktopTabHost } from '../../../../backend/serverHost';
import { TermsNotice } from '../TermsNotice';

const useRegisterSearchParams = (searchParams: URLSearchParams): RegisterPathSearchParams =>
  useMemo(
    () => ({
      username: searchParams.get('username') ?? undefined,
      email: searchParams.get('email') ?? undefined,
      token: searchParams.get('token') ?? undefined,
    }),
    [searchParams]
  );

export function Register() {
  const server = useAuthServer();
  const backend = useAppBackend();
  const { info, account, server: lookedUpServer } = useServerInfo();
  const [searchParams] = useSearchParams();
  const registerSearchParams = useRegisterSearchParams(searchParams);
  const authFlow = useAuthFlow();
  const { hashRouter } = useClientConfig();
  const { sso } = info;

  const [flowsState, loadFlows] = useAsyncCallback(
    useCallback(
      () => backend.client.request('auth.registerFlows', { server: lookedUpServer }, account),
      [backend, lookedUpServer, account]
    )
  );
  useEffect(() => {
    // The state carries the error; the rejection has no other consumer.
    loadFlows().catch(() => undefined);
  }, [loadFlows]);

  if (!info.slidingSync) {
    return (
      <Box direction="Column" gap="500">
        {!authFlow.inDialog && (
          <Text size="H2" priority="400">
            Register
          </Text>
        )}
        <Text style={{ color: color.Critical.Main }}>
          {`The homeserver "${server}" does not offer simplified sliding sync, which this app requires.`}
        </Text>
        <span data-spacing-node />
      </Box>
    );
  }
  if (flowsState.status === AsyncStatus.Error) {
    return <AuthLayoutError message="Failed to get authentication flow information." />;
  }
  if (flowsState.status !== AsyncStatus.Success) {
    return <AuthLayoutLoading message="Loading authentication flow..." />;
  }
  const registration = flowsState.data;
  const open = registration.status === 'open';
  // Every flow can be gone through: the stages the app has no form for on
  // the homeserver's own pages. The flows the app can do itself come first.
  const supportedFlows = [
    ...registration.flows.filter((flow) => flow.every((stage) => REGISTER_STAGES.has(stage))),
    ...registration.flows.filter((flow) => !flow.every((stage) => REGISTER_STAGES.has(stage))),
  ].filter((flow) => flow.length > 0);

  return (
    <Box direction="Column" gap="500">
      {!authFlow.inDialog && (
        <Text size="H2" priority="400">
          Register
        </Text>
      )}
      {registration.status === 'disabled' && !sso && (
        <Text style={{ color: color.Critical.Main }} size="T300">
          Registration has been disabled on this homeserver.
        </Text>
      )}
      {registration.status === 'limited' && !sso && (
        <Text style={{ color: color.Critical.Main }} size="T300">
          {`Too many attempts to register. ${tryAgainIn(registration.retryAfterMs)}`}
        </Text>
      )}
      {registration.status === 'invalid' && !sso && (
        <Text style={{ color: color.Critical.Main }} size="T300">
          Invalid Request! Failed to get any registration options.
        </Text>
      )}
      {open && (
        <>
          {supportedFlows.length === 0 ? (
            <Text style={{ color: color.Critical.Main }} size="T300">
              This application does not support registration on this homeserver.
            </Text>
          ) : (
            <PasswordRegisterForm
              flows={supportedFlows}
              params={registration.params}
              defaultUsername={registerSearchParams.username}
              defaultEmail={registerSearchParams.email}
              defaultRegisterToken={registerSearchParams.token}
            />
          )}
          <span data-spacing-node />
          {sso && <OrDivider />}
        </>
      )}
      {sso && backend.capabilities.includes('ssoLoopback') && (
        <>
          <BrowserSSOLogin
            providers={sso.providers.length > 0 ? sso.providers : undefined}
            action="register"
            iconUrl={(mxc) => providerIconUrl(info.baseUrl, mxc)}
            saveScreenSpace={open}
          />
          <span data-spacing-node />
        </>
      )}
      {/* Single sign-on that comes back to this page: never in a tab of the
          desktop app, whose address is its secret name (the app's backend
          signs on through the system's browser instead). */}
      {sso && !backend.capabilities.includes('ssoLoopback') && !desktopTabHost() && (
        <>
          <SSOLogin
            providers={sso.providers.length > 0 ? sso.providers : undefined}
            popup={authFlow.sso.popup}
            ssoUrl={async (departure, idpId) => {
              const attempt = await usablePendingAccount(backend, account, lookedUpServer);
              const { url } = await backend.client.request(
                'auth.ssoUrl',
                {
                  server: lookedUpServer,
                  redirectUrl: authFlow.sso.returnUrl(lookedUpServer, departure, hashRouter),
                  idpId,
                  action: 'register',
                },
                attempt
              );
              return authFlow.sso.depart(departure, attempt, lookedUpServer) ? url : undefined;
            }}
            iconUrl={(mxc) => providerIconUrl(info.baseUrl, mxc)}
            saveScreenSpace={open}
          />
          <span data-spacing-node />
        </>
      )}
      <Text align="Center">
        Already have an account? <Link to={authFlow.loginPath(server)}>Login</Link>
      </Text>
      <TermsNotice />
    </Box>
  );
}
