import React from 'react';
import { Box } from 'folds';
import type { CallEmbed } from '../../plugins/call';
import { BarEnd, PictureButtons, SoundButtons } from '../call/callButtons';
import { StatusDivider } from './components';

type CallControlProps = {
  callEmbed: CallEmbed;
  /** On a phone, whose browsers share no screen. */
  compact: boolean;
  /** Whether there is a running call to turn anything on or off in. */
  running: boolean;
};

/** The buttons of the call in the bar. */
export function CallControl({ callEmbed, compact, running }: CallControlProps) {
  return (
    <Box shrink="No" alignItems="Center" gap="300">
      <Box alignItems="Center" gap="200">
        <SoundButtons callEmbed={callEmbed} small disabled={!running} />
        {!compact && <StatusDivider />}
        <PictureButtons callEmbed={callEmbed} small disabled={!running} noScreen={compact} />
      </Box>
      <StatusDivider />
      <BarEnd callEmbed={callEmbed} compact={compact} />
    </Box>
  );
}
