import React from 'react';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import type { MediaAutoLoadMode } from '../../../state/settings';
import { Option, Segments } from '../controls';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Mark, Row, Section, Toggle } from '../rows';
import { useSetting } from '../store';
import { usePrefetch } from '../usePrefetch';
import { ShrinkSettings } from './ShrinkSettings';

function LoadingSettings() {
  const [load, setLoad] = useSetting('mediaAutoLoad');
  const { offered, state } = usePrefetch();
  const follow = useFollow();
  // Only Android tells its apps what kind of network it is on.
  const tellsWifi = usePlatform() === 'android';
  const modes: Option<MediaAutoLoadMode>[] = [
    { value: 'always', label: 'Always' },
    ...(tellsWifi ? [{ value: 'unmetered' as const, label: 'On Wi-Fi' }] : []),
    { value: 'never', label: 'Never' },
  ];
  const prefetches = state?.settings.enabled ? 'On' : 'Off';
  return (
    <Section
      title="Loading"
      mark={<Mark kind="device" />}
      note="Each device has its own connection."
    >
      <Row s="autoLoad" below>
        <Segments
          label="Load pictures and videos"
          value={!tellsWifi && load === 'unmetered' ? 'always' : load}
          options={modes}
          onChange={setLoad}
        />
      </Row>
      {offered && (
        <LinkRow
          title="Fetch pictures as they arrive"
          note="And how much storage they may use."
          shown={state && prefetches}
          onClick={() => follow({ page: 'storage', at: 'prefetch' }, 'autoLoad')}
        />
      )}
    </Section>
  );
}

export function MediaPage() {
  const [thumbnails, setThumbnails] = useSetting('imageThumbnails');
  const [fit, setFit] = useSetting('imageFit');
  const [swap, setSwap] = useSetting('imageFitSwap');
  const [inARow, setInARow] = useSetting('imagesInARow');
  const hovers = useMediaQuery('(any-hover: hover)');

  return (
    <>
      <LoadingSettings />
      <Section title="In chats">
        <Toggle s="thumbnails" value={thumbnails} onChange={setThumbnails} />
        <Row s="fit" below>
          <Segments
            label="Pictures"
            value={fit}
            options={[
              { value: 'whole', label: 'Show whole' },
              { value: 'fill', label: 'Fill the frame' },
            ]}
            onChange={setFit}
          />
        </Row>
        {hovers && (
          <Toggle
            s="fitHover"
            title={
              fit === 'whole' ? 'Fill the frame under the pointer' : 'Show whole under the pointer'
            }
            value={swap}
            onChange={setSwap}
          />
        )}
        <Row s="grouped" below>
          <Segments
            label="Several pictures in a row"
            value={inARow}
            options={[
              { value: 'line', label: 'One line' },
              { value: 'lines', label: 'Several lines' },
              { value: 'apart', label: 'Apart' },
            ]}
            onChange={setInARow}
          />
        </Row>
      </Section>
      <ShrinkSettings />
    </>
  );
}
