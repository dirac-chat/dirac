import React from 'react';
import { SettingsTab } from './SettingsTab';
import { DesktopUpdateTab, UpdateTab } from './UpdateTab';
import * as css from './RailTools.css';

/**
 * The top of the rail, above the first account and fixed while the accounts
 * scroll: Settings, and under it the update tile when the web client, or
 * the desktop app's updater, has a new version. Find a room is the bar
 * over the room list, and Message Search an entry of the Home and space
 * lists.
 */
export function RailTools() {
  return (
    <div className={css.Tools} data-testid="rail-tools">
      <SettingsTab />
      <UpdateTab />
      <DesktopUpdateTab />
      <div className={css.Line} role="separator" />
    </div>
  );
}
