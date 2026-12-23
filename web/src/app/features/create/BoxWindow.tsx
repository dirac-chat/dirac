import React, { ReactNode, useRef } from 'react';
import classNames from 'classnames';
import { Overlay, OverlayBackdrop } from 'folds';
import { DialogTrap } from '../../components/DialogTrap';
import { OverlayCenter } from '../../components/OverlayCenter';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { escapeCloses } from './heldEscape';
import * as css from './create.css';

type BoxWindowProps = {
  label: string;
  /** Its name in the history, for Back. */
  scope: string;
  /** A press beside it closes it: only while nothing would be lost by it. */
  closesBeside?: boolean;
  className?: string;
  /** Where the focus starts, on touch too; without it, as in every dialog. */
  startAt?: () => HTMLElement | null | undefined;
  onClose: () => void;
  children: ReactNode;
};

/** A box over the page, in a window with room for one; what is beside it is out of reach. */
export function BoxWindow({
  label,
  scope,
  closesBeside = false,
  className,
  startAt,
  onClose,
  children,
}: BoxWindowProps) {
  // The trap keeps the options it is made with.
  const latest = useRef({ closesBeside, onClose });
  latest.current = { closesBeside, onClose };
  useModalHistoryClose(scope, onClose);
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          focusTrapOptions={{
            ...(startAt && { initialFocus: () => startAt() ?? false }),
            // Closing is the box's own to do: it also goes away when a window
            // made narrow shows it as a page.
            clickOutsideDeactivates: () => {
              if (latest.current.closesBeside) latest.current.onClose();
              return false;
            },
            escapeDeactivates: (evt) => {
              if (escapeCloses(evt)) latest.current.onClose();
              return false;
            },
          }}
        >
          <div
            className={classNames(css.Frame, className)}
            role="dialog"
            aria-modal
            aria-label={label}
          >
            {children}
          </div>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
