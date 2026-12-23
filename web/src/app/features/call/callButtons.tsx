import React, { ReactNode, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  Icon,
  IconButton,
  Icons,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  toRem,
} from 'folds';
import { useCallAttempt, useCallError, useCallRetry, useCallState } from '../../hooks/useCallEmbed';
import type { CallEmbed } from '../../plugins/call';
import { getCallAttemptMessage } from '../../plugins/call/CallRetry';
import { useCallControlState } from '../../plugins/call/hooks';
import { reconnectParams } from '../../plugins/call/startParams';

type IconSrc = (typeof Icons)[keyof typeof Icons];

type CallIconButtonProps = {
  label: string;
  icon: IconSrc;
  filled?: boolean;
  variant?: 'Surface' | 'Success' | 'Warning';
  /** As the bar has it, rather than the call's own strip. */
  small?: boolean;
  disabled?: boolean;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
};

/** A button of a call. Its name, which is its hint too, says what a press does now. */
export function CallIconButton({
  label,
  icon,
  filled,
  variant = 'Surface',
  small,
  disabled,
  onClick,
}: CallIconButtonProps) {
  return (
    <TooltipProvider
      position="Top"
      delay={500}
      tooltip={
        <Tooltip>
          <Text size="T200">{label}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <IconButton
          ref={triggerRef}
          type="button"
          variant={variant}
          fill="Soft"
          radii={small ? '300' : '400'}
          size={small ? '300' : '400'}
          outlined
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          <Icon size={small ? '100' : '400'} src={icon} filled={filled} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}

const DEVICES = {
  microphone: {
    names: ['Turn On Microphone', 'Turn Off Microphone'],
    icons: [Icons.MicMute, Icons.Mic],
    // What is usual looks quiet; what others would wonder about stands out.
    variants: ['Warning', 'Surface'],
  },
  sound: {
    names: ['Turn On Sound', 'Turn Off Sound'],
    icons: [Icons.HeadphoneMute, Icons.Headphone],
    variants: ['Warning', 'Surface'],
  },
  camera: {
    names: ['Start Camera', 'Stop Camera'],
    icons: [Icons.VideoCameraMute, Icons.VideoCamera],
    variants: ['Surface', 'Success'],
  },
  screen: {
    names: ['Start Screenshare', 'Stop Screenshare'],
    icons: [Icons.ScreenShare, Icons.ScreenShare],
    variants: ['Surface', 'Success'],
  },
} as const;

type DeviceButtonProps = {
  device: keyof typeof DEVICES;
  on: boolean;
  small?: boolean;
  disabled?: boolean;
  onClick: () => void;
};

export function DeviceButton({ device, on, small, disabled, onClick }: DeviceButtonProps) {
  const { names, icons, variants } = DEVICES[device];
  const now = on ? 1 : 0;
  return (
    <CallIconButton
      label={names[now]}
      icon={icons[now]}
      variant={variants[now]}
      filled={on}
      small={small}
      disabled={disabled}
      onClick={onClick}
    />
  );
}

type DeviceButtonsProps = {
  callEmbed: CallEmbed;
  small?: boolean;
  disabled?: boolean;
};

/** Whether one is heard, and hears the others. */
export function SoundButtons({ callEmbed, ...look }: DeviceButtonsProps) {
  const { control } = callEmbed;
  const { microphone, sound } = useCallControlState(control);
  return (
    <>
      <DeviceButton
        {...look}
        device="microphone"
        on={microphone}
        onClick={() => control.toggleMicrophone()}
      />
      <DeviceButton {...look} device="sound" on={sound} onClick={() => control.toggleSound()} />
    </>
  );
}

/** What one shows the others: the camera and, where the call offers it, the screen. */
export function PictureButtons({
  callEmbed,
  noScreen,
  ...look
}: DeviceButtonsProps & { noScreen?: boolean }) {
  const { control } = callEmbed;
  const { video, sharing } = useCallControlState(control);
  return (
    <>
      <DeviceButton {...look} device="camera" on={video} onClick={() => control.toggleVideo()} />
      {sharing !== undefined && !noScreen && (
        <DeviceButton
          {...look}
          device="screen"
          on={sharing}
          onClick={() => control.toggleScreenshare()}
        />
      )}
    </>
  );
}

/** End, which turns from the press until the call is gone. */
export function EndButton({ callEmbed, small }: { callEmbed: CallEmbed; small?: boolean }) {
  const [pressed, setPressed] = useState<CallEmbed>();
  // Also when it was the other End that was pressed.
  const hungUp = useCallState(callEmbed, (embed) => embed.hungUp);
  const ending = hungUp || pressed === callEmbed;
  const end = () => {
    setPressed(callEmbed);
    callEmbed.hangup();
  };
  const mark = (size: '50' | '200') =>
    ending ? (
      <Spinner size={size} variant="Critical" fill="Solid" />
    ) : (
      <Icon size={size} src={Icons.PhoneDown} filled />
    );
  if (small) {
    return (
      <Chip
        as="button"
        type="button"
        variant="Critical"
        radii="Pill"
        before={mark('50')}
        disabled={ending}
        onClick={end}
      >
        <Text as="span" size="L400">
          End
        </Text>
      </Chip>
    );
  }
  return (
    <Button
      type="button"
      variant="Critical"
      fill="Solid"
      style={{ minWidth: toRem(88) }}
      before={mark('200')}
      disabled={ending}
      onClick={end}
    >
      <Text as="span" size="B400">
        End
      </Text>
    </Button>
  );
}

/** What there is to say of a call that did not connect, or failed. */
export const useCallMessage = (callEmbed: CallEmbed | undefined) => {
  const attempt = useCallAttempt(callEmbed?.roomId);
  const error = useCallError(callEmbed);
  const title = useCallState(callEmbed, ({ errorTitle }) => errorTitle);
  return {
    message: getCallAttemptMessage(attempt) ?? (error && (title ?? 'Call failed')),
    /** The next try comes by itself. */
    trying: attempt?.phase === 'retrying',
    /** The tries are used up. */
    failed: attempt?.phase === 'failed',
    /** Element Call's own page says why, and how to go on. */
    told: attempt?.phase !== 'retrying' && attempt?.phase !== 'failed' && title !== undefined,
  };
};

/** The ways out of a call that did not connect, or failed. */
export function CallWaysOut({ callEmbed }: { callEmbed: CallEmbed }) {
  const retry = useCallRetry();
  const { trying, failed } = useCallMessage(callEmbed);
  const way = (name: string, act: () => void, variant: 'Secondary' | 'Critical'): ReactNode => (
    <Chip as="button" type="button" variant={variant} radii="Pill" onClick={act}>
      <Text as="span" size="L400">
        {name}
      </Text>
    </Chip>
  );
  return (
    <Box shrink="No" alignItems="Center" gap="200">
      {failed && way('Retry', () => retry.retry(reconnectParams(callEmbed)), 'Secondary')}
      {way(trying ? 'Cancel' : 'Close', () => callEmbed.hangup(), 'Critical')}
    </Box>
  );
}
