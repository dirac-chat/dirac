import React, { useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import {
  settings,
  useSetting,
  type CompressKind,
  type SettingName,
  type SettingValue,
} from '../../../state/preferences';
import { mibOf, sizeOf } from '../../../state/preferences/sizes';
import { definitionOf } from '../../../state/preferences/table';
import { Act, Option, Pick, Segments } from '../controls';
import { Row, Section, Spot, Toggle } from '../rows';
import * as css from './media.css';

const KIND_NAMES = [
  'compress.lossy',
  'compress.lossless',
  'compress.transparent',
  'compress.animated',
] as const;
type Kind = (typeof KIND_NAMES)[number];

const KINDS: Record<Kind, string> = {
  'compress.lossy': 'Photos',
  'compress.lossless': 'Screenshots and drawings',
  'compress.transparent': 'Images with transparency',
  'compress.animated': 'Animations',
};

const NEVER = 'never';
const sizeKey = (ask: number, auto: number | null) => `${ask} ${auto ?? ''}`;
const SIZES: [string, number, number | null][] = [
  ['Ask at 2 MiB', 2, null],
  ['Ask at 3.5 MiB', 3.5, null],
  ['Ask at 4 MiB', 4, null],
  ['Ask at 6 MiB', 6, null],
  ['Compress automatically at 8 MiB', 8, 8],
];
const USUAL: Option[] = [
  { value: NEVER, label: 'Never' },
  ...SIZES.map(([label, ask, auto]) => ({ value: sizeKey(ask, auto), label })),
];

/** What is chosen for a kind of picture; numbers set before are a choice of their own. */
export const sizeChoice = ({
  on,
  askAbove,
  autoAbove,
}: CompressKind): { value: string; options: Option[] } => {
  if (!on) return { value: NEVER, options: USUAL };
  const ask = mibOf(askAbove);
  const auto = autoAbove === null ? null : mibOf(autoAbove);
  const value = sizeKey(ask, auto);
  if (USUAL.some((option) => option.value === value)) return { value, options: USUAL };
  const label =
    auto === null
      ? `Ask at ${ask} MiB`
      : `Ask at ${ask} MiB, compress automatically at ${auto} MiB`;
  return { value, options: [{ value, label }, ...USUAL] };
};

export const withSizeChoice = (now: CompressKind, choice: string): CompressKind => {
  if (choice === NEVER) return { ...now, on: false };
  const [ask, auto] = choice.split(' ');
  return {
    on: true,
    askAbove: sizeOf(Number(ask)),
    autoAbove: auto ? sizeOf(Number(auto)) : null,
  };
};

function KindRow({ kind }: { kind: Kind }) {
  const [now, set] = useSetting(kind);
  return (
    <Row title={KINDS[kind]}>
      <Pick
        label={KINDS[kind]}
        {...sizeChoice(now)}
        onChange={(choice) => set(withSizeChoice(now, choice))}
      />
    </Row>
  );
}

const usualOf = <K extends SettingName>(name: K): SettingValue<K> => definitionOf(name).fallback();
const differs = (kind: Kind, now: CompressKind): boolean =>
  sizeChoice(now).value !== sizeChoice(usualOf(kind)).value;
const RESET = ['compress.quality', 'compress.askHuge', ...KIND_NAMES] as const;

/** Offers the usual quality and sizes once something else is chosen. */
function ResetRow() {
  const changed = [
    useSetting('compress.quality')[0] !== usualOf('compress.quality'),
    useSetting('compress.askHuge')[0] !== usualOf('compress.askHuge'),
    differs('compress.lossy', useSetting('compress.lossy')[0]),
    differs('compress.lossless', useSetting('compress.lossless')[0]),
    differs('compress.transparent', useSetting('compress.transparent')[0]),
    differs('compress.animated', useSetting('compress.animated')[0]),
  ].includes(true);
  if (!changed) return null;
  return (
    <Row title="Reset compression settings">
      <Act onClick={() => settings.reset([...RESET])} label="Reset compression settings">
        Reset
      </Act>
    </Row>
  );
}

/** What Dirac does with large pictures before it sends them. */
export function ShrinkSettings() {
  const [on, setOn] = useSetting('compress');
  const [quality, setQuality] = useSetting('compress.quality');
  const [huge, setHuge] = useSetting('compress.askHuge');
  const [open, setOpen] = useState(false);
  return (
    <Section title="Sending">
      <Toggle s="compress" value={on} onChange={setOn} />
      {on && (
        <>
          <Row s="compressQuality" below>
            <Segments
              label="Quality"
              value={quality}
              options={[
                { value: 'smaller', label: 'Smaller files' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'higher', label: 'Higher quality' },
              ]}
              onChange={setQuality}
            />
          </Row>
          <Spot s="compressKinds">
            <Row title="Compression thresholds">
              <button
                type="button"
                className={css.More}
                aria-expanded={open}
                aria-label={open ? 'Hide the sizes' : 'Change the sizes'}
                onClick={() => setOpen(!open)}
              >
                <Text as="span" size="T300" priority="300">
                  {open ? 'Less' : 'Change'}
                </Text>
                <Icon src={open ? Icons.ChevronTop : Icons.ChevronBottom} size="50" />
              </button>
            </Row>
            {open && KIND_NAMES.map((kind) => <KindRow key={kind} kind={kind} />)}
          </Spot>
          <Toggle s="compressHuge" value={huge} onChange={setHuge} />
          <ResetRow />
        </>
      )}
    </Section>
  );
}
