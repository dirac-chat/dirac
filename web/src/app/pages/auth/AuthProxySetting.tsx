import { appAnswers } from '../../host/ways';
import React, { useState } from 'react';
import { Box, Chip, Icon, Icons, Text, color, config } from 'folds';
import { SequenceCard } from '../../components/sequence-card';
import { ProxyUrlForm, PROXY_UNSUPPORTED_MESSAGE } from '../../components/ProxyUrlForm';
import { DisableCallsSetting } from '../../components/DisableCallsSetting';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';

// Pre-auth proxy configuration. The homeserver sees the client's IP on first
// contact, so a proxy that is only reachable from the post-login Desktop
// settings comes too late. Lives on the auth screens, collapsed behind a small
// chip so it doesn't clutter the login flow; desktop shell only.
export function AuthProxySetting() {
  const [expanded, setExpanded] = useState(false);
  const settings = useDesktopSettings();

  // The app's proxy, which its backend signs in through, from its window
  // and its browser tabs alike.
  if (!appAnswers() || !settings) return null;

  // Unsupported comes first: on an OS that can't proxy at all, a stale saved
  // URL must read as unavailable, not as a restart that can never help.
  let status = 'Off';
  if (!settings.proxySupported) status = 'Unavailable';
  else if (settings.proxyRestartRequired) status = 'Restart Required';
  else if (settings.proxyUnread) status = 'Unknown';
  else if (settings.activeProxyUrl) status = 'On';

  return (
    <Box direction="Column" gap="200">
      <Box>
        <Chip
          variant="Surface"
          radii="Pill"
          onClick={() => setExpanded(!expanded)}
          after={<Icon size="50" src={expanded ? Icons.ChevronTop : Icons.ChevronBottom} />}
        >
          <Text size="T200" priority="300">
            {`Proxy: ${status}`}
          </Text>
        </Chip>
      </Box>
      {expanded && (
        <SequenceCard
          variant="SurfaceVariant"
          direction="Column"
          gap="300"
          style={{ padding: config.space.S300 }}
        >
          {settings.proxySupported ? (
            <>
              <Text size="T200" priority="300">
                Route all Matrix traffic through an HTTP or SOCKS5 proxy to hide your IP address
                from the homeserver. Set it up and restart before signing in — the homeserver sees
                your address the moment the app connects.
              </Text>
              {settings.proxyRestartRequired && (
                <Text size="T200" style={{ color: color.Warning.Main }}>
                  The proxy is not active yet. Do not sign in until you restart.
                </Text>
              )}
              <ProxyUrlForm
                settings={settings}
                restartMessage="Restart Dirac to apply the proxy before signing in."
              />
            </>
          ) : (
            <Text size="T200" priority="300">
              {PROXY_UNSUPPORTED_MESSAGE}
            </Text>
          )}
          <DisableCallsSetting settings={settings} />
        </SequenceCard>
      )}
    </Box>
  );
}
