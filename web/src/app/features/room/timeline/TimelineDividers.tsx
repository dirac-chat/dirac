import React, { useEffect, useRef } from 'react';
import { Badge, Box, Chip, ContainerColor, Line, Text, as, color } from 'folds';
import { MessageBase } from '../../../components/message';
import { useTimeZone, type SettingValue } from '../../../state/preferences';
import { timeDayMonYear, today, yesterday } from '../../../utils/time';

const TimelineDivider = as<'div', { variant?: ContainerColor | 'Inherit' }>(
  ({ variant, children, ...props }, ref) => (
    <Box gap="100" justifyContent="Center" alignItems="Center" {...props} ref={ref}>
      <Line style={{ flexGrow: 1 }} variant={variant} size="300" />
      {children}
      <Line style={{ flexGrow: 1 }} variant={variant} size="300" />
    </Box>
  )
);

type Spaced = { messageSpacing: SettingValue<'messageSpacing'> };

/** Above the first message that is new. */
export function NewMessagesDivider({ messageSpacing }: Spaced) {
  return (
    <MessageBase space={messageSpacing} data-new-divider>
      <TimelineDivider style={{ color: color.Success.Main }} variant="Inherit">
        <Badge as="span" size="500" variant="Success" fill="Solid" radii="300">
          <Text size="L400">New Messages</Text>
        </Badge>
      </TimelineDivider>
    </MessageBase>
  );
}

type DayDividerProps = Spaced & {
  /** When the message below was sent. */
  ts: number;
  timeZone: ReturnType<typeof useTimeZone>;
  dateFormatString: string;
};
/** Above the first message of a day. */
export function DayDivider({ ts, messageSpacing, timeZone, dateFormatString }: DayDividerProps) {
  return (
    <MessageBase space={messageSpacing}>
      <TimelineDivider variant="Surface">
        <Badge as="span" size="500" variant="Secondary" fill="None" radii="300">
          <Text size="L400" data-testid="day-divider">
            {(() => {
              if (today(ts, timeZone)) return 'Today';
              if (yesterday(ts, timeZone)) return 'Yesterday';
              return timeDayMonYear(ts, dateFormatString, timeZone);
            })()}
          </Text>
        </Badge>
      </TimelineDivider>
    </MessageBase>
  );
}

type TimelineGapProps = {
  gapId: string;
  failed: boolean;
  loading: boolean;
  space: SettingValue<'messageSpacing'>;
  observer: React.RefObject<IntersectionObserver | undefined>;
  onLoad: (gapId: string) => void;
};
/**
 * Messages missing between two rows, or below a thread's last one: the room
 * was away for longer than a sync reaches while it was open, and kept the rows
 * it showed. The gap loads as it nears the view (`observer`); a load that
 * failed says so and waits for a click. It keeps one height in every state, so
 * that nothing around it moves.
 */
export function TimelineGap({ gapId, failed, loading, space, observer, onLoad }: TimelineGapProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    const watcher = observer.current;
    if (!element || !watcher) return undefined;
    watcher.observe(element);
    return () => watcher.unobserve(element);
  }, [observer, gapId]);
  return (
    <div ref={ref} data-timeline-gap={gapId}>
      <MessageBase space={space}>
        <TimelineDivider variant="Surface">
          <Chip
            variant="SurfaceVariant"
            radii="Pill"
            outlined
            disabled={!failed || loading}
            onClick={() => onLoad(gapId)}
          >
            <Text size="L400">
              {failed && !loading
                ? 'Could not load the missing messages. Try again'
                : 'Loading missing messages…'}
            </Text>
          </Chip>
        </TimelineDivider>
      </MessageBase>
    </div>
  );
}

type OlderFailedProps = Spaced & {
  loadingBack: boolean;
  retryOlder: () => void;
};
/** Above the oldest message, when those before it could not be loaded. */
export function OlderFailed({ messageSpacing, loadingBack, retryOlder }: OlderFailedProps) {
  return (
    <MessageBase space={messageSpacing} data-older-failed>
      <TimelineDivider variant="Surface">
        <Chip
          variant="SurfaceVariant"
          radii="Pill"
          outlined
          disabled={loadingBack}
          onClick={retryOlder}
        >
          <Text size="L400">Could not load older messages. Try again</Text>
        </Chip>
      </TimelineDivider>
    </MessageBase>
  );
}
