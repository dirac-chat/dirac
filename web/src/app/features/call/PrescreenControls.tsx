import React from 'react';
import { Box, Button, Icon, Icons, Spinner, Text } from 'folds';
import { SequenceCard } from '../../components/sequence-card';
import * as css from './styles.css';
import { ChatButton, ControlDivider, MicrophoneButton, SoundButton, VideoButton } from './Controls';
import {
  useCallEmbed,
  useCallJoined,
  useCallLeaving,
  useCallStart,
} from '../../hooks/useCallEmbed';
import { useCallPreferences } from '../../state/hooks/callPreferences';

type PrescreenControlsProps = {
  roomId: string;
  direct: boolean;
  /** Whether the room has a call going on: joining joins it rather than starting one. */
  ongoing: boolean;
  canJoin?: boolean;
};
export function PrescreenControls({ roomId, direct, ongoing, canJoin }: PrescreenControlsProps) {
  const callEmbed = useCallEmbed();
  const callJoined = useCallJoined(callEmbed);
  const callLeaving = useCallLeaving(callEmbed);

  const inOtherCall = callEmbed && callEmbed.roomId !== roomId;

  const startCall = useCallStart(direct);
  const thisCall = callEmbed?.roomId === roomId;
  const joining = thisCall && !callJoined && !callLeaving;
  // Can't rejoin until the previous embed has finished leaving and is torn down.
  const leaving = thisCall && callLeaving;

  const disabled = inOtherCall || !canJoin;

  const { microphone, video, sound, toggleMicrophone, toggleVideo, toggleSound } =
    useCallPreferences();

  return (
    <SequenceCard
      className={css.ControlCard}
      variant="SurfaceVariant"
      gap="400"
      radii="500"
      alignItems="Center"
      justifyContent="SpaceBetween"
      wrap="Wrap"
    >
      <Box shrink="No" alignItems="Inherit" justifyContent="SpaceBetween" gap="200">
        <MicrophoneButton enabled={microphone} onToggle={toggleMicrophone} />
        <SoundButton enabled={sound} onToggle={toggleSound} />
      </Box>
      <ControlDivider />
      <Box shrink="No" alignItems="Inherit" justifyContent="SpaceBetween" gap="200">
        <VideoButton enabled={video} onToggle={toggleVideo} />
        <ChatButton />
      </Box>
      <Box grow="Yes" direction="Column">
        <Button
          variant={disabled ? 'Secondary' : 'Success'}
          fill={disabled ? 'Soft' : 'Solid'}
          onClick={() => startCall(roomId, ongoing, { microphone, video, sound })}
          disabled={disabled || joining || leaving}
          before={
            joining ? (
              <Spinner variant="Success" fill="Solid" size="200" />
            ) : (
              <Icon src={Icons.Phone} size="200" filled />
            )
          }
        >
          <Text size="B400">Join</Text>
        </Button>
      </Box>
    </SequenceCard>
  );
}
