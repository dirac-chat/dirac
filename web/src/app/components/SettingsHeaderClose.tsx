import React, { ComponentProps } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';

type SettingsHeaderCloseProps = {
  onClick: () => void;
  variant?: ComponentProps<typeof IconButton>['variant'];
};

/**
 * Header affordance for leaving a settings page.
 *
 * On the mobile full-screen settings view this is a back arrow — it returns to
 * the settings menu rather than closing everything. On desktop it stays a cross
 * that closes the settings modal. The `onClick` handler (the page's
 * `requestClose`) already does the right thing for each viewport.
 */
export function SettingsHeaderClose({ onClick, variant = 'Surface' }: SettingsHeaderCloseProps) {
  const screenSize = useScreenSizeContext();
  const mobile = screenSize === ScreenSize.Mobile;

  return (
    <IconButton onClick={onClick} variant={variant} aria-label={mobile ? 'Back' : 'Close'}>
      <Icon src={mobile ? Icons.ArrowLeft : Icons.Cross} />
    </IconButton>
  );
}
