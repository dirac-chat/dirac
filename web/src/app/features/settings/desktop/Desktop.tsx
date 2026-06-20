import React, { useEffect, useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Spinner, Switch, Text } from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { SettingsPageContent, SequenceCardStyle } from '../styles.css';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  DesktopSettings,
  getDesktopSettings,
  listenDesktopSettings,
  setCloseToTrayEnabled,
} from '../../../utils/desktop';

type DesktopProps = {
  requestClose: () => void;
};

export function Desktop({ requestClose }: DesktopProps) {
  const [settings, setSettings] = useState<DesktopSettings>();
  const [updating, setUpdating] = useState(false);
  const [confirmExternalLinks, setConfirmExternalLinks] = useSetting(
    settingsAtom,
    'confirmExternalLinks'
  );
  const [downloadSaveMode, setDownloadSaveMode] = useSetting(settingsAtom, 'downloadSaveMode');
  const requestVersionRef = useRef(0);

  useEffect(() => {
    let mounted = true;
    const fetchVersion = requestVersionRef.current + 1;
    requestVersionRef.current = fetchVersion;

    getDesktopSettings()
      .then((nextSettings) => {
        if (mounted && requestVersionRef.current === fetchVersion) {
          setSettings(nextSettings);
        }
      })
      .catch(() => undefined);

    let unlisten: (() => void) | undefined;
    listenDesktopSettings((nextSettings) => {
      requestVersionRef.current += 1;
      if (mounted) setSettings(nextSettings);
    })
      .then((dispose) => {
        if (mounted) {
          unlisten = dispose;
          return;
        }
        dispose();
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const handleCloseToTrayChange = async (enabled: boolean) => {
    const updateVersion = requestVersionRef.current + 1;
    requestVersionRef.current = updateVersion;
    setUpdating(true);

    try {
      const nextSettings = await setCloseToTrayEnabled(enabled);
      if (requestVersionRef.current === updateVersion) {
        setSettings(nextSettings);
      }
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
            <IconButton onClick={requestClose} variant="Surface">
              <Icon src={Icons.Cross} />
            </IconButton>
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
