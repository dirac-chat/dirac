import React, { useCallback } from 'react';
import { Chip, Icon, Icons, Spinner, Text } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAccount, useCommand, useStreamStatus, useStreamValue } from '../../../backend/hooks';
import { hasCamera } from '../../features/verification/qr';
import { vouchShown } from './vouch';

/**
 * Whether the account vouches for a user, and a way to verify them: the
 * verification dialog takes over once asked. It follows the identities as
 * they change: after a verification, and after either side resets its
 * identity.
 */
export function VerifyChip({ userId }: { userId: string }) {
  const account = useAccount();
  const command = useCommand();
  const state = useStreamValue('userVerification', { userId }, account);
  const status = useStreamStatus('userVerification', { userId }, account);
  const shown = vouchShown(state, status);

  const [askState, ask] = useAsyncCallback(
    useCallback(
      async () => command('verification.requestUser', { userId, canScan: await hasCamera() }),
      [command, userId]
    )
  );
  const asking = askState.status === AsyncStatus.Loading;

  if (!shown) return null;
  if (shown === 'verified') {
    return (
      <Chip
        variant="Success"
        radii="Pill"
        before={<Icon size="50" src={Icons.ShieldUser} />}
        data-testid="user-verified"
      >
        <Text size="B300">Verified</Text>
      </Chip>
    );
  }
  return (
    <Chip
      variant="Warning"
      radii="Pill"
      before={
        asking ? (
          <Spinner size="50" variant="Warning" fill="Soft" />
        ) : (
          <Icon size="50" src={Icons.ShieldUser} />
        )
      }
      disabled={asking}
      onClick={() => ask().catch(() => undefined)}
      data-testid="user-verify"
    >
      <Text size="B300">{askState.status === AsyncStatus.Error ? 'Verify Again' : 'Verify'}</Text>
    </Chip>
  );
}
