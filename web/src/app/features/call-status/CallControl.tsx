import React from 'react';
import { Box } from 'folds';
import { useCallError } from '../../hooks/useCallEmbed';
import type { CallEmbed } from '../../plugins/call';
import {
  CallWaysOut,
  EndButton,
  PictureButtons,
  SoundButtons,
  useCallMessage,
} from '../call/callButtons';
import { StatusDivider } from './components';

type CallControlProps = {
  callEmbed: CallEmbed;
  /** On a phone, whose browsers share no screen. */
  compact: boolean;
  callJoined: boolean;
};

/** The buttons of the call in the bar. */
export function CallControl({ callEmbed, compact, callJoined }: CallControlProps) {
  const error = useCallError(callEmbed);
  const { message } = useCallMessage(callEmbed);
  const disabled = !callJoined || error !== undefined;

  return (
    <Box
      shrink="No"
      alignItems="Center"
      justifyContent={compact ? 'SpaceBetween' : undefined}
      gap="300"
    >
      <Box shrink="No" alignItems="Center" gap="200">
        <SoundButtons callEmbed={callEmbed} small disabled={disabled} />
        {!compact && <StatusDivider />}
        <PictureButtons callEmbed={callEmbed} small disabled={disabled} noScreen={compact} />
      </Box>
      {!compact && <StatusDivider />}
      {message ? <CallWaysOut callEmbed={callEmbed} /> : <EndButton callEmbed={callEmbed} small />}
    </Box>
  );
}
