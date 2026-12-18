import { backendRuns } from '../../../host/ways';
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Icon, Icons, Spinner, Text } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { reloadIntoUpdate, useBackendGone, useWebUpdateAvailable } from '../../../state/webUpdate';
import { reloadStage, subscribeReloading } from '../../../state/updateCarry';
import { UpdatesItem, chooseUpdates, followUpdates } from '../../../utils/desktop';
import * as css from './UpdateTab.css';
import * as tools from './RailTools.css';
import { UpdateTileProps, desktopUpdateTile, updateTabWords } from './updateTabWords';

/** The tile under Settings at the top of the rail, for either kind of update. */
export function UpdateTile({ state, title, detail, busy, urgent, onClick }: UpdateTileProps) {
  return (
    <SidebarItem
      as="button"
      type="button"
      data-testid="update-tab"
      data-state={state}
      aria-label={`${title}. ${detail}`}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={onClick}
    >
      <SidebarItemTooltip
        tooltip={
          <>
            {title}
            <Text as="span" size="T200" className={css.UpdateTooltipDetail}>
              {detail}
            </Text>
          </>
        }
      >
        {(triggerRef) => (
          <SidebarAvatar
            ref={triggerRef}
            outlined
            className={`${tools.Tile} ${urgent ? css.UpdateUrgentAvatar : tools.Quiet}`}
          >
            {busy ? (
              <Spinner variant="Success" fill="Solid" size="300" />
            ) : (
              <Icon
                className={urgent ? undefined : css.UpdateGlyph}
                src={Icons.Download}
                size="200"
                filled={urgent}
              />
            )}
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}

/**
 * The web client's update: the tile appears once a newer version is
 * deployed, and a click reloads every tab of the app into it, keeping the
 * open room, the search, what was typed or attached, an edit and the
 * reading position. The desktop and Android apps never show it: they update
 * through their own updaters.
 */
export function UpdateTab() {
  const update = useWebUpdateAvailable();
  const backendGone = useBackendGone();
  const stage = useSyncExternalStore(subscribeReloading, reloadStage);
  // A build of the same version is named by its age, which goes on growing.
  const [now, setNow] = useState(Date.now);
  const shown = !!update;
  useEffect(() => {
    if (!shown) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [shown]);
  // The apps never check the site for builds: what they show comes with
  // them, and they update themselves. A page from a site does.
  if (!update || backendRuns() === 'app') return null;

  const failed = backendGone ? 'backend' : update.reloadRequired;
  const urgent = !!failed || update.assetsAvailable === false;
  const reloading = !!stage;
  const state = stage || (urgent ? 'urgent' : 'available');
  const { title, detail } = updateTabWords(state, update, __APP_VERSION__, failed, now);

  return (
    <UpdateTile
      state={state}
      title={title}
      detail={detail}
      busy={reloading}
      urgent={state === 'urgent'}
      onClick={reloadIntoUpdate}
    />
  );
}

const chooseDesktopUpdate = () => {
  chooseUpdates().catch(() => undefined);
};

/**
 * The desktop app's update (Windows, macOS, Linux): the tile shows while its
 * updater knows of a version the app does not run yet, and a click does what
 * the tray's item does then ("Install Update…" or "Restart to Update"). Nothing in browser tabs or on Android,
 * where `followUpdates` hears nothing.
 */
export function DesktopUpdateTab() {
  const [item, setItem] = useState<UpdatesItem>();
  useEffect(() => followUpdates(setItem), []);
  const tile = desktopUpdateTile(item, chooseDesktopUpdate);
  return tile && <UpdateTile {...tile} />;
}
