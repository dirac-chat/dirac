import React, { ReactNode } from 'react';
import {
  Overlay,
  OverlayBackdrop,
  Box,
  config,
  Text,
  TooltipProvider,
  Tooltip,
  Icons,
  Icon,
  Chip,
  IconButton,
} from 'folds';
import { DialogTrap } from './DialogTrap';
import { stopPropagation } from '../utils/keyboard';
import { FullScreenView } from './FullScreenView';
import { useFrameAsOpened } from '../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { mobileOrTablet } from '../utils/user-agent';
import * as css from './UIAFlowOverlay.css';

export type UIAFlowOverlayProps = {
  currentStep: number;
  stepCount: number;
  children: ReactNode;
  onCancel: () => void;
};
export function UIAFlowOverlay({
  currentStep,
  stepCount,
  children,
  onCancel,
}: UIAFlowOverlayProps) {
  const mobile = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet());
  const content = (
    <Box
      style={{ height: '100%' }}
      direction="Column"
      grow="Yes"
      gap="400"
      // On a phone the page around it is the dialog.
      {...(!mobile && { role: 'dialog', 'aria-modal': true, 'aria-label': 'Authentication' })}
    >
      <Box
        className={mobile ? css.Stage : undefined}
        grow="Yes"
        direction="Column"
        alignItems={mobile ? 'Stretch' : 'Center'}
        justifyContent={mobile ? 'Start' : 'Center'}
      >
        {children}
      </Box>
      <Box
        style={{ padding: config.space.S200 }}
        shrink="No"
        justifyContent="Center"
        alignItems="Center"
        gap="200"
      >
        <Chip as="div" radii="Pill" outlined>
          <Text as="span" size="T300">{`Step ${currentStep}/${stepCount}`}</Text>
        </Chip>
        <TooltipProvider
          tooltip={
            <Tooltip variant="Critical">
              <Text>Exit</Text>
            </Tooltip>
          }
          position="Top"
        >
          {(anchorRef) => (
            <IconButton
              aria-label="Exit authentication"
              ref={anchorRef}
              variant="Critical"
              size="300"
              onClick={onCancel}
              radii="Pill"
              outlined
            >
              <Icon size="50" src={Icons.Cross} />
            </IconButton>
          )}
        </TooltipProvider>
      </Box>
    </Box>
  );

  if (mobile) {
    return (
      <FullScreenView scope="interactive-auth" label="Authentication" requestClose={onCancel}>
        {content}
      </FullScreenView>
    );
  }
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <DialogTrap
        requestClose={onCancel}
        focusTrapOptions={{
          onDeactivate: undefined,
          clickOutsideDeactivates: false,
          escapeDeactivates: (evt) => {
            if (stopPropagation(evt)) onCancel();
            return false;
          },
        }}
      >
        {content}
      </DialogTrap>
    </Overlay>
  );
}
