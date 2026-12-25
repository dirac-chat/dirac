import React from 'react';
import type { SsoAction, SsoInfo } from '../../../backend/protocol.gen';
import { useAppBackend } from '../../components/BackendLoader';
import { useClientConfig } from '../../hooks/useClientConfig';
import { useServerInfo } from '../../hooks/useServerInfo';
import { ssoReturn } from '../../host/ways';
import { useAuthFlow } from './authFlow';
import { BrowserSSOLogin } from './login/BrowserSSOLogin';
import { usablePendingAccount } from './login/loginUtil';
import { MAX_PROVIDER_ICONS } from './providerIconFile';
import { providerIconUrl } from './providerIconUrl';
import { SSOLogin, SSOProvider } from './SSOLogin';

type SsoWaysProps = {
  sso: SsoInfo;
  /** There is a form for the same above them. */
  besideForm: boolean;
  /** What the user came for; signing in when absent. */
  action?: SsoAction;
};

/**
 * Single sign-on at the homeserver that was looked up, as this page can do it:
 * the app's backend has the system's browser do it and waits, or the page goes
 * to the provider itself and takes the token that comes back.
 */
export function SsoWays({ sso, besideForm, action }: SsoWaysProps) {
  const backend = useAppBackend();
  const { hashRouter } = useClientConfig();
  const { server, info, account } = useServerInfo();
  const flow = useAuthFlow();

  const providers = sso.providers.map(
    ({ id, name, icon }, index): SSOProvider => ({
      id,
      name,
      icon: index < MAX_PROVIDER_ICONS ? icon : undefined,
    })
  );
  const shown = {
    providers: providers.length > 0 ? providers : undefined,
    iconUrl: (mxc: string) => providerIconUrl(info.baseUrl, mxc),
    saveScreenSpace: besideForm,
  };
  if (ssoReturn(backend.capabilities) === 'backend') {
    return <BrowserSSOLogin {...shown} action={action} />;
  }

  const address = async (signOn: string, idpId?: string): Promise<string | undefined> => {
    const slot = await usablePendingAccount(backend, account, server);
    const redirectUrl = flow.sso.returnUrl(server, signOn, hashRouter);
    const { url } = await backend.client.request(
      'auth.ssoUrl',
      { server, redirectUrl, idpId, action },
      slot
    );
    return flow.sso.depart(signOn, slot, server) ? url : undefined;
  };
  return <SSOLogin {...shown} ssoUrl={address} popup={flow.sso.popup} />;
}
