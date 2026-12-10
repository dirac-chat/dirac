import React, { useEffect, useState } from 'react';
import { Box, Button, Scroll, Spinner, Switch, Text, color } from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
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
} from '../../../utils/desktop';
import { ProxyUrlForm, PROXY_UNSUPPORTED_MESSAGE } from '../../../components/ProxyUrlForm';
import { DisableCallsSetting } from '../../../components/DisableCallsSetting';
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
 * The app in browser tabs: Open in Browser, and whether Dirac listens for
 * those tabs whenever it runs (turning it off signs every browser out).
 */
function BrowserTabsSetting() {
  const [status, setStatus] = useState<BrowserTabsStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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
  const listening = status?.enabled
    ? `Dirac listens for them on this computer only (port ${status.port}) whenever it runs, so open tabs connect again by themselves after Dirac restarts. Turning this off signs every browser out.`
    : 'Off: nothing listens. Open in Browser turns it on.';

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
          description="Use Dirac in tabs of your web browser beside this window, with the same accounts. Also in the tray menu."
          after={
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              disabled={busy}
              onClick={() => act(openInBrowser)}
            >
              <Text size="B300">Open in Browser</Text>
            </Button>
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
          title="Browser Tabs"
          description={
            <>
              {listening}
              {problem && (
                <>
                  {' '}
                  <span style={{ color: color.Critical.Main }}>{problem}</span>
                </>
              )}
            </>
          }
          after={
            status ? (
              <Switch
                disabled={busy}
                variant="Primary"
                value={status.enabled}
                onChange={(enabled: boolean) => act(() => setBrowserTabsEnabled(enabled))}
              />
            ) : (
              <Spinner variant="Secondary" />
            )
          }
        />
      </SequenceCard>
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
                        <Switch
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
                      <Switch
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
                      <Switch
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
