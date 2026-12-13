import React, { useEffect, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Overlay,
  OverlayBackdrop,
  Scroll,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { stopPropagation } from '../../../utils/keyboard';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile, SettingSwitch } from '../../../components/setting-tile';
import { SettingsPageContent, SequenceCardStyle } from '../styles.css';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  BrowserTabsStatus,
  DesktopSettings,
  followBrowserTabs,
  openInBrowser,
  setBrowserTabsEnabled,
  setCloseToTrayEnabled,
  turnOnBrowserHttps,
} from '../../../utils/desktop';
import { ProxyUrlForm, PROXY_UNSUPPORTED_MESSAGE } from '../../../components/ProxyUrlForm';
import { DisableCallsSetting } from '../../../components/DisableCallsSetting';
import { systemName } from '../../../utils/user-agent';
import { useDesktopSettings } from '../../../hooks/useDesktopSettings';

type ProxySettingProps = {
  settings: DesktopSettings;
};

function ProxySetting({ settings }: ProxySettingProps) {
  if (!settings.proxySupported) {
    return <SettingTile title="HTTP Proxy" description={PROXY_UNSUPPORTED_MESSAGE} />;
  }

  return (
    <SettingTile
      title="HTTP Proxy"
      description="Route all Matrix traffic through an HTTP or SOCKS5 proxy to hide your IP address from your homeserver. The proxy operator can see your IP and which homeserver you connect to. Calls use WebRTC and may still reveal your IP."
    >
      <ProxyUrlForm settings={settings} />
    </SettingTile>
  );
}

/**
 * Asks before Sign Out Browser Tabs: every browser is signed out, and Dirac
 * stops listening for them until Open in Browser is used again.
 */
function SignOutBrowserTabsPrompt({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface" data-testid="sign-out-browser-tabs">
            <Header
              style={{
                padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
                borderBottomWidth: config.borderWidth.B300,
              }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">Sign Out Browser Tabs</Text>
              </Box>
              <IconButton size="300" onClick={onCancel} radii="300" aria-label="Cancel">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              <Text priority="400">
                Every browser using Dirac on this computer is signed out, and Dirac stops listening
                for them. Your accounts stay signed in here. Open in Browser starts them again.
              </Text>
              <Button variant="Critical" onClick={onConfirm}>
                <Text size="B400">Sign Out</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * The app in browser tabs: Open in Browser, and once browser tabs have been
 * opened, that they are on, with the way to end them.
 */
function BrowserTabsSetting() {
  const [status, setStatus] = useState<BrowserTabsStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [asking, setAsking] = useState(false);

  useEffect(() => followBrowserTabs(setStatus), []);

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const problem = error ?? status?.problem ?? undefined;
  const problemText = problem && <span style={{ color: color.Critical.Main }}>{problem}</span>;

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Browser</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Open in Browser"
          description={
            <>
              Use Dirac in tabs of your web browser beside this window, with the same accounts. Also
              in the tray menu.
              {!status?.enabled && problemText && <> {problemText}</>}
            </>
          }
          after={
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              disabled={busy}
              onClick={() => act(() => openInBrowser())}
            >
              <Text size="B300">Open in Browser</Text>
            </Button>
          }
        />
      </SequenceCard>
      {status?.enabled && (
        <SequenceCard
          className={SequenceCardStyle}
          variant="SurfaceVariant"
          direction="Column"
          gap="400"
          data-testid="browser-tabs-on"
        >
          <SettingTile
            title="Browser tabs are on"
            description={
              <>
                Only this computer can connect, on port {status.port}, and open tabs reconnect by
                themselves after Dirac restarts.
                {problemText && <> {problemText}</>}
              </>
            }
            after={
              <Button
                size="300"
                variant="Critical"
                fill="Soft"
                outlined
                radii="300"
                disabled={busy}
                onClick={() => setAsking(true)}
              >
                <Text size="B300">Sign Out Browser Tabs</Text>
              </Button>
            }
          />
          {status.https !== 'never' && (
            <SettingTile
              title="HTTPS"
              description={
                status.https === 'on'
                  ? 'Tabs use HTTPS, with a certificate Dirac made for this computer alone. A browser that does not accept it yet stays on HTTP, and moves over by itself once it does.'
                  : `Tabs use HTTP, over which a browser loads only six things at once. HTTPS has no such limit. ${
                      status.https === 'off'
                        ? 'It needs this system to trust a certificate that Dirac makes for this computer alone.'
                        : `${systemName()} asks you to trust a certificate that Dirac makes for this computer alone.`
                    }`
              }
              after={
                status.https !== 'on' && (
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    outlined
                    radii="300"
                    disabled={busy}
                    onClick={() => act(turnOnBrowserHttps)}
                  >
                    <Text size="B300">Use HTTPS</Text>
                  </Button>
                )
              }
            />
          )}
        </SequenceCard>
      )}
      {asking && (
        <SignOutBrowserTabsPrompt
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            act(() => setBrowserTabsEnabled(false));
          }}
        />
      )}
    </Box>
  );
}

