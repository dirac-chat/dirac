import React, { ComponentProps } from 'react';
import { Text, as } from 'folds';
import { useTimeZone } from '../../state/preferences';
import { useToday } from '../../hooks/useToday';
import { timeDateAndTime, timeHourMinute, today, yesterday } from '../../utils/time';

type TimeProps = {
  ts: number;
  /** The time of day alone, whatever day it was. */
  compact?: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};

/** When something was sent, by the clock of the settings. */
export const Time = as<'span', TimeProps & ComponentProps<typeof Text>>(
  ({ ts, compact, hour24Clock, dateFormatString, ...props }, ref) => {
    // Read here: the rows are not drawn again for another zone, nor at midnight.
    const zone = useTimeZone();
    useToday(zone);

    let words = timeHourMinute(ts, hour24Clock, zone);
    if (!compact && !today(ts, zone)) {
      words = yesterday(ts, zone)
        ? `Yesterday ${words}`
        : timeDateAndTime(ts, dateFormatString, hour24Clock, zone);
    }
    return (
      <Text as="time" size="T200" priority="300" style={{ flexShrink: 0 }} {...props} ref={ref}>
        {words}
      </Text>
    );
  }
);
