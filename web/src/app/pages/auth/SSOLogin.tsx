import React from 'react';
import { Avatar, Box, Button, Spinner, Text, color } from 'folds';
import { homeserverReachedThroughServer } from '../../../backend/serverHost';
import { useServerPending } from '../../hooks/useAuthServer';
import { ProviderIcon } from './ProviderIcon';
import { useSignInUnderWay } from './signInUnderWay';
import { SignOnAddress, usePageSignOn } from './usePageSignOn';

export type SSOProvider = { id: string; name: string; icon?: string | null };

/** More of them than this are their pictures alone, where that says who they are. */
const NAMED_AT_MOST = 2;

type WayProps = {
  name: string;
  icon?: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
};

const turning = <Spinner size="200" variant="Secondary" />;

function NamedWay({ name, icon, busy, disabled, onClick }: WayProps) {
  let before = icon && (
    <Avatar size="200" radii="300">
      <ProviderIcon src={icon} name={name} />
    </Avatar>
  );
  if (busy) before = turning;
  return (
    <Button
      type="button"
      variant="Secondary"
      fill="Soft"
      size="500"
      outlined
      style={{ width: '100%' }}
      // The picture has a name of its own, which would be read out as well.
      aria-label={`Continue with ${name}`}
      aria-busy={busy}
      disabled={disabled}
      onClick={onClick}
      before={before}
    >
      <Text size="B500" truncate>
        {`Continue with ${name}`}
      </Text>
    </Button>
  );
}

function PictureWay({ name, icon, busy, disabled, onClick }: WayProps & { icon: string }) {
  return (
    <Avatar
      as="button"
      type="button"
      size="300"
      radii="300"
      style={{ cursor: disabled ? undefined : 'pointer' }}
      aria-label={`Continue with ${name}`}
      aria-busy={busy}
      disabled={disabled}
      onClick={onClick}
    >
      {busy ? turning : <ProviderIcon src={icon} name={name} title={name} />}
    </Avatar>
  );
}

/** Why the press on a way in came to nothing. */
function NotStarted({ children, testId }: { children: string; testId?: string }) {
  return (
    <Text role="alert" size="T300" style={{ color: color.Critical.Main }} data-testid={testId}>
      {children}
    </Text>
  );
}

/** On a page of a Dirac server: what single sign-on, which is not done by the server, tells others. */
export function SsoFromThisDevice() {
  return (
    <Text size="T300" data-testid="sso-from-this-device">
      Single sign-on opens your homeserver&apos;s page in this browser, not through the Dirac
      server: your homeserver and the sign-in provider see this device&apos;s IP address while you
      sign in. Signing in with a password goes through the Dirac server only.
    </Text>
  );
}

type SSOLoginProps = {
  /** None where the homeserver names none: it asks on its own page. */
  providers?: SSOProvider[];
  /** Where a sign-on starts, by its ID; nothing if it may not start any more. */
  ssoUrl?: SignOnAddress;
  /** In a window beside the page, which stays. */
  popup?: boolean;
  /** Takes the place of `ssoUrl` where the backend does the sign-on. */
  onStart?: (providerId?: string) => void;
  iconUrl?: (mxc: string) => string | undefined;
  /** There is a form too, beside which many providers are their pictures alone. */
  saveScreenSpace?: boolean;
};

/** A button for each way of single sign-on that the homeserver has. */
export function SSOLogin({
  providers,
  ssoUrl,
  popup = false,
  onStart,
  iconUrl,
  saveScreenSpace = false,
}: SSOLoginProps) {
  const held = useServerPending();
  const { starting, blocked, failure, start } = usePageSignOn(ssoUrl, popup);
  const otherUnderWay = useSignInUnderWay(starting !== undefined);

  const press = (providerId?: string) => {
    if (held) return;
    if (onStart) onStart(providerId);
    else start(providerId);
  };
  const ways = (providers ?? [undefined]).map((provider) => ({
    key: provider?.id ?? '',
    name: provider?.name ?? 'SSO',
    icon: (provider?.icon && iconUrl?.(provider.icon)) || undefined,
    busy: starting !== undefined && starting.providerId === provider?.id,
    disabled: starting !== undefined || otherUnderWay,
    onClick: () => press(provider?.id),
  }));
  const picturesAlone =
    saveScreenSpace && ways.length > NAMED_AT_MOST && ways.every(({ icon }) => icon);

  return (
    <Box direction="Column" gap="400">
      {homeserverReachedThroughServer() && <SsoFromThisDevice />}
      {blocked && (
        <NotStarted testId="sso-window-blocked">
          The sign-in window could not open. Allow pop-up windows for this site, then try again.
        </NotStarted>
      )}
      {failure && <NotStarted>{failure}</NotStarted>}
      {picturesAlone ? (
        <Box gap="300" wrap="Wrap" justifyContent="Center">
          {ways.map(
            ({ key, icon, ...way }) => icon && <PictureWay key={key} icon={icon} {...way} />
          )}
        </Box>
      ) : (
        <Box direction="Column" gap="300">
          {ways.map(({ key, ...way }) => (
            <NamedWay key={key} {...way} />
          ))}
        </Box>
      )}
    </Box>
  );
}
