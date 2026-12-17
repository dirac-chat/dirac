import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Icon, Icons, Spinner, Text } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { reloadIntoUpdate, useBackendGone, useWebUpdateAvailable } from '../../../state/webUpdate';
import { reloadStage, subscribeReloading } from '../../../state/updateCarry';
import { nativeHostAvailable } from '../../../../backend/tauriTransport';
import * as css from './UpdateTab.css';
import * as tools from './RailTools.css';
import { UpdateTabState, updateTabWords } from './updateTabWords';

/**
 * The update tile at the top of the rail, under Settings: it appears once
 * a newer version of the web client is deployed, and a click reloads every tab of the app into it, keeping the open room, the search,
 * what was typed or attached, an edit and the reading position. The desktop
 * and Android apps never show it: they update through their own updaters.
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
  // The apps never check the site for builds; this says so here too.
  if (!update || nativeHostAvailable()) return null;

  const failed = backendGone ? 'backend' : update.reloadRequired;
  const urgent = !!failed || update.assetsAvailable === false;
  const reloading = !!stage;
  const state: UpdateTabState = stage || (urgent ? 'urgent' : 'available');
  const { title, detail } = updateTabWords(state, update, __APP_VERSION__, failed, now);

  return (
    <SidebarItem
      as="button"
      type="button"
      data-testid="update-tab"
      data-state={state}
      aria-label={`${title}. ${detail}`}
      aria-busy={reloading || undefined}
      aria-disabled={reloading || undefined}
      onClick={reloadIntoUpdate}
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
            className={`${tools.Tile} ${state === 'urgent' ? css.UpdateUrgentAvatar : tools.Quiet}`}
          >
            {reloading ? (
              <Spinner variant="Success" fill="Solid" size="300" />
            ) : (
              <Icon
                className={state === 'urgent' ? undefined : css.UpdateGlyph}
                src={Icons.Download}
                size="200"
                filled={state === 'urgent'}
              />
            )}
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
