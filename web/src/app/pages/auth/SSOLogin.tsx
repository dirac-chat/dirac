import { Avatar, Box, Button, Text, color } from 'folds';
import React, { useEffect, useRef, useState } from 'react';
import { useAppBackend } from '../../components/BackendLoader';
import { leaveForSignOn } from './addAccountAttempt';
import { announceSignIn, signInOver } from './pageSignIns';
import { CanceledSignIn } from './canceledSignIn';
import { LoginFailure } from './login/loginUtil';
import { ProviderIcon } from './ProviderIcon';
import { useSignInUnderWay } from './signInUnderWay';
import { homeserverReachedThroughServer } from '../../../backend/serverHost';

/** The window single sign-on runs in, where it has one of its own. */
const SIGN_ON_WINDOW = 'popup,width=520,height=720';

/** How long the page stays for the answer of a sign-in given up. */
const ANSWER_PATIENCE_MS = 5_000;

export type SSOProvider = {
  id: string;
  name: string;
  icon?: string | null;
};

type SSOLoginProps = {
  providers?: SSOProvider[];
  /**
   * The address that starts single sign-on, with the provider when one is
   * named; none when the sign-on may not start any more.
   */
  ssoUrl?: (attempt: string, providerId?: string) => Promise<string | undefined>;
  /** Signs on in a window of its own, the page staying as it is. */
  popup?: boolean;
  /**
   * Starts single sign-on some other way than by leaving the page, such as
   * in the system's browser. Takes the place of `ssoUrl`.
   */
  onStart?: (providerId?: string) => void;
  /** An address the provider's icon loads from, if it has one. */
  iconUrl?: (mxc: string) => string | undefined;
  saveScreenSpace?: boolean;
};
/**
 * Said beside single sign-on on a page of a Dirac server: everything else
 * goes through the server, this step does not.
 */
export function SsoFromThisDevice() {
  return (
    <Text size="T300" data-testid="sso-from-this-device">
      Single sign-on opens your homeserver&apos;s page in this browser, not through the Dirac
      server: your homeserver and the sign-in provider see this device&apos;s IP address while you
      sign in. Signing in with a password goes through the Dirac server only.
    </Text>
  );
}

export function SSOLogin({
  providers,
  ssoUrl,
  popup,
  onStart,
  iconUrl,
  saveScreenSpace,
}: SSOLoginProps) {
  const backend = useAppBackend();
  // The sign-on window of this form, closed when the form goes: its sign-on
  // has nothing to come back to then.
  const window_ = useRef<Window | null>(null);
  const [blocked, setBlocked] = useState(false);
  /** Why the last sign-on could not start. */
  const [failure, setFailure] = useState<string>();
  const held = useSignInUnderWay();
  useEffect(
    () => () => {
      window_.current?.close();
    },
    []
  );

  const open = async (providerId?: string) => {
    if (onStart) {
      onStart(providerId);
      return;
    }
    if (!ssoUrl) return;
    setFailure(undefined);
    const attempt = crypto.getRandomValues(new Uint32Array(4)).join('-');
    // Opened by the click itself, or the browser would refuse it, and
    // pointed at the provider once its address is known.
    const opened = popup ? window.open('about:blank', 'dirac-sign-on', SIGN_ON_WINDOW) : null;
    if (popup && !opened) {
      setBlocked(true);
      return;
    }
    setBlocked(false);
    if (opened) {
      // The provider's pages never get a handle on this one.
      opened.opener = null;
      window_.current = opened;
    }
    // Sent, as any other of the page: those before it wait for what it comes to.
    const signIn = popup ? undefined : announceSignIn();
    let url: string | undefined;
    try {
      url = await ssoUrl(attempt, providerId);
    } catch (error) {
      // One given up meanwhile says nothing.
      if (!(error instanceof CanceledSignIn)) {
        const told = error instanceof LoginFailure ? error.detail : undefined;
        const why = told ?? (error instanceof Error ? error.message : String(error));
        setFailure(`The sign-in could not start. ${why}`);
      }
    }
    if (url && signIn) await leaveForSignOn(backend, signIn, ANSWER_PATIENCE_MS);
    if (signIn) signInOver(signIn);
    if (!url) {
      opened?.close();
      return;
    }
    if (opened) {
      if (window_.current === opened) opened.location.href = url;
      return;
    }
    window.location.assign(url);
  };

  const icons = new Map(
    (providers ?? []).map((provider) => [
      provider.id,
      provider.icon ? iconUrl?.(provider.icon) : undefined,
    ])
  );
  const withoutIcon = providers ? providers.some((provider) => !icons.get(provider.id)) : true;

  const renderAsIcons = withoutIcon ? false : saveScreenSpace && providers && providers.length > 2;

  return (
    <Box direction="Column" gap="400">
      {homeserverReachedThroughServer() && <SsoFromThisDevice />}
      {blocked && (
        <Text
          role="alert"
          size="T300"
          style={{ color: color.Critical.Main }}
          data-testid="sso-window-blocked"
        >
          The sign-in window could not open. Allow pop-up windows for this site, then try again.
        </Text>
      )}
      {failure && (
        <Text role="alert" size="T300" style={{ color: color.Critical.Main }}>
          {failure}
        </Text>
      )}
      <Box justifyContent="Center" gap="300" wrap="Wrap">
        {providers ? (
          providers.map((provider) => {
            const { id, name } = provider;
            const icon = icons.get(id);

            const buttonTitle = `Continue with ${name}`;

            if (renderAsIcons && icon) {
              return (
                <Avatar
                  style={{ cursor: 'pointer' }}
                  key={id}
                  as="button"
                  disabled={held}
                  onClick={() => open(id)}
                  aria-label={buttonTitle}
                  size="300"
                  radii="300"
                >
                  <ProviderIcon src={icon} name={name} title={buttonTitle} />
                </Avatar>
              );
            }

            return (
              <Button
                style={{ width: '100%' }}
                key={id}
                disabled={held}
                onClick={() => open(id)}
                size="500"
                variant="Secondary"
                fill="Soft"
                outlined
                before={
                  icon && (
                    <Avatar size="200" radii="300">
                      <ProviderIcon src={icon} name={name} />
                    </Avatar>
                  )
                }
              >
                <Text align="Center" size="B500" truncate>
                  {buttonTitle}
                </Text>
              </Button>
            );
          })
        ) : (
          <Button
            style={{ width: '100%' }}
            disabled={held}
            onClick={() => open()}
            size="500"
            variant="Secondary"
            fill="Soft"
            outlined
          >
            <Text align="Center" size="B500" truncate>
              Continue with SSO
            </Text>
          </Button>
        )}
      </Box>
    </Box>
  );
}