type DesktopProps = {
  requestClose: () => void;
};

export function Desktop({ requestClose }: DesktopProps) {
  const settings = useDesktopSettings();
  const [updating, setUpdating] = useState(false);
  const [confirmExternalLinks, setConfirmExternalLinks] = useSetting(
    settingsAtom,
    'confirmExternalLinks'
  );
  const [downloadSaveMode, setDownloadSaveMode] = useSetting(settingsAtom, 'downloadSaveMode');

  const handleCloseToTrayChange = async (enabled: boolean) => {
    setUpdating(true);

    try {
      // The UI updates via the settings-changed event the command emits.
      await setCloseToTrayEnabled(enabled);
    } catch (err) {
      console.error('failed to update the close-to-tray setting:', err);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Desktop
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <Box direction="Column" gap="100">
                <Text size="L400">Tray</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Close to Tray"
                    description="When enabled, closing the window keeps Dirac running in the tray. Disable this to quit when the window is closed."
                    after={
                      settings ? (
                        <SettingSwitch
                          disabled={updating || !settings.traySupported}
                          variant="Primary"
                          value={settings.traySupported && settings.closeToTrayEnabled}
                          onChange={handleCloseToTrayChange}
                        />
                      ) : (
                        <Spinner variant="Secondary" />
                      )
                    }
                  />
                </SequenceCard>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    description={
                      settings?.traySupported
                        ? 'The tray icon is available so you can show, hide, or quit Dirac from the tray menu.'
                        : 'Tray support is unavailable in this session, so closing the window will quit Dirac.'
                    }
                  />
                </SequenceCard>
              </Box>
              <BrowserTabsSetting />
              <Box direction="Column" gap="100">
                <Text size="L400">Links</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Warn Before Opening Links"
                    description="Show a confirmation dialog before Dirac opens an external link in your browser. Users can also disable this from the prompt itself."
                    after={
                      <SettingSwitch
                        variant="Primary"
                        value={confirmExternalLinks}
                        onChange={setConfirmExternalLinks}
                      />
                    }
                  />
                </SequenceCard>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="L400">Network</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  {settings ? (
                    <ProxySetting settings={settings} />
                  ) : (
                    <SettingTile title="HTTP Proxy" after={<Spinner variant="Secondary" />} />
                  )}
                </SequenceCard>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  {settings ? (
                    <DisableCallsSetting settings={settings} />
                  ) : (
                    <SettingTile title="Disable Calls" after={<Spinner variant="Secondary" />} />
                  )}
                </SequenceCard>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="L400">Downloads</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Ask Where to Save"
                    description="Show a Save As dialog for each download so you can choose the location. Turn off to save silently to your default downloads folder."
                    after={
                      <SettingSwitch
                        variant="Primary"
                        value={downloadSaveMode === 'ask'}
                        onChange={(value) => setDownloadSaveMode(value ? 'ask' : 'default')}
                      />
                    }
                  />
                </SequenceCard>
              </Box>
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
