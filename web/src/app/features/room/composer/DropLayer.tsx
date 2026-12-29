import React from 'react';
import { Box, Dialog, Icon, Icons, Overlay, OverlayBackdrop, Text } from 'folds';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { nameInWords } from '../../../utils/nameInWords';
import * as css from './composer.css';

/** Says that files can be dropped here, over everything and in nothing's way. */
export function DropLayer({ open, roomName }: { open: boolean; roomName: string }) {
  return (
    <Overlay open={open} className={css.Untouchable} backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <Dialog className={css.DropHint} variant="Primary">
          <Box direction="Column" justifyContent="Center" alignItems="Center" gap="500">
            <Icon size="600" src={Icons.File} />
            <Text size="H4" align="Center">
              {`Drop Files in "${roomName ? nameInWords(roomName) : 'Room'}"`}
            </Text>
            <Text align="Center">Drop files here or select files from your device.</Text>
          </Box>
        </Dialog>
      </OverlayCenter>
    </Overlay>
  );
}
