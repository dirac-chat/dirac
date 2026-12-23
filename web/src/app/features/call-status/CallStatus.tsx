import React from 'react';
import { Box, color, Spinner, Text } from 'folds';
import classNames from 'classnames';
import { LiveChip } from './LiveChip';
import * as css from './styles.css';
import { Announced } from '../../components/Announced';
import { CallRoomName } from './CallRoomName';
import { CallControl } from './CallControl';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useRoomCall } from '../../hooks/useCall';
import { ScreenSize, useScreenSize } from '../../hooks/useScreenSize';
import { MemberGlance } from './MemberGlance';
import { StatusDivider } from './components';
import { CallEmbed } from '../../plugins/call/CallEmbed';
import { useCallAttempt, useCallErrorMessage, useCallJoined } from '../../hooks/useCallEmbed';
import { useCallSpeakers } from '../../hooks/useCallSpeakers';
import { MemberSpeaking } from './MemberSpeaking';
import { callEntries, speakingUsers } from './entries';

type CallStatusProps = {
  callEmbed: CallEmbed;
};
export function CallStatus({ callEmbed }: CallStatusProps) {
  const { roomId } = callEmbed;

  const callMembers = callEntries(useRoomCall(roomId));
  const screenSize = useScreenSize();
  const callJoined = useCallJoined(callEmbed);
  const callErrorMessage = useCallErrorMessage(callEmbed);
  const retrying = useCallAttempt(roomId)?.phase === 'retrying';
  const speakers = useCallSpeakers(callEmbed);
  // Said by the same rule as the outlines: one device in the call.
  const speakingNow = speakingUsers(callMembers, speakers);

  const compact = screenSize === ScreenSize.Mobile;

  const memberVisible = callJoined && !callErrorMessage && callMembers.length > 0;

  return (
    <Box
      className={classNames(css.CallStatus, ContainerColor({ variant: 'Background' }))}
      shrink="No"
      gap="400"
      alignItems={compact ? undefined : 'Center'}
      direction={compact ? 'Column' : 'Row'}
    >
      <Box grow="Yes" alignItems="Center" gap="200">
        {memberVisible && (
          <Box shrink="No">
            <LiveChip count={callMembers.length} roomId={roomId} members={callMembers} />
          </Box>
        )}
        {!memberVisible && (!callErrorMessage || retrying) && (
          <Spinner variant="Secondary" size="200" />
        )}
        <Announced>
          {callErrorMessage && (
            <Text
              as="span"
              style={{ color: retrying ? color.Warning.Main : color.Critical.Main }}
              size="L400"
              truncate
            >
              {callErrorMessage}
            </Text>
          )}
        </Announced>
        <Box grow="Yes" alignItems="Center" gap="Inherit">
          {!compact && (
            <>
              <CallRoomName roomId={roomId} />
              {speakingNow.size > 0 && (
                <>
                  <StatusDivider />
                  <span data-spacing-node />
                  <MemberSpeaking roomId={roomId} speakers={speakingNow} />
                </>
              )}
            </>
          )}
        </Box>
        {memberVisible && (
          <Box shrink="No">
            <MemberGlance roomId={roomId} members={callMembers} speakers={speakers} />
          </Box>
        )}
      </Box>
      {memberVisible && !compact && <StatusDivider />}
      <Box shrink="No" alignItems="Center" gap="Inherit">
        {compact && (
          <Box grow="Yes">
            <CallRoomName roomId={roomId} />
          </Box>
        )}
        <CallControl callJoined={callJoined} compact={compact} callEmbed={callEmbed} />
      </Box>
    </Box>
  );
}
