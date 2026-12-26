import React from 'react';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { Option, Segments } from '../controls';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Mark, Row, Section, Toggle } from '../rows';
import { settings, useSetting, type SettingValue } from '../../../state/preferences';
import { usePrefetch } from '../usePrefetch';
import { ShrinkSettings } from './ShrinkSettings';

const WHAT_WAITS =
  'When automatic loading is off, select pictures, videos, stickers and link previews in messages to load them. Profile pictures, banners and custom emoji still load automatically.';
const WHAT_WIFI_IS =
  '“On Wi-Fi” uses your phone’s data settings. If a hotspot counts toward your data limit, tap to load each picture or video.';

function LoadingSettings() {
  const [load] = useSetting('mediaAutoLoad');
  const { offered, state } = usePrefetch();
  const follow = useFollow();
  // Only Android tells its apps what kind of network it is on.
  const tellsWifi = usePlatform() === 'android';
  const modes: Option<SettingValue<'mediaAutoLoad'>>[] = [
    { value: 'always', label: 'Always' },
    ...(tellsWifi ? [{ value: 'unmetered' as const, label: 'On Wi-Fi' }] : []),
    { value: 'never', label: 'Never' },
  ];
  const prefetches = state?.settings.enabled ? 'On' : 'Off';
  return (
    <Section title="Loading" mark={<Mark kind="device" />}>
      <Row s="autoLoad" note={tellsWifi ? `${WHAT_WAITS} ${WHAT_WIFI_IS}` : WHAT_WAITS} below>
        <Segments
          label="Load pictures and videos automatically"
          value={!tellsWifi && load === 'unmetered' ? 'always' : load}
          options={modes}
          // Chosen here, the question at the first start has its answer.
          onChange={(mode) => settings.setAll({ mediaAutoLoad: mode, mediaAutoLoadAnswered: true })}
        />
      </Row>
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
