import React from 'react';
import { Box, Button, Dialog, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { DialogTrap } from './DialogTrap';
import { DIALOG_START } from '../utils/dialogFocus';

const QUESTION =
  'If you restart, Dirac will keep what you typed, but you’ll need to attach or share unsent files again.';

/** Asked after a press on Restart when the files not yet sent cannot be kept across it. */
export function RestartWithoutFiles({ answer }: { answer: (goOn: boolean) => void }) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={() => answer(false)}>
          <Dialog
            role="alertdialog"
            aria-modal
            aria-label={QUESTION}
            variant="Surface"
            data-testid="restart-without-files"
          >
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              <Text size="T300">{QUESTION}</Text>
              <Box gap="200" justifyContent="End" wrap="Wrap">
                <Button
                  {...DIALOG_START}
                  variant="Secondary"
                  fill="Soft"
                  onClick={() => answer(false)}
                >
                  <Text size="B400">Keep waiting</Text>
                </Button>
                <Button variant="Critical" onClick={() => answer(true)}>
                  <Text size="B400">Restart anyway</Text>
                </Button>
              </Box>
            </Box>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
