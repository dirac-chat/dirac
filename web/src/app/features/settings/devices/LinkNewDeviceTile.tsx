import React, { useCallback, useState } from 'react';
import { Box, Button, Text } from 'folds';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { LinkNewDevice } from '../../qr-sign-in/LinkNewDevice';
import { useCanScan } from '../../verification/qr';
import { SequenceCardStyle } from '../styles.css';

/**
 * Signing in another device with a QR code. There only where the homeserver
 * offers it and this device holds the keys it would hand over.
 */
export function LinkNewDeviceTile({ verified }: { verified: boolean | undefined }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  const canScan = useCanScan();
  const [open, setOpen] = useState(false);
  const { data: support } = useKeptRead({
    view: [account, signIn ?? null, 'devices.linkSupport'],
    // A device that is verified now has the keys it had not before.
    revision: verified ?? null,
    read: useCallback(() => command('devices.linkSupport', {}), [command]),
  });
  if (!support || !(support.show || canScan)) return null;
  return (
    <Box direction="Column" gap="100" data-testid="link-new-device">
      <Text size="L400">New Device</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          stackActions={phone}
          title="Link a New Device"
          description="Sign in on another device with a QR code. It is verified at once."
          after={
            <Button
              size="300"
              radii="300"
              variant="Secondary"
              fill="Soft"
              onClick={() => setOpen(true)}
            >
              <Text size="B300">Link</Text>
            </Button>
          }
        />
      </SequenceCard>
      {open && <LinkNewDevice support={support} canScan={canScan} onClose={() => setOpen(false)} />}
    </Box>
  );
}
