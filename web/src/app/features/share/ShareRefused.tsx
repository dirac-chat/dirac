import React from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Dialog, Header, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { OverlayCenter } from '../../components/OverlayCenter';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { stopPropagation } from '../../utils/keyboard';
import type { RefusedItem } from '../../utils/shareTarget';

type ShareRefusedProps = {
  items: RefusedItem[];
  onClose: () => void;
};

/** The reason as a sentence of its own. */
const sentence = (reason: string): string => {
  const text = reason.trim();
  if (!text) return '';
  const capitalized = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
};

/**
 * Names every file of a share that was not taken, with the reason, before the
 * room picker opens for the rest, or instead of it when nothing is left.
 */
export function ShareRefused({ items, onClose }: ShareRefusedProps) {
  useModalHistoryClose('share-refused', onClose);
  const title =
    items.length === 1 ? 'A file was not shared' : `${items.length} files were not shared`;
  return (
    <Overlay open backdrop={<OverlayBackdrop />} onClick={onClose}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onClose,
            // A system Back swipe can begin with a touch on the backdrop.
            // Dismiss on the click, after the gesture has completed.
            allowOutsideClick: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog
            variant="Surface"
            data-testid="share-refused"
            onClick={(event) => event.stopPropagation()}
          >
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">{title}</Text>
              </Box>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Box as="ul" direction="Column" gap="200" style={{ margin: 0, padding: 0 }}>
                {items.map((item, index) => (
                  <Box
                    as="li"
                    // eslint-disable-next-line react/no-array-index-key
                    key={index}
                    direction="Column"
                    data-testid="share-refused-item"
                    style={{ listStyle: 'none' }}
                  >
                    <Text size="T300" truncate>
                      <b>{item.name}</b>
                    </Text>
                    <Text size="T200" priority="300">
                      {sentence(item.reason)}
                    </Text>
                  </Box>
                ))}
              </Box>
              <Button variant="Primary" onClick={onClose}>
                <Text size="B400">OK</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
