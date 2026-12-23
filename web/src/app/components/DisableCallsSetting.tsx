import React, { useState } from 'react';
import { Spinner } from 'folds';
import { SettingTile, SettingSwitch } from './setting-tile';
import { DesktopSettings, setCallsDisabled } from '../utils/desktop';

type DisableCallsSettingProps = {
  settings: DesktopSettings;
};

// Offered wherever the proxy can be configured: the proxy hides the IP from
// the homeserver, but Element Call's WebRTC traffic connects directly and can
// reveal it anyway — this is the reliable opt-out. Takes effect immediately:
// new calls are blocked and CallEmbedProvider tears down a running one. The
// switch value comes from the settings store, updated by the event the
// command emits.
export function DisableCallsSetting({ settings }: DisableCallsSettingProps) {
  const [updating, setUpdating] = useState(false);

  const handleChange = async (disabled: boolean) => {
    setUpdating(true);
    try {
      await setCallsDisabled(disabled);
    } catch (err) {
      console.error('failed to update the disable-calls setting:', err);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <SettingTile
      title="Disable Calls"
      description="Calls use WebRTC, which connects directly to call servers and participants and can reveal your IP address even when a proxy is active. Disable calls to rule this out."
      after={
        updating ? (
          <Spinner variant="Secondary" />
        ) : (
          <SettingSwitch variant="Primary" value={settings.callsDisabled} onChange={handleChange} />
        )
      }
    />
  );
}
