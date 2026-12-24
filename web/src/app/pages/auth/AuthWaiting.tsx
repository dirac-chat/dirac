import React from 'react';
import { Box, Overlay, OverlayBackdrop, Spinner } from 'folds';
import { OverlayCenter } from '../../components/OverlayCenter';
import { useAuthFlow } from './authFlow';

type AuthWaitingProps = {
  /** What goes on, for a screen reader. */
  label: string;
  /** The form's own button turns already. */
  told?: boolean;
};

/**
 * Shown while what a sign-in form sent is on its way. A sign-in page cannot be
 * used meanwhile; the Add Account dialog can, as its Cancel gives the sign-in
 * up, so there it only stands in the form.
 */
export function AuthWaiting({ label, told = false }: AuthWaitingProps) {
  const { inDialog } = useAuthFlow();
  if (inDialog && told) {
    // Only read out: it takes no room in the form.
    const unseen = { position: 'absolute', width: 1, height: 1 } as const;
    return <span role="status" aria-label={label} style={unseen} />;
  }
  if (inDialog) {
    return (
      <Box role="status" aria-label={label} justifyContent="Center">
        <Spinner variant="Secondary" size="400" />
      </Box>
    );
  }
  if (told) return <Overlay open role="status" aria-label={label} />;
  return (
    <Overlay open backdrop={<OverlayBackdrop />} role="status" aria-label={label}>
      <OverlayCenter>
        <Spinner variant="Secondary" size="600" />
      </OverlayCenter>
    </Overlay>
  );
}
