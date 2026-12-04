import { Avatar, AvatarImage, Box, Button, Text } from 'folds';
import React from 'react';
import { noteSsoDeparture } from './authHistory';

export type SSOProvider = {
  id: string;
  name: string;
  icon?: string | null;
};

type SSOLoginProps = {
  providers?: SSOProvider[];
  /** The address that starts single sign-on, with the provider when one is named. */
  ssoUrl?: (attempt: string, providerId?: string) => string | Promise<string>;
  /**
   * Starts single sign-on some other way than by leaving the page, such as
   * in the system's browser. Takes the place of `ssoUrl`.
   */
  onStart?: (providerId?: string) => void;
  /** An address the provider's icon loads from, if it has one. */
  iconUrl?: (mxc: string) => string | undefined;
  saveScreenSpace?: boolean;
};
export function SSOLogin({ providers, ssoUrl, onStart, iconUrl, saveScreenSpace }: SSOLoginProps) {
  const open = async (providerId?: string) => {
    if (onStart) {
      onStart(providerId);
      return;
    }
    if (ssoUrl) {
      const attempt = crypto.getRandomValues(new Uint32Array(4)).join('-');
      const url = await ssoUrl(attempt, providerId);
      noteSsoDeparture(attempt);
      window.location.assign(url);
    }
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
    <Box justifyContent="Center" gap="600" wrap="Wrap">
      {providers ? (
        providers.map((provider) => {
          const { id, name } = provider;
          const icon = icons.get(id);

          const buttonTitle = `Continue with ${name}`;

          if (renderAsIcons) {
            return (
              <Avatar
                style={{ cursor: 'pointer' }}
                key={id}
                as="button"
                onClick={() => open(id)}
                aria-label={buttonTitle}
                size="300"
                radii="300"
              >
                <AvatarImage src={icon!} alt={name} title={buttonTitle} />
              </Avatar>
            );
          }

          return (
            <Button
              style={{ width: '100%' }}
              key={id}
              onClick={() => open(id)}
              size="500"
              variant="Secondary"
              fill="Soft"
              outlined
              before={
                icon && (
                  <Avatar size="200" radii="300">
                    <AvatarImage src={icon} alt={name} />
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
  );
}
