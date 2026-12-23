import React, { useId } from 'react';
import { Box, Button, Chip, Input, Scroll, Switch, Text } from 'folds';

import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingSwitch, SettingTile } from '../../../components/setting-tile';
import { useSetting, useSetSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { useAppBackend } from '../../../components/BackendLoader';
import { PrefetchSettingsSection } from './Prefetch';
import {
  COMPRESSION_CATEGORIES,
  DEFAULT_IMAGE_COMPRESSION_SETTINGS,
} from '../../../utils/media/compression/constants';
import {
  CATEGORY_DISPLAY_NAME,
  CompressionCategory,
  CompressionQualityPreset,
} from '../../../utils/media/compression/types';

const PRESET_LABEL: Record<CompressionQualityPreset, string> = {
  smaller: 'Smaller',
  balanced: 'Balanced',
  higher: 'Higher quality',
};

const CATEGORY_HINT: Record<CompressionCategory, string> = {
  lossy: 'Photos and other lossy images (JPEG, lossy WebP, AVIF) → recompressed JPEG.',
  lossless: 'Screenshots and flat graphics (PNG, BMP, lossless WebP) → JPEG.',
  transparent: 'Images with transparency → downscaled, kept lossless (PNG).',
  animated: 'GIF / APNG / animated WebP → animated WebP.',
};

function QualityPreset() {
  const [quality, setQuality] = useSetting(settingsAtom, 'imageCompression');
  return (
    <Box gap="100" wrap="Wrap">
      {(Object.keys(PRESET_LABEL) as CompressionQualityPreset[]).map((preset) => (
        <Chip
          key={preset}
          variant={quality.quality === preset ? 'Primary' : 'SurfaceVariant'}
          radii="Pill"
          onClick={() => setQuality({ ...quality, quality: preset })}
        >
          <Text size="B300">{PRESET_LABEL[preset]}</Text>
        </Chip>
      ))}
    </Box>
  );
}

function CategoryRow({ category }: { category: CompressionCategory }) {
  const id = useId();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [compression, setCompression] = useSetting(settingsAtom, 'imageCompression');
  const cat = compression.categories[category];
  const autoOn = cat.autoAboveMib !== null;

  const patch = (next: Partial<typeof cat>) =>
    setCompression({
      ...compression,
      categories: {
        ...compression.categories,
        [category]: { ...cat, ...next },
      },
    });

  let echo = `Over ${cat.askAboveMib} MiB: ask.`;
  if (!cat.enabled) {
    echo = 'Off — never compressed.';
  } else if (autoOn) {
    echo = `Over ${cat.askAboveMib} MiB: ask · Over ${cat.autoAboveMib} MiB: compress automatically.`;
  }

  const thresholds = cat.enabled && (
    <Box gap="300" wrap="Wrap" style={{ marginTop: 8 }}>
      <Box direction="Column" gap="100" style={{ minWidth: 120 }}>
        <Text id={`${id}ask`} size="T200" priority="300">
          Ask above (MiB)
        </Text>
        <Input
          aria-labelledby={`${id}title ${id}ask`}
          type="number"
          variant="Secondary"
          radii="300"
          defaultValue={String(cat.askAboveMib)}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            const v = Number(e.target.value);
            if (!Number.isNaN(v) && v > 0) patch({ askAboveMib: v });
          }}
        />
      </Box>
      <Box
        direction="Column"
        gap="100"
        style={phone ? { minWidth: 160, flexBasis: '100%' } : { minWidth: 160 }}
      >
        <Box alignItems="Center" gap="200">
          <Switch
            aria-labelledby={`${id}title ${id}auto`}
            variant="Primary"
            value={autoOn}
            onChange={(v) =>
              patch({
                autoAboveMib: v
                  ? DEFAULT_IMAGE_COMPRESSION_SETTINGS.categories[category].askAboveMib * 2
                  : null,
              })
            }
          />
          <Text id={`${id}auto`} size="T200" priority="300">
            Compress automatically above (MiB)
          </Text>
        </Box>
        {autoOn && (
          <Input
            aria-labelledby={`${id}title ${id}auto`}
            type="number"
            variant="Secondary"
            radii="300"
            defaultValue={String(cat.autoAboveMib ?? '')}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              const v = Number(e.target.value);
              if (!Number.isNaN(v) && v > 0) patch({ autoAboveMib: v });
            }}
          />
        )}
      </Box>
    </Box>
  );

  return (
    <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
      <SettingTile
        title={`${CATEGORY_DISPLAY_NAME[category]} images`}
        titleId={`${id}title`}
        description={`${CATEGORY_HINT[category]} ${echo}`}
        after={
          <SettingSwitch
            variant="Primary"
            value={cat.enabled}
            onChange={(v) => patch({ enabled: v })}
          />
        }
      >
        {!phone && thresholds}
      </SettingTile>
      {/* On a phone the thresholds take the card's whole width, below the switch. */}
      {phone && thresholds}
    </SequenceCard>
  );
}

function CompressionSettings() {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [compression, setCompression] = useSetting(settingsAtom, 'imageCompression');
  const resetCompression = useSetSetting(settingsAtom, 'imageCompression');

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Image compression</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Compress images on upload"
          description="Opt-in. Shrinks large images before sending to save space and load faster. You're asked before anything lossy happens."
          after={
            <SettingSwitch
              variant="Primary"
              value={compression.enabled}
              onChange={(v) => setCompression({ ...compression, enabled: v })}
            />
          }
        />
      </SequenceCard>

      {compression.enabled && (
        <>
          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              stackActions={phone}
              title="Quality"
              description="Applies to every category."
              after={<QualityPreset />}
            />
          </SequenceCard>

          {COMPRESSION_CATEGORIES.map((category) => (
            <CategoryRow key={category} category={category} />
          ))}

          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              title="Always ask for very large resolutions"
              description="Force the compression prompt for images above ~8000px or 24MP, regardless of file size."
              after={
                <SettingSwitch
                  variant="Primary"
                  value={compression.resolutionRedFlag}
                  onChange={(v) => setCompression({ ...compression, resolutionRedFlag: v })}
                />
              }
            />
          </SequenceCard>

          <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
            <SettingTile
              title="Reset to defaults"
              description="Restore all compression thresholds and quality settings."
              after={
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  onClick={() => resetCompression(DEFAULT_IMAGE_COMPRESSION_SETTINGS)}
                >
                  <Text size="B300">Reset</Text>
                </Button>
              }
            />
          </SequenceCard>
        </>
      )}
    </Box>
  );
}

function MetadataPrivacy() {
  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Privacy</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Location data is always removed"
          description="GPS/location metadata is stripped from every image you send — losslessly, with no re-encoding. Camera details and embedded character-card / generation data are kept. This is always on."
        />
      </SequenceCard>
    </Box>
  );
}

type MediaUploadsProps = {
  requestClose: () => void;
};
export function MediaUploads({ requestClose }: MediaUploadsProps) {
  const prefetch = useAppBackend().capabilities.includes('mediaPrefetch');
  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Media & Uploads
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              {prefetch && <PrefetchSettingsSection />}
              <CompressionSettings />
              <MetadataPrivacy />
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
