import React, { useState } from 'react';
import { Text } from 'folds';
import type { MessageSpacing } from '../../../state/settings';
import { inZone } from '../../../utils/time';
import type { PageProps } from '../SettingsPlace';
import { RadioGroup, Segments, Stepper, radioTab } from '../controls';
import { Mark, Row, Section, Spot, Toggle } from '../rows';
import { SettingValues, useSetting } from '../store';
import { ChatPreview } from './ChatPreview';
import { DatesSetting, TimeZoneSetting } from './DatesSetting';
import { ThemePicture } from './ThemePicture';
import * as css from './appearance.css';

const THEMES: { theme: SettingValues['theme']; name: string }[] = [
  { theme: 'system', name: 'System' },
  { theme: 'light', name: 'Light' },
  { theme: 'dark', name: 'Dark' },
];
const SPACING: MessageSpacing[] = ['0', '100', '200', '300', '400', '500'];
const SPACING_NAMES = ['None', 'Tiny', 'Small', 'Medium', 'Normal', 'Large'];
const ZOOMS = [75, 80, 90, 100, 110, 120, 133, 150];

function ThemeSetting() {
  const [chosen, setTheme] = useSetting('theme');
  return (
    <Spot s="theme">
      <RadioGroup label="Theme" className={css.Tiles}>
        {THEMES.map(({ theme, name }) => (
          <button
            key={theme}
            type="button"
            role="radio"
            aria-checked={chosen === theme}
            tabIndex={radioTab(chosen === theme)}
            className={css.Tile}
            onClick={() => setTheme(theme)}
          >
            <ThemePicture kind={theme} />
            <Text as="span" size="T300">
              {name}
            </Text>
          </button>
        ))}
      </RadioGroup>
    </Spot>
  );
}

function ZoomSetting() {
  const [zoom, setZoom] = useSetting('zoom');
  // A size set before may lie between two steps.
  const less = ZOOMS.filter((step) => step < zoom).pop();
  const more = ZOOMS.find((step) => step > zoom);
  return (
    <Row s="zoom">
      <Stepper
        label="Size of everything"
        shown={`${zoom}%`}
        less={less === undefined ? undefined : () => setZoom(less)}
        more={more === undefined ? undefined : () => setZoom(more)}
      />
    </Row>
  );
}

export function AppearancePage({ who }: PageProps) {
  const [gray, setGray] = useSetting('monochrome');
  const [layout, setLayout] = useSetting('messageLayout');
  const [spacing, setSpacing] = useSetting('messageSpacing');
  const [colors, setColors] = useSetting('pictureNameColors');
  const [hour24, setHour24] = useSetting('hour24Clock');
  const [zone] = useSetting('timeZone');
  const spacingAt = SPACING.indexOf(spacing);
  const [now] = useState(Date.now);
  const clock = inZone(now, zone || undefined);

  return (
    <>
      <Section title="Theme">
        <ThemeSetting />
        <Toggle s="monochrome" value={gray} onChange={setGray} />
      </Section>

      <Section title="Messages">
        <ChatPreview who={who} />
        <Row s="layout">
          <Segments
            label="Layout"
            value={layout}
            options={[
              { value: 'modern', label: 'Modern' },
              { value: 'compact', label: 'Compact' },
            ]}
            onChange={setLayout}
          />
        </Row>
        <Row s="spacing">
          <Stepper
            label="Space between messages"
            shown={SPACING_NAMES[spacingAt]}
            less={spacingAt > 0 ? () => setSpacing(SPACING[spacingAt - 1]) : undefined}
            more={
              spacingAt < SPACING.length - 1 ? () => setSpacing(SPACING[spacingAt + 1]) : undefined
            }
          />
        </Row>
        <Toggle s="nameColors" value={colors} onChange={setColors} />
      </Section>

      <Section title="Date and time">
        <Row s="clock">
          <Segments
            label="Clock"
            value={hour24 ? '24' : '12'}
            options={[
              { value: '12', label: clock.format('h:mm A') },
              { value: '24', label: clock.format('HH:mm') },
            ]}
            onChange={(value) => setHour24(value === '24')}
          />
        </Row>
        <DatesSetting now={now} />
        <TimeZoneSetting now={now} />
      </Section>

      <Section
        title="Size"
        mark={<Mark kind="device" />}
        note="Screens differ, so each device has its own."
      >
        <ZoomSetting />
      </Section>
    </>
  );
}
