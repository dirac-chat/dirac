import React, { useEffect, useMemo, useState } from 'react';
import { Text } from 'folds';
import type { DateFormat } from '../../../state/settings';
import { inZone, utcOffsetLabel } from '../../../utils/time';
import {
  TimeZoneOption,
  matchesTimeZone,
  systemTimeZone,
  timeZoneOptions,
} from '../../../utils/timeZones';
import { Option, Pick, PickFromMany, TextValue } from '../controls';
import { Row } from '../rows';
import { useSay } from '../said';
import { settings, useSetting } from '../../../state/preferences';
import { MAX_TEXT } from '../../../state/preferences/table';
import * as css from './appearance.css';

const FORMATS: DateFormat[] = [
  'D MMM YYYY',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'YYYY/MM/DD',
  'YYYY-MM-DD',
];
const OWN = 'own';

const PARTS: [string, string][] = [
  ['D, DD', 'day'],
  ['ddd, dddd', 'weekday'],
  ['M, MM', 'month as a number'],
  ['MMM, MMMM', 'month as a word'],
  ['YY, YYYY', 'year'],
  ['[at]', 'any words, in brackets'],
];

/** How dates are written: one of the usual ways, or a pattern of one's own. */
export function DatesSetting({ now }: { now: number }) {
  const [format, setFormat] = useSetting('dateFormat');
  const [timeZone] = useSetting('timeZone');
  const usual = (FORMATS as string[]).includes(format);
  const [choseOwn, setOwn] = useState(false);
  const own = choseOwn || !usual;
  const [typed, setTyped] = useState(format);
  const say = useSay();
  // Another window may change it while this page is open.
  useEffect(() => setTyped(format), [format]);
  const show = (pattern: string) => inZone(now, timeZone || undefined).format(pattern);
  const wanted = typed.trim();
  let problem: string | undefined;
  if (!wanted) problem = 'Write a pattern, or choose one of the usual ones.';
  else if (wanted.length > MAX_TEXT) problem = `A pattern has at most ${MAX_TEXT} characters.`;
  return (
    <Row
      s="dates"
      under={
        own && (
          <>
            <TextValue
              label="Your own pattern"
              value={format}
              placeholder="D MMM YYYY"
              problem={problem}
              note={!problem && `Shows as ${show(wanted)}`}
              onChange={setTyped}
              onSave={(pattern) => {
                if (problem) return;
                setFormat(pattern);
                // The page itself says so of what the device could not keep.
                if (settings.device.keepsAll) say('Saved');
              }}
            />
            <dl className={css.Tokens}>
              {PARTS.map(([token, words]) => (
                <div key={token} className={css.Token}>
                  <dt className={css.TokenName}>
                    <Text as="span" size="T200">
                      {token}
                    </Text>
                  </dt>
                  <dd style={{ margin: 0 }}>
                    <Text as="span" size="T200" priority="300">
                      {words}
                    </Text>
                  </dd>
                </div>
              ))}
            </dl>
          </>
        )
      }
    >
      <Pick
        label="Dates"
        value={own ? OWN : format}
        options={[
          ...FORMATS.map((pattern) => ({ value: pattern as string, label: show(pattern) })),
          { value: OWN, label: 'Your own pattern' },
        ]}
        onChange={(next) => {
          setOwn(next === OWN);
          if (next === OWN) setTyped(format);
          else setFormat(next);
        }}
      />
    </Row>
  );
}

const zoneName = (zone: string) => zone.replace(/_/g, ' ');

/** The zone every time is shown in; without a choice, the system's. */
export function TimeZoneSetting({ now }: { now: number }) {
  const [zone, setZone] = useSetting('timeZone');
  const { options, byZone } = useMemo(() => {
    const zones = timeZoneOptions(now);
    const system = systemTimeZone();
    return {
      byZone: new Map(zones.map((one) => [one.zone, one])),
      options: [
        { value: '', label: 'Same as the system', note: system && zoneName(system) },
        ...zones.map(
          (one): Option => ({ value: one.zone, label: zoneName(one.zone), note: one.offset })
        ),
      ],
    };
    // Offsets as they are when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const find = (option: Option, query: string) => {
    const known = byZone.get(option.value);
    const words: TimeZoneOption = known ?? {
      zone: `${option.label} ${option.note ?? ''}`,
      offset: '',
      offsetMinutes: 0,
    };
    return matchesTimeZone(words, query);
  };
  return (
    <Row s="timeZone" note={zone ? utcOffsetLabel(now, zone) : undefined}>
      <PickFromMany
        label="Time zone"
        value={zone}
        shown={zone ? zoneName(zone) : undefined}
        options={options}
        placeholder="City or offset"
        find={find}
        onChange={setZone}
      />
    </Row>
  );
}
