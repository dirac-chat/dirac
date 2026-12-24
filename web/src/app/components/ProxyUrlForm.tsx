import React, { ChangeEventHandler, FormEventHandler, useState } from 'react';
import { Box, Button, Spinner, Text, color } from 'folds';
import { DesktopSettings, restartApp, setProxyUrl } from '../utils/desktop';
import { SettingInput } from './setting-tile';

export const PROXY_UNSUPPORTED_MESSAGE =
  'Proxy support is unavailable on this system. On macOS it requires macOS 14 or later.';

type ProxyUrlFormProps = {
  settings: DesktopSettings;
  restartMessage?: string;
};

// The proxy URL input + save + restart flow, shared between Desktop settings
// and the pre-auth control on the login screen. Callers should gate on
// settings.proxySupported themselves and explain what the proxy does.
// Validation lives in the Rust command (set_proxy_url); its error string is
// rendered as-is, so the accepted schemes can't drift between the layers.
// The settings prop updates via the desktop-settings-changed event the
// command emits, so there is no onSettings callback to thread through.
export function ProxyUrlForm({ settings, restartMessage }: ProxyUrlFormProps) {
  const [value, setValue] = useState(settings.proxyUrl ?? '');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const savedValue = settings.proxyUrl ?? '';
  const dirty = value.trim() !== savedValue;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    setValue(evt.currentTarget.value);
    setError(undefined);
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (saving || !dirty) return;

    setSaving(true);
    setError(undefined);
    setProxyUrl(value.trim() || null)
      .then((nextSettings) => {
        setValue(nextSettings.proxyUrl ?? '');
      })
      .catch((err) => {
        setError(typeof err === 'string' ? err : 'Failed to save the proxy setting.');
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="200">
      <Box gap="200">
        <Box grow="Yes" direction="Column">
          <SettingInput
            name="proxyUrlInput"
            aria-label="HTTP Proxy"
            placeholder="socks5h://127.0.0.1:9050"
            value={value}
            onChange={handleChange}
            variant="Secondary"
            radii="300"
            readOnly={saving}
          />
        </Box>
        <Button
          size="400"
          variant="Secondary"
          fill="Soft"
          outlined
          radii="300"
          type="submit"
          disabled={saving || !dirty}
        >
          {saving && <Spinner variant="Secondary" size="300" />}
          <Text size="B400">{value.trim() ? 'Save' : 'Remove'}</Text>
        </Button>
      </Box>
      {error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
      {settings.proxyUnread && !settings.proxyRestartRequired && (
        <Text size="T200" style={{ color: color.Warning.Main }}>
          Dirac could not read whether you use a proxy, so it is offline. Enter your proxy here. To
          connect without one, restart Dirac: it asks you again.
        </Text>
      )}
      {settings.proxyRestartRequired && (
        <Box alignItems="Center" gap="200">
          <Box grow="Yes" direction="Column">
            <Text size="T200">{restartMessage ?? 'Restart Dirac to apply the proxy change.'}</Text>
          </Box>
          <Button
            size="300"
            variant="Primary"
            fill="Solid"
            radii="300"
            type="button"
            onClick={() => restartApp()}
          >
            <Text size="B300">Restart Now</Text>
          </Button>
        </Box>
      )}
    </Box>
  );
}
