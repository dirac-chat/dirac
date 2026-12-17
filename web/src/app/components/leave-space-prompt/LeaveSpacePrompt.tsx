import React from 'react';
import { LeavePrompt, LeavePromptProps } from '../leave-room-prompt/LeaveRoomPrompt';

export function LeaveSpacePrompt(props: LeavePromptProps) {
  return <LeavePrompt kind="space" {...props} />;
}
