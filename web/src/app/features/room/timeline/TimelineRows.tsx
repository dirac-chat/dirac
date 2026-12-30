import React, { RefObject } from 'react';
import { config, toRem } from 'folds';
import { useTimeZone, type SettingValue } from '../../../state/preferences';
import { TimelineEventErrorBoundary } from '../../../components/error-boundary';
import { TimelineRow } from '../timelineRows';
import { NewMessagesDivider, DayDivider, TimelineGap } from './TimelineDividers';
import { TimelineRowView } from './TimelineRowView';
import { gapIdOf } from './gapId';
import { TimelineRowContext } from './rowContext';

type TimelineRowsProps = {
  /** The mounted rows, in order. */
  rows: ReadonlyArray<TimelineRow>;
  showHidden: boolean;
  messageLayout: SettingValue<'messageLayout'>;
  messageSpacing: SettingValue<'messageSpacing'>;
  timeZone: ReturnType<typeof useTimeZone>;
  dateFormatString: string;
  /** The gaps being loaded, and those that could not be. */
  gapLoading: ReadonlySet<string>;
  gapFailed: ReadonlySet<string>;
  gapObserverRef: RefObject<IntersectionObserver | undefined>;
  retryGap: (gapId: string) => void;
  /** The `id` of the event to mark. */
  highlightId?: string;
  /** The `id` of the message being edited. */
  editId?: string;
  isHiddenContentVisible: (eventId: string | undefined) => boolean;
  ctx: TimelineRowContext;
};

/** The mounted rows of a timeline, with the lines and the gaps between them. */
export function TimelineRows({
  rows,
  showHidden,
  messageLayout,
  messageSpacing,
  timeZone,
  dateFormatString,
  gapLoading,
  gapFailed,
  gapObserverRef,
  retryGap,
  highlightId,
  editId,
  isHiddenContentVisible,
  ctx,
}: TimelineRowsProps) {
  const eventErrorInset = messageLayout === 'compact' ? config.space.S400 : toRem(64);

  const renderGap = (gapId: string) => (
    <TimelineGap
      key={`gap:${gapId}`}
      gapId={gapId}
      failed={gapFailed.has(gapId)}
      loading={gapLoading.has(gapId)}
      space={messageSpacing}
      observer={gapObserverRef}
      onLoad={retryGap}
    />
  );

  const renderRow = (row: TimelineRow) => {
    const { item } = row;
    const type = 'eventType' in item.body ? item.body.eventType : item.body.t;

    return (
      <React.Fragment key={`${showHidden}:${item.id}`}>
        {row.gapBefore && item.eventId && renderGap(gapIdOf(item.eventId, false))}
        {row.newDivider && <NewMessagesDivider messageSpacing={messageSpacing} />}
        {row.dayDivider && (
          <DayDivider
            ts={item.ts}
            messageSpacing={messageSpacing}
            timeZone={timeZone}
            dateFormatString={dateFormatString}
          />
        )}
        <TimelineEventErrorBoundary eventType={type} inset={eventErrorInset}>
          <TimelineRowView
            item={item}
            poll={row.poll}
            images={row.images}
            highlightId={
              highlightId && row.images?.some((image) => image.id === highlightId)
                ? highlightId
                : undefined
            }
            collapse={row.collapse}
            highlight={highlightId === item.id}
            edit={editId === item.id}
            hiddenContentVisible={isHiddenContentVisible(item.eventId)}
            ctx={ctx}
          />
        </TimelineEventErrorBoundary>
        {row.gapAfter && item.eventId && renderGap(gapIdOf(item.eventId, true))}
      </React.Fragment>
    );
  };

  return <>{rows.map(renderRow)}</>;
}
