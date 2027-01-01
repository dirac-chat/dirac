import React from 'react';
import { Box, Button, Dialog, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { DialogTrap } from './DialogTrap';
import type { RestartLoses } from '../state/updateCarry';
import { ACT, MeantPresses } from '../hooks/useMeantPress';
import { DIALOG_START } from '../utils/dialogFocus';

const QUESTIONS: Record<RestartLoses, string> = {
  files:
    'If you restart, Dirac will keep what you typed, but you’ll need to attach or share unsent files again.',
  messages:
    'Dirac can’t tell whether your pending messages went through. If you restart, you may lose those messages and their attachments.',
  both: 'Dirac can’t tell whether your pending messages went through. If you restart, you may lose those messages and their attachments. You’ll also need to attach or share the files in your drafts again.',
};

type RestartQuestionProps = { loses: RestartLoses; answer: (goOn: boolean) => void };

/** Asked after a press on Restart that may lose something. */
export function RestartQuestion({ loses, answer }: RestartQuestionProps) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={() => answer(false)}>
          <Dialog
            role="alertdialog"
            aria-modal
            aria-label={QUESTIONS[loses]}
            variant="Surface"
            data-testid="restart-question"
          >
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              <Text size="T300">{QUESTIONS[loses]}</Text>
              <Box gap="200" justifyContent="End" wrap="Wrap">
                <Button
                  {...DIALOG_START}
                  variant="Secondary"
                  fill="Soft"
                  onClick={() => answer(false)}
                >
                  <Text size="B400">Keep waiting</Text>
                </Button>
                {/* It is asked once the backend was, a while after the press on Restart. */}
                <MeantPresses comes offered={loses}>
                  <Button variant="Critical" onClick={() => answer(true)} {...ACT}>
                    <Text size="B400">Restart anyway</Text>
                  </Button>
                </MeantPresses>
              </Box>
            </Box>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
