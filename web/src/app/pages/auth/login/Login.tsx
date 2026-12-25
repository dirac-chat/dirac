import React, { useEffect, useState } from 'react';
import { Box, Text } from 'folds';
import { Link, useSearchParams } from 'react-router-dom';
import { useCanScan } from '../../../features/verification/qr';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAuthFlow } from '../authFlow';
import { InsteadOfForm, NoSlidingSync, Or } from '../formParts';
import { SsoWays } from '../SsoWays';
import { consumeSsoReturn, peekSsoRefusal, peekSsoReturn } from '../ssoReturn';
import { TermsNotice } from '../TermsNotice';
import { PasswordLoginForm } from './PasswordLoginForm';
import { QrLogin } from './QrLogin';
import { LoginTokenError, TokenLogin } from './TokenLogin';

export { providerIconUrl } from '../providerIconUrl';

/** What single sign-on brought back to this page, if this page began it. */
type Returned = { token?: ReturnType<typeof peekSsoReturn>; refused: boolean };

const useReturned = (): Returned => {
  const { inDialog } = useAuthFlow();
  const [returned] = useState<Returned>(() =>
    // The dialog's sign-on has a window of its own, and hands its token over itself.
    inDialog ? { refused: false } : { token: peekSsoReturn(), refused: peekSsoRefusal() }
  );
  // Not while drawing, which may be done twice.
  useEffect(() => {
    if (!inDialog) consumeSsoReturn();
  }, [inDialog]);
  return returned;
};

function ReturnedSignOn({ token, refused }: Returned) {
  const { server } = useServerInfo();
  if (token?.server === server) {
    return <TokenLogin token={token.token} ssoAttempt={token.attempt} />;
  }
  if (token) {
    return (
      <LoginTokenError message="This sign-in was started at another homeserver. Start it again to sign in here." />
    );
  }
  if (refused) {
    return (
      <LoginTokenError message="This sign-in was not started in this tab, or it ended. Start it again to sign in here." />
    );
  }
  return null;
}

/** The ways to sign in that the homeserver looked up offers. */
export function Login() {
  const { server, info } = useServerInfo();
  const { allowCustomHomeservers } = useClientConfig();
  const flow = useAuthFlow();
  const [params] = useSearchParams();
  const returned = useReturned();
  // A code that is scanned names its own homeserver.
  const canScan = useCanScan() && allowCustomHomeservers !== false;

  if (!info.slidingSync) return <NoSlidingSync server={server} />;

  const { passwordLogin, sso } = info;
  const qrLogin = info.qrLogin && (info.qrLogin.show || canScan) ? info.qrLogin : undefined;
  return (
    <Box direction="Column" gap="400">
      <ReturnedSignOn {...returned} />
      {passwordLogin && (
        <PasswordLoginForm
          defaultUsername={params.get('username') ?? undefined}
          defaultEmail={params.get('email') ?? undefined}
        />
      )}
      {passwordLogin && sso && <Or />}
      {sso && <SsoWays sso={sso} besideForm={passwordLogin} />}
      {qrLogin && <QrLogin support={qrLogin} canScan={canScan} />}
      {!passwordLogin && !sso && !qrLogin && (
        <InsteadOfForm>
          {`Dirac couldn’t find a supported way to sign in to ${server}.`}
        </InsteadOfForm>
      )}
      <Text size="T300" align="Center">
        Need an account? <Link to={flow.registerPath(server)}>Register</Link>
      </Text>
      <TermsNotice />
    </Box>
  );
}
