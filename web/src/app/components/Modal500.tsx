import React, { ReactNode } from 'react';
import { Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { DialogTrap } from './DialogTrap';

type Modal500Props = {
  requestClose: () => void;
  children: ReactNode;
};
export function Modal500({ requestClose, children }: Modal500Props) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={requestClose}>
          <Modal size="500" variant="Background">
            {children}
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
