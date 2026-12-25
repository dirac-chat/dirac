import React, { useState } from 'react';
import { Icons } from 'folds';
import type { QrLoginSupport } from '../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useSignIn,
} from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { deviceVerification } from '../../recovery/recoveryNeed';
import { LinkNewDevice } from '../../qr-sign-in/LinkNewDevice';
import { useCanScan } from '../../verification/qr';
import { Act } from '../controls';
import { Row } from '../rows';

/** Offered only where the homeserver takes a sign-in with a QR code. */
export function LinkDevice() {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const canScan = useCanScan();
  const verified = deviceVerification(useSessionVerification(account));
  const [linking, setLinking] = useState(false);
  const { data: support } = useKeptRead<QrLoginSupport | null>({
    view: [account, signIn ?? null, 'link-support'],
    revision: verified ?? null,
    enabled: verified !== undefined,
    read: () => command('devices.linkSupport', {}),
  });
  return (
    <>
      {support && (support.show || canScan) && (
        <Row s="linkDevice">
          <Act icon={Icons.Plus} onClick={() => setLinking(true)}>
            Link a new device
          </Act>
        </Row>
      )}
      {linking && support && (
        <LinkNewDevice support={support} canScan={canScan} onClose={() => setLinking(false)} />
      )}
    </>
  );
}
