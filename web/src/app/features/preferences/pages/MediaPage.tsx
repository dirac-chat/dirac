import React, { useId } from 'react';
import { Text } from 'folds';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { Option, RadioGroup, Segments, radioTab } from '../controls';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Mark, Row, Section, Toggle } from '../rows';
import { settings, useSetting, type SettingValue } from '../../../state/preferences';
import { usePrefetch } from '../usePrefetch';
import * as levels from '../levels.css';
import * as css from './loading.css';
import { ShrinkSettings } from './ShrinkSettings';

function LoadingSettings() {
  const [load] = useSetting('mediaAutoLoad');
  const { offered, state } = usePrefetch();
  const follow = useFollow();
  // Only Android tells its apps what kind of network it is on.
  const id = useId();
  const tellsWifi = usePlatform() === 'android';
  const modes: Option<SettingValue<'mediaAutoLoad'>>[] = [
    { value: 'always', label: 'Always' },
    ...(tellsWifi
      ? [
          {
            value: 'unmetered' as const,
            label: 'On Wi-Fi',
            note: 'If a network counts toward your data limit, tap each item to load it.',
          },
        ]
      : []),
    {
      value: 'never',
      label: 'Never in messages',
      note: 'Tap or click a picture, video, sticker or link preview to load it. Custom emoji still show.',
    },
    {
      value: 'nothing',
      label: 'Never, even for profiles',
      note: 'Also hides profile, room and space pictures and banners. Custom emoji appear as names.',
    },
  ];
  const shown = !tellsWifi && load === 'unmetered' ? 'always' : load;
  const title = 'Load pictures and videos automatically';
  const prefetches = state?.settings.enabled ? 'On' : 'Off';
  return (
    <Section title="Loading" mark={<Mark kind="device" />}>
      <Row
        s="autoLoad"
        under={
          <RadioGroup label={title} className={css.Modes}>
            {modes.map(({ value, label, note }) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={value === shown}
                aria-labelledby={`${id}-${value}`}
                aria-describedby={note && `${id}-${value}-note`}
                tabIndex={radioTab(value === shown)}
                className={css.Mode}
                // Chosen here, the question at the first start has its answer.
                onClick={() =>
                  settings.setAll({ mediaAutoLoad: value, mediaAutoLoadAnswered: true })
                }
              >
                <span className={css.Words}>
                  <Text as="span" size="T300" id={`${id}-${value}`}>
                    {label}
                  </Text>
                  {note && (
                    <Text as="span" size="T200" priority="300" id={`${id}-${value}-note`}>
                      {note}
                    </Text>
                  )}
                </span>
                <span className={levels.Dot} />
              </button>
            ))}
          </RadioGroup>
        }
      />
      {offered && (
        <LinkRow
          title="Fetch pictures as they arrive"
          shown={state && prefetches}
          onClick={() => follow({ page: 'storage', at: 'prefetch' }, 'autoLoad')}
        />
      )}
    </Section>
  );
}

export function MediaPage() {
  const [thumbnails, setThumbnails] = useSetting('pictureThumbnails');
  const [whole, setWhole] = useSetting('pictureShrink');
  const [swap, setSwap] = useSetting('pictureHoverFit');
  const [inARow, setInARow] = useSetting('pictureRows');
  const hovers = useMediaQuery('(any-hover: hover)');

  return (
    <>
      <LoadingSettings />
      <Section title="In chats">
        <Toggle s="thumbnails" value={thumbnails} onChange={setThumbnails} />
        <Row s="fit" below>
          <Segments
            label="Pictures"
            value={whole ? 'whole' : 'fill'}
            options={[
              { value: 'whole', label: 'Show whole' },
              { value: 'fill', label: 'Fill the frame' },
            ]}
            onChange={(fit) => setWhole(fit === 'whole')}
          />
        </Row>
        {hovers && (
          <Toggle
            s="fitHover"
            title={whole ? 'Fill the frame on hover' : 'Show the whole picture on hover'}
            value={swap}
            onChange={setSwap}
          />
        )}
        <Row s="grouped" below>
          <Segments
            label="Several pictures in a row"
            value={inARow}
            options={[
              { value: 'row', label: 'One line' },
              { value: 'wrapped', label: 'Several lines' },
              { value: 'separate', label: 'Separately' },
            ]}
            onChange={setInARow}
          />
        </Row>
      </Section>
      <ShrinkSettings />
    </>
  );
}
