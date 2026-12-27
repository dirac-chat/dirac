import React, { ReactNode, useState } from 'react';
import {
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
import { getCallAttemptMessage } from '../../plugins/call/CallRetry';
import { useCallControlState } from '../../plugins/call/hooks';
import type { RunningCall } from '../../plugins/call/running';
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
      // The strip lies where the pointer passes on its way to the call.
      delay={small ? undefined : 500}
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

/**
 * Each device as it is off, and as it is on. What is usual looks quiet; what
 * others would wonder about stands out, with a filled icon too.
 */
const DEVICES = {
  microphone: {
    names: ['Unmute Microphone', 'Mute Microphone'],
    icons: [Icons.MicMute, Icons.Mic],
    variants: ['Warning', 'Surface'],
  },
  sound: {
    names: ['Turn On Sound', 'Turn Off Sound'],
    icons: [Icons.HeadphoneMute, Icons.Headphone],
    variants: ['Warning', 'Surface'],
  },
  camera: {
    names: ['Turn On Camera', 'Turn Off Camera'],
    icons: [Icons.VideoCameraMute, Icons.VideoCamera],
    variants: ['Surface', 'Success'],
  },
  screen: {
    names: ['Share Screen', 'Stop Sharing Screen'],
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
      filled={variants[now] !== 'Surface'}
      small={small}
      disabled={disabled}
      onClick={onClick}
    />
  );
}

type DeviceButtonsProps = {
  callEmbed: RunningCall;
  small?: boolean;
  disabled?: boolean;
};

/** Whether one is heard, and hears the others. */
export function SoundButtons({ callEmbed, disabled, small }: DeviceButtonsProps) {
  const { control } = callEmbed;
  const { microphone, sound, held } = useCallControlState(control);
  const look = { small, disabled: disabled || held };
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
  const { video, sharing, held } = useCallControlState(control);
  return (
    <>
      <DeviceButton
        {...look}
        device="camera"
        on={video}
        disabled={look.disabled || held}
        onClick={() => control.toggleVideo()}
      />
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

/** The strip's End, which turns from the press until the call is gone. */
export function EndButton({ callEmbed }: { callEmbed: RunningCall }) {
  const [pressed, setPressed] = useState<RunningCall>();
  const ending = pressed === callEmbed;
  return (
    <Button
      type="button"
      variant="Critical"
      fill="Solid"
      style={{ minWidth: toRem(88) }}
      before={
        ending ? (
          <Spinner size="200" variant="Critical" fill="Solid" />
        ) : (
          <Icon size="200" src={Icons.PhoneDown} filled />
        )
      }
      disabled={ending}
      onClick={() => {
        setPressed(callEmbed);
        callEmbed.hangup();
      }}
    >
      <Text size="B400">End</Text>
    </Button>
  );
}

/** What there is to say of a call that did not connect, or failed. */
export const useCallMessage = (callEmbed: RunningCall | undefined) => {
  const attempt = useCallAttempt(callEmbed?.roomId);
  const error = useCallError(callEmbed);
  const title = useCallState(callEmbed, ({ errorTitle }) => errorTitle);
  const why = error === 'timeout' ? 'Couldn’t connect to the call' : title ?? 'Call failed';
  return {
    message: getCallAttemptMessage(attempt) ?? (error && why),
    /** The next try comes by itself. */
    trying: attempt?.phase === 'retrying',
    /** The tries are used up. */
    failed: attempt?.phase === 'failed',
  };
};

/** Starts the call that failed over again, as the user has set it by now. */
const useRetry = (callEmbed: RunningCall) => {
  const retry = useCallRetry();
  return () => retry.retry(reconnectParams(callEmbed));
};

type WayProps = { name: string; variant: 'Secondary' | 'Critical'; onClick: () => void };

/** A way out of a call that did not connect, as a button in the call's own place. */
export function WayOut({ name, variant, onClick }: WayProps) {
  return (
    <Button type="button" variant={variant} fill="Soft" size="300" radii="Pill" onClick={onClick}>
      <Text size="B300">{name}</Text>
    </Button>
  );
}

/** Retry, once the tries are used up, and Close: Element Call's own page may be stuck. */
export function WaysOut({ callEmbed }: { callEmbed: RunningCall }) {
  const { failed } = useCallMessage(callEmbed);
  const again = useRetry(callEmbed);
  return (
    <>
      {failed && <WayOut name="Retry" variant="Secondary" onClick={again} />}
      <WayOut name="Close" variant="Critical" onClick={() => callEmbed.close()} />
    </>
  );
}

type BarButtonProps = WayProps & {
  before: ReactNode;
  /** On a phone there is room for the icon alone. */
  compact: boolean;
  disabled?: boolean;
};
function BarButton({ name, compact, ...props }: BarButtonProps) {
  return (
    <Chip
      as="button"
      type="button"
      fill="Soft"
      radii="Pill"
      outlined
      aria-label={compact ? name : undefined}
      {...props}
    >
      {!compact && (
        <Text as="span" size="L400">
          {name}
        </Text>
      )}
    </Chip>
  );
}

type BarEndProps = { callEmbed: RunningCall; compact: boolean };

/** The bar's way out of the call, by the name of what it does now, and Retry before it. */
export function BarEnd({ callEmbed, compact }: BarEndProps) {
  const { trying, failed } = useCallMessage(callEmbed);
  const error = useCallError(callEmbed);
  // Also when it was the other End that was pressed, or Element Call's own.
  const leaving = useCallState(callEmbed, (embed) => embed.leaving);
  const again = useRetry(callEmbed);
  // Nobody answers a goodbye then.
  const atOnce = trying || error !== undefined;
  const ending = leaving && !atOnce;
  let name = 'End';
  if (error) name = 'Close';
  if (trying) name = 'Cancel';
  return (
    <>
      {failed && (
        <BarButton
          name="Retry"
          variant="Secondary"
          before={<Icon size="50" src={Icons.Reload} />}
          compact={compact}
          onClick={again}
        />
      )}
      <BarButton
        name={name}
        variant="Critical"
        before={
          ending ? (
            <Spinner size="50" variant="Critical" fill="Soft" />
          ) : (
            <Icon size="50" src={Icons.PhoneDown} filled />
          )
        }
        compact={compact}
        disabled={ending}
        onClick={() => (atOnce ? callEmbed.close() : callEmbed.hangup())}
      />
    </>
  );
}
