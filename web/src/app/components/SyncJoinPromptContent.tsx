import React, { useCallback, useEffect } from 'react';
import { Box, Button, Icon, Icons, Spinner, Text, color, config } from 'folds';

import { SyncController } from '../state/accountDataMirror';
import { SyncPromptCopy } from '../state/syncAcrossDevices';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';

type SyncJoinPromptContentProps = {
  controller: SyncController;
  copy: SyncPromptCopy;
  /**
   * Sentence placed ahead of the body. Used by the startup prompt, which has
   * to say why it is asking at all; the settings tile omits it because the
   * user just tapped the switch.
   */
  lead?: string;
  onDone: () => void;
};

/**
 * The body of the "turning sync on" prompt, shared by the settings tile and
 * the startup join prompt so the two can never drift.
 *
 * The account-wins answer is the primary button on the right: a device with
 * sync off is an exception to "every device shares this", and turning sync on
 * removes the exception. The other answer rewrites the account from this
 * device, so it is the one that needs the network — it spins, and on failure
 * says so inline and leaves the prompt open with the switch untouched.
 */
export function SyncJoinPromptContent({
  controller,
  copy,
  lead,
  onDone,
}: SyncJoinPromptContentProps) {
  // Read live: a remote update while the prompt is open changes the numbers,
  // and the answer applies to whatever remote is at the moment of the tap.
  const counts = controller.counts();

  const [joinState, join] = useAsyncCallback<undefined, unknown, ['remote' | 'local']>(
    useCallback(
      async (keep: 'remote' | 'local') => {
        await controller.join(keep);
      },
      [controller]
    )
  );
  const joining = joinState.status === AsyncStatus.Loading;

  const handleJoin = (keep: 'remote' | 'local') => {
    if (joining) return;
    // The state already carries the error; the rejection has no other consumer.
    // Offline is a designed outcome of `join('local')`, not an exception.
    join(keep).catch(() => undefined);
  };

  useEffect(() => {
    if (joinState.status === AsyncStatus.Success) onDone();
  }, [joinState, onDone]);

  return (
    <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
      <Box gap="200" alignItems="Center">
        <Icon src={Icons.Monitor} size="400" />
        <Text size="H4">{copy.joinTitle}</Text>
      </Box>
      <Box direction="Column" gap="200">
        <Text size="T300" priority="300">
          {lead ? `${lead} ` : ''}
          {copy.joinBody(counts)}
        </Text>
        <Text size="T200" priority="400">
          {`“${copy.keepLocalLabel}” ${copy.keepLocalNote}`}
        </Text>
        {joinState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            Couldn’t reach your homeserver.
          </Text>
        )}
      </Box>
      <Box gap="200" justifyContent="End">
        <Button
          variant="Secondary"
          fill="Soft"
          radii="300"
          onClick={() => handleJoin('local')}
          aria-disabled={joining}
          before={joining ? <Spinner size="200" variant="Secondary" fill="Soft" /> : undefined}
        >
          <Text size="B400">{copy.keepLocalLabel}</Text>
        </Button>
        <Button
          variant="Primary"
          radii="300"
          onClick={() => handleJoin('remote')}
          aria-disabled={joining}
        >
          <Text size="B400">{copy.useRemoteLabel}</Text>
        </Button>
      </Box>
    </Box>
  );
}
