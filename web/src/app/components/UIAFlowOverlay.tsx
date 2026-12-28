import React, { ReactNode, useRef } from 'react';
import {
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  Overlay,
  OverlayBackdrop,
  Text,
  Tooltip,
  TooltipProvider,
  config,
} from 'folds';
import { useFrameAsOpened } from '../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { stopPropagation } from '../utils/keyboard';
import { mobileOrTablet } from '../utils/user-agent';
import { DialogTrap } from './DialogTrap';
import { FullScreenView } from './FullScreenView';
import * as css from './UIAFlowOverlay.css';

const LABEL = 'Authentication';

/** Which question it is, and the way out. */
function StepBar({ step, steps, onExit }: { step: number; steps: number; onExit: () => void }) {
  return (
    <Box
      shrink="No"
      justifyContent="Center"
      alignItems="Center"
      gap="200"
      style={{ padding: config.space.S200 }}
    >
      <Chip as="div" radii="Pill" outlined>
        <Text as="span" size="T300">
          {`Step ${step}/${steps}`}
        </Text>
      </Chip>
      <TooltipProvider
        position="Top"
        tooltip={
          <Tooltip variant="Critical">
            <Text>Exit</Text>
          </Tooltip>
        }
      >
        {(anchor) => (
          <IconButton
            ref={anchor}
            variant="Critical"
            size="300"
            radii="Pill"
            outlined
            aria-label="Exit authentication"
            onClick={onExit}
          >
            <Icon src={Icons.Cross} size="50" />
          </IconButton>
        )}
      </TooltipProvider>
    </Box>
  );
}

type UIAFlowOverlayProps = {
  currentStep: number;
  stepCount: number;
  children: ReactNode;
  /** The user gives the whole flow up. */
  onCancel: () => void;
};

/**
 * The frame around the homeserver's questions about who the user is. Only its
 * button, Escape and a phone's Back give them up: a press beside the question
 * would take the typed password with it.
 */
export function UIAFlowOverlay({
  currentStep,
  stepCount,
  children,
  onCancel,
}: UIAFlowOverlayProps) {
  const onDevice = mobileOrTablet();
  const onPage = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile || onDevice);
  // The trap keeps what it was given for the first question, and an Escape is
  // for the one that shows.
  const giveUp = useRef(onCancel);
  giveUp.current = onCancel;
  const bar = <StepBar step={currentStep} steps={stepCount} onExit={onCancel} />;

  if (onPage) {
    return (
      <FullScreenView
        scope="interactive-auth"
        label={LABEL}
        requestClose={onCancel}
        escapeCloses={stopPropagation}
        boxed={onDevice ? undefined : '300'}
        fits
      >
        <Box grow="Yes" direction="Column" gap="400">
          <Box className={css.Stage} grow="Yes" direction="Column">
            {children}
          </Box>
          {bar}
        </Box>
      </FullScreenView>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <DialogTrap
        requestClose={onCancel}
        focusTrapOptions={{
          clickOutsideDeactivates: false,
          // Heard, and answered by `onCancel` alone. The trap also ends when
          // one question gives way to the next, which gives nothing up.
          escapeDeactivates: (evt) => {
            if (stopPropagation(evt)) giveUp.current();
            return false;
          },
          onDeactivate: () => undefined,
        }}
      >
        <Box
          role="dialog"
          aria-modal
          aria-label={LABEL}
          direction="Column"
          gap="400"
          style={{ height: '100%' }}
        >
          <Box grow="Yes" direction="Column" alignItems="Center" justifyContent="Center">
            {children}
          </Box>
          {bar}
        </Box>
      </DialogTrap>
    </Overlay>
  );
}
