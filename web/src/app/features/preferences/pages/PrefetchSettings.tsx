import React from 'react';
import type { PrefetchPause, PrefetchPeriod } from '../../../../backend/protocol.gen';
import { timeDateAndTime } from '../../../utils/time';
import { Option, Pick } from '../controls';
import { Row, Section, Toggle } from '../rows';
import { useSetting } from '../../../state/preferences';
import { GB, MB, shownSize, sizeOptions } from '../sizes';
import type { Prefetch } from '../usePrefetch';
import { Problem } from '../useAct';

const NONE = 'none';

const PERIODS: PrefetchPeriod[] = ['hour', 'day', 'week', 'month'];
const PERIOD_NAMES: Record<PrefetchPeriod, string> = {
  hour: 'an hour',
  day: 'a day',
  week: 'a week',
  month: 'a month',
};
const LIMITS: [number, PrefetchPeriod][] = [
  [100 * MB, 'day'],
  [500 * MB, 'day'],
  [1 * GB, 'month'],
  [5 * GB, 'month'],
  [20 * GB, 'month'],
];
const limitKey = (bytes: number | undefined, period: PrefetchPeriod) =>
  bytes === undefined ? NONE : `${bytes} ${period}`;
const limitOption = ([bytes, period]: [number, PrefetchPeriod]): Option => ({
  value: limitKey(bytes, period),
  label: `${shownSize(bytes)} ${PERIOD_NAMES[period]}`,
});

/** Pictures fetched as they arrive, and how much of the disk and network they may use. */
export function PrefetchSection({ prefetch }: { prefetch: Prefetch }) {
  const [hour24Clock] = useSetting('clock24');
  const [dateFormat] = useSetting('dateFormat');
  const [timeZone] = useSetting('timeZone');
  const { state, change, problem } = prefetch;
  if (!state) return problem ? <Problem>{problem}</Problem> : null;
  const { settings, used } = state;
  const { networkLimit, networkPeriod } = settings;

  const paused = (pause: PrefetchPause): string => {
    if (pause.t === 'metered') return 'Waiting for a network that is not metered.';
    if (pause.t === 'battery') return 'Waiting for the battery to charge.';
    const until = timeDateAndTime(pause.until, dateFormat, hour24Clock, timeZone || undefined);
    return `Network limit reached. Automatic downloads resume ${until}.`;
  };
  const limitNow = limitKey(networkLimit, networkPeriod);
  const limits = LIMITS.some(([bytes, period]) => limitKey(bytes, period) === limitNow)
    ? LIMITS
    : [...LIMITS, [networkLimit ?? 0, networkPeriod] as [number, PrefetchPeriod]];

  return (
    <Section title="Fetch ahead" note="Applies only to new pictures and videos.">
      <Toggle
        s="prefetch"
        value={settings.enabled}
        onChange={(enabled) => change({ enabled })}
        under={problem && <Problem>{problem}</Problem>}
      />
      {settings.enabled && (
        <>
          <Row
            s="prefetchSpace"
            note="When the cache fills up, Dirac removes the oldest pictures first."
          >
            <Pick
              label="Storage for pictures"
              value={String(settings.pictureStorage)}
              options={sizeOptions(
                [500 * MB, 1 * GB, 2 * GB, 5 * GB, 10 * GB],
                settings.pictureStorage
              )}
              onChange={(bytes) => change({ pictureStorage: Number(bytes) })}
            />
          </Row>
          <Row s="prefetchLargest">
            <Pick
              label="Largest picture"
              value={settings.pictureLimit === undefined ? NONE : String(settings.pictureLimit)}
              options={[
                { value: NONE, label: 'No limit' },
                ...sizeOptions([5 * MB, 10 * MB, 25 * MB], settings.pictureLimit),
              ]}
              onChange={(bytes) =>
                change({ pictureLimit: bytes === NONE ? undefined : Number(bytes) })
              }
            />
          </Row>
          <Toggle
            s="prefetchVideos"
            value={settings.videos}
            onChange={(videos) => change({ videos })}
          />
          {settings.videos && (
            <>
              <Row title="Largest video">
                <Pick
                  label="Largest video"
                  value={String(settings.videoLimit)}
                  options={sizeOptions([25 * MB, 50 * MB, 100 * MB], settings.videoLimit)}
                  onChange={(bytes) => change({ videoLimit: Number(bytes) })}
                />
              </Row>
              <Row title="Storage for videos">
                <Pick
                  label="Storage for videos"
                  value={String(settings.videoStorage)}
                  options={sizeOptions([2 * GB, 5 * GB, 20 * GB], settings.videoStorage)}
                  onChange={(bytes) => change({ videoStorage: Number(bytes) })}
                />
              </Row>
            </>
          )}
          <Row
            s="prefetchLimit"
            note={
              state.paused
                ? paused(state.paused)
                : `${shownSize(used)} received this ${networkPeriod}.`
            }
          >
            <Pick
              label="Network limit"
              value={limitNow}
              options={[{ value: NONE, label: 'No limit' }, ...limits.map(limitOption)]}
              onChange={(choice) => {
                const [bytes, period] = choice.split(' ');
                change(
                  choice === NONE
                    ? { networkLimit: undefined }
                    : {
                        networkLimit: Number(bytes),
                        networkPeriod: PERIODS.find((one) => one === period) ?? networkPeriod,
                      }
                );
              }}
            />
          </Row>
          <Toggle
            s="prefetchPublic"
            value={settings.largePublicRooms}
            onChange={(largePublicRooms) => change({ largePublicRooms })}
          />
        </>
      )}
    </Section>
  );
}
