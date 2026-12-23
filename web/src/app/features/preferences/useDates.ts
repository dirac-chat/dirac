import { useMemo } from 'react';
import { timeDayMonYear, timeHourMinute, today, yesterday } from '../../utils/time';
import { useSetting } from './store';

/** Days and times the way the user has them shown. */
export const useDates = () => {
  const [dateFormat] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('hour24Clock');
  const [zone] = useSetting('timeZone');
  return useMemo(() => {
    const day = (ts: number): string => timeDayMonYear(ts, dateFormat, zone);
    const time = (ts: number): string => timeHourMinute(ts, hour24Clock, zone);
    return {
      day,
      /** As in "today at 14:05". */
      moment: (ts: number): string => {
        if (today(ts, zone)) return `today at ${time(ts)}`;
        if (yesterday(ts, zone)) return `yesterday at ${time(ts)}`;
        return `${day(ts)} at ${time(ts)}`;
      },
    };
  }, [dateFormat, hour24Clock, zone]);
};
