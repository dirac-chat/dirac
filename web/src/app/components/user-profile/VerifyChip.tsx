import React, { useCallback, useEffect } from 'react';
import { Chip, Icon, Icons, Spinner, Text } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { UserVerification } from '../../../backend/protocol.gen';
import { hasCamera } from '../../features/verification/qr';

/**
 * Whether the account vouches for a user, and a way to verify them: the
 * verification dialog takes over once asked.
 */
export function VerifyChip({ userId }: { userId: string }) {
  const account = useAccount();
  const command = useCommand();
  const verification = useStreamValue('verification', {}, account) ?? undefined;

  const [state, load] = useAsyncCallback<UserVerification, unknown, []>(
    useCallback(() => command('user.verification', { userId }), [command, userId])
  );
  // Read again when a verification with this user is done.
  const doneWithUser =
    verification?.otherUserId === userId && verification.phase === 'done'
      ? verification.flowId
      : undefined;
  useEffect(() => {
    load().catch(() => undefined);
  }, [load, doneWithUser]);

  const [askState, ask] = useAsyncCallback(
    useCallback(
      async () => command('verification.requestUser', { userId, canScan: await hasCamera() }),
      [command, userId]
    )
  );
  const asking = askState.status === AsyncStatus.Loading;

  if (state.status !== AsyncStatus.Success || !state.data.hasIdentity) return null;
  if (state.data.verified) {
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
