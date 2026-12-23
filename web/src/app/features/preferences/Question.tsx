import React, { ReactNode } from 'react';
import { Box, Text } from 'folds';
import { RecoveryDialog } from '../recovery/RecoveryDialogs';
import { Act } from './controls';
import { Doing, Problem } from './useAct';

/**
 * Asks before something that cannot be taken back: what it does, and one
 * button that does it. A failure is said in it, and it stays.
 */
export function Question({
  title,
  act,
  tone = 'Critical',
  doing,
  disabled,
  onAct,
  onClose,
  children,
}: {
  title: string;
  /** What the button that does it says. */
  act: string;
  tone?: 'Primary' | 'Critical';
  doing: Doing;
  disabled?: boolean;
  onAct: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <RecoveryDialog title={title} onClose={onClose} testId="settings-question" tone={tone}>
      <Text as="div" size="T300">
        {children}
      </Text>
      <Problem>{doing.problem}</Problem>
      <Box gap="200" justifyContent="End" wrap="Wrap">
        <Act onClick={onClose}>Cancel</Act>
        <Act tone={tone} busy={doing.busy} disabled={disabled} onClick={onAct}>
          {act}
        </Act>
      </Box>
    </RecoveryDialog>
  );
}
