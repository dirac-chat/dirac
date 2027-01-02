import React, { ReactNode } from 'react';
import { Box, Text } from 'folds';
import { RecoveryDialog } from '../recovery/RecoveryDialogs';
import { MeantPresses } from '../../hooks/useMeantPress';
import { Act } from './controls';
import { Doing, Problem } from './useAct';

/**
 * Asks before something that cannot be taken back: what it does, and one
 * button that does it. A failure is said in it, and it stays; while it is
 * being done there is nothing left to cancel.
 */
export function Question({
  title,
  act,
  tone = 'Critical',
  doing,
  disabled,
  onAct,
  onClose,
  aboveClient,
  children,
}: {
  title: string;
  /** What the button that does it says. */
  act: string;
  tone?: 'Primary' | 'Critical';
  doing: Pick<Doing, 'busy' | 'problem'>;
  disabled?: boolean;
  onAct: () => void;
  onClose: () => void;
  /** It opens over something that is over the whole client itself. */
  aboveClient?: boolean;
  children: ReactNode;
}) {
  return (
    <RecoveryDialog
      title={title}
      onClose={doing.busy ? undefined : onClose}
      testId="settings-question"
      tone={tone}
      aboveClient={aboveClient}
    >
      <Text as="div" size="T300">
        {children}
      </Text>
      <Problem>{doing.problem}</Problem>
      <Box gap="200" justifyContent="End" wrap="Wrap">
        <Act disabled={doing.busy} onClick={onClose}>
          Cancel
        </Act>
        <MeantPresses opens>
          <Act tone={tone} busy={doing.busy} disabled={disabled} onClick={onAct}>
            {act}
          </Act>
        </MeantPresses>
      </Box>
    </RecoveryDialog>
  );
}
