import React from 'react';
import { Icons } from 'folds';
import { useSetAtom } from 'jotai';
import { backendRuns } from '../../../host/ways';
import { useDesktopSettings } from '../../../hooks/useDesktopSettings';
import { useLaunchProxy } from '../../../hooks/useLaunchProxy';
import { usePWAInstallState } from '../../../hooks/usePWAInstall';
import { useSetting } from '../../../state/preferences';
import { pwaInstallAtom } from '../../../state/pwaInstall';
import { DesktopSettings, setCloseToTrayEnabled } from '../../../utils/desktop';
import { isMacOS } from '../../../utils/user-agent';
import { YourPreferences } from '../Kept';
import type { PageProps } from '../SettingsPlace';
import { Act, Pick, PlainValue } from '../controls';
import { usePlatform } from '../platform';
import { Row, Section, Toggle } from '../rows';
import { Problem, useAct } from '../useAct';
import { BrowserTabsSettings, SignOutRow } from './BrowserTabsSettings';
import { NetworkSettings } from './NetworkSettings';

/** Why the app cannot stay once its window is closed. */
const noTray = () =>
  isMacOS()
    ? 'Dirac has no icon in the menu bar now, so closing the window quits.'
    : 'This system shows no tray, so closing the window quits.';

function WindowSettings({ app }: { app: DesktopSettings }) {
  const tray = useAct();
  return (
    <Section title="Window">
      <Toggle
        s="tray"
        note={app.traySupported ? undefined : noTray()}
        value={app.traySupported && app.closeToTrayEnabled}
        disabled={!app.traySupported || tray.busy}
        onChange={(keep) => tray.run(() => setCloseToTrayEnabled(keep))}
        under={tray.problem && <Problem>{tray.problem}</Problem>}
      />
    </Section>
  );
}

/** What the desktop app itself keeps, for its window and its browser tabs. */
function DesktopSections() {
  const app = useDesktopSettings();
  const read = useLaunchProxy();
  if (!app) {
    if (read.state !== 'failed') return null;
    return (
      <Section title="Window">
        <Row title="Dirac could not read its own settings">
          <Act icon={Icons.Reload} onClick={read.retry}>
            Try again
          </Act>
        </Row>
      </Section>
    );
  }
  return (
    <>
      <WindowSettings app={app} />
      <BrowserTabsSettings />
      <NetworkSettings app={app} />
    </>
  );
}

function InstallSection() {
  const install = usePWAInstallState();
  const setInstall = useSetAtom(pwaInstallAtom);
  if (!install) return null;
  const ask = async () => {
    const { outcome } = await install.deferredPrompt.prompt();
    if (outcome === 'accepted') setInstall(undefined);
  };
  return (
    <Section title="Install">
      <Row s="install">
        <Act
          icon={Icons.Download}
          label="Install Dirac"
          onClick={() => ask().catch(() => undefined)}
        >
          Install
        </Act>
      </Row>
    </Section>
  );
}

function ServerSection() {
  return (
    <Section title="Dirac server">
      <SignOutRow s="signOutServer" act="Sign out" />
    </Section>
  );
}

function DownloadSettings() {
  const desktop = usePlatform() === 'desktop';
  // Where the choice is not Dirac's.
  let decides = backendRuns() === 'server' ? 'As your browser does' : undefined;
  if (!decides && isMacOS()) decides = 'Always';
  const [place, setPlace] = useSetting('downloadPlace');
  const ask = place === 'ask';
  const [names, setNames] = useSetting('downloadNames');
  return (
    <Section title="Downloads">
      {desktop && decides && (
        <Row s="askWhere">
          <PlainValue>{decides}</PlainValue>
        </Row>
      )}
      {desktop && !decides && (
        <Toggle
          s="askWhere"
          value={ask}
          onChange={(asks) => setPlace(asks ? 'ask' : 'default')}
          note={ask ? undefined : 'They go to your downloads folder.'}
        />
      )}
      <Row s="uniqueNames">
        <Pick
          label="Add a short code to file names"
          value={names}
          options={[
            { value: 'all', label: 'Every file' },
            { value: 'generic', label: 'Nameless files', note: 'image.png, video.mp4 and such' },
            { value: 'off', label: 'Never' },
          ]}
          onChange={setNames}
        />
      </Row>
    </Section>
  );
}

/** What goes by this device's app: its window, its network, where it saves. */
export function AppPage({ accounts }: PageProps) {
  const platform = usePlatform();
  return (
    <>
      <YourPreferences accounts={accounts} />
      {platform === 'web' && <InstallSection />}
      {platform === 'server' && <ServerSection />}
      {platform === 'desktop' && <DesktopSections />}
      {platform !== 'android' && <DownloadSettings />}
    </>
  );
}
