import React, { useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import {
  COMPRESSION_CATEGORIES,
  CategoryThresholdSetting,
  CompressionCategory,
} from '../../../utils/media/compression/types';
import { DEFAULT_IMAGE_COMPRESSION_SETTINGS } from '../../../utils/media/compression/constants';
import { Act, Option, Pick, Segments } from '../controls';
import { Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../store';
import * as css from './media.css';

const KINDS: Record<CompressionCategory, string> = {
  lossy: 'Photos',
  lossless: 'Screenshots and drawings',
  transparent: 'Pictures with see-through parts',
  animated: 'Animations',
};

const NEVER = 'never';
const sizeKey = (ask: number, auto: number | null) => `${ask} ${auto ?? ''}`;
const SIZES: [string, number, number | null][] = [
  ['Ask from 2 MB', 2, null],
  ['Ask from 3.5 MB', 3.5, null],
  ['Ask from 4 MB', 4, null],
  ['Ask from 6 MB', 6, null],
  ['Always from 8 MB', 8, 8],
];
const USUAL: Option[] = [
  { value: NEVER, label: 'Never' },
  ...SIZES.map(([label, ask, auto]) => ({ value: sizeKey(ask, auto), label })),
];

/** What is chosen for a kind of picture; numbers set before are a choice of their own. */
export const sizeChoice = ({
  enabled,
  askAboveMib,
  autoAboveMib,
}: CategoryThresholdSetting): { value: string; options: Option[] } => {
  if (!enabled) return { value: NEVER, options: USUAL };
  const value = sizeKey(askAboveMib, autoAboveMib);
  if (USUAL.some((option) => option.value === value)) return { value, options: USUAL };
  const label =
    autoAboveMib === null
      ? `Ask from ${askAboveMib} MB`
      : `Ask from ${askAboveMib} MB, always from ${autoAboveMib} MB`;
  return { value, options: [{ value, label }, ...USUAL] };
};

export const withSizeChoice = (
  now: CategoryThresholdSetting,
  choice: string
): CategoryThresholdSetting => {
  if (choice === NEVER) return { ...now, enabled: false };
  const [ask, auto] = choice.split(' ');
  return { enabled: true, askAboveMib: Number(ask), autoAboveMib: auto ? Number(auto) : null };
};

/** What Dirac does with large pictures before it sends them. */
export function ShrinkSettings() {
  const [compression, setCompression] = useSetting('imageCompression');
  const [open, setOpen] = useState(false);
  const { categories } = compression;
  const usual: typeof compression = {
    ...DEFAULT_IMAGE_COMPRESSION_SETTINGS,
    enabled: compression.enabled,
  };
  const changed =
    compression.quality !== usual.quality ||
    compression.resolutionRedFlag !== usual.resolutionRedFlag ||
    COMPRESSION_CATEGORIES.some(
      (kind) => sizeChoice(categories[kind]).value !== sizeChoice(usual.categories[kind]).value
    );
  return (
    <Section title="Sending">
      <Toggle
        s="compress"
        value={compression.enabled}
        onChange={(enabled) => setCompression({ ...compression, enabled })}
      />
      {compression.enabled && (
        <>
          <Row s="compressQuality" below>
            <Segments
              label="Quality"
              value={compression.quality}
              options={[
                { value: 'smaller', label: 'Smaller' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'higher', label: 'Better' },
              ]}
              onChange={(quality) => setCompression({ ...compression, quality })}
            />
          </Row>
          <Spot s="compressKinds">
            <Row title="From which size" note="For each kind of picture.">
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
            {open &&
              COMPRESSION_CATEGORIES.map((kind) => (
                <Row key={kind} title={KINDS[kind]}>
                  <Pick
                    label={KINDS[kind]}
                    {...sizeChoice(categories[kind])}
                    onChange={(choice) =>
                      setCompression({
                        ...compression,
                        categories: {
                          ...categories,
                          [kind]: withSizeChoice(categories[kind], choice),
                        },
                      })
                    }
                  />
                </Row>
              ))}
          </Spot>
          <Toggle
            s="compressHuge"
            value={compression.resolutionRedFlag}
            onChange={(resolutionRedFlag) => setCompression({ ...compression, resolutionRedFlag })}
          />
          {changed && (
            <Row title="Back to how it was at first" note="Quality and sizes.">
              <Act onClick={() => setCompression(usual)} label="Reset quality and sizes">
                Reset
              </Act>
            </Row>
          )}
        </>
      )}
    </Section>
  );
}
