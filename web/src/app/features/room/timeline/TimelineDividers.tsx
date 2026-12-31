import React, { ReactNode, RefObject, useEffect, useRef } from 'react';
import { Chip, Line, Text } from 'folds';
import { MessageBase } from '../../../components/message';
import { useToday } from '../../../hooks/useToday';
import type { SettingValue } from '../../../state/preferences';
import { TimeZone, timeDayMonYear, today, yesterday } from '../../../utils/time';
import * as css from './timelineParts.css';

type Spacing = SettingValue<'messageSpacing'>;

/** What stands in the middle, between two rules. */
function Across({ isNew, children }: { isNew?: boolean; children: ReactNode }) {
  const rule = <Line className={css.Rule} variant="Inherit" size="300" />;
  return (
    <div className={isNew ? css.NewLine : css.PlainLine}>
      {rule}
      {children}
      {rule}
    </div>
  );
}

type RetryProps = { loading: boolean; onPress: () => void; children: string };

/** Asks again for messages that did not come. It is as high while they load. */
function Retry({ loading, onPress, children }: RetryProps) {
  return (
    <Chip
      variant="SurfaceVariant"
      size="400"
      radii="Pill"
      outlined
      disabled={loading}
      onClick={onPress}
    >
      <Text as="span" size="L400">
        {children}
      </Text>
    </Chip>
  );
}

/** Stands above the first message that was not read yet. */
export function NewMessagesDivider({ messageSpacing }: { messageSpacing: Spacing }) {
  return (
    <MessageBase space={messageSpacing} data-new-divider>
      <Across isNew>
        <Text as="span" size="L400" className={`${css.Label} ${css.NewLabel}`}>
          New Messages
        </Text>
      </Across>
    </MessageBase>
  );
}

const dayInWords = (ts: number, format: string, zone: TimeZone): string => {
  if (today(ts, zone)) return 'Today';
  if (yesterday(ts, zone)) return 'Yesterday';
  return timeDayMonYear(ts, format, zone);
};

type DayDividerProps = {
  ts: number;
  messageSpacing: Spacing;
  timeZone: TimeZone;
  dateFormatString: string;
};

/** Stands above the first message of a day. */
export function DayDivider({ ts, messageSpacing, timeZone, dateFormatString }: DayDividerProps) {
  useToday(timeZone);
  return (
    <MessageBase space={messageSpacing}>
      <Across>
        <Text as="span" size="L400" className={css.Label} data-testid="day-divider">
          {dayInWords(ts, dateFormatString, timeZone)}
        </Text>
      </Across>
    </MessageBase>
  );
}

type TimelineGapProps = {
  gapId: string;
  failed: boolean;
  loading: boolean;
  space: Spacing;
  /** Tells when a gap comes into view. */
  observer: RefObject<IntersectionObserver | undefined>;
  onLoad: (gapId: string) => void;
};

/** Stands where messages are missing. They load by themselves as it comes into view. */
export function TimelineGap({ gapId, failed, loading, space, observer, onLoad }: TimelineGapProps) {
  const gap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = gap.current;
    // Before there is one, whoever makes it takes the gaps that are here.
    const watching = observer.current;
    if (!element || !watching) return undefined;
    watching.observe(element);
    return () => watching.unobserve(element);
  }, [observer]);

  const canRetry = failed && !loading;
  return (
    <div ref={gap} className={css.Around} data-timeline-gap={gapId}>
      <MessageBase space={space}>
        <Across>
          <Retry loading={!canRetry} onPress={() => onLoad(gapId)}>
            {canRetry
              ? 'Could not load the missing messages. Try again'
              : 'Loading missing messages…'}
          </Retry>
        </Across>
      </MessageBase>
    </div>
  );
}

type OlderFailedProps = {
  messageSpacing: Spacing;
  loadingBack: boolean;
  retryOlder: () => void;
};

/** Stands at the top when older messages did not come. */
export function OlderFailed({ messageSpacing, loadingBack, retryOlder }: OlderFailedProps) {
  return (
    <MessageBase space={messageSpacing} data-older-failed>
      <Across>
        <Retry loading={loadingBack} onPress={retryOlder}>
          Could not load older messages. Try again
        </Retry>
      </Across>
    </MessageBase>
  );
}
