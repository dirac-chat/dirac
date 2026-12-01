import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Switch, Text } from 'folds';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { SettingTile } from '../setting-tile';
import { usePackUploadClient } from '../../hooks/usePackClient';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import {
  preparePackMedia,
  PreparedPackMedia,
  PackPreparationOptions,
} from '../../utils/media/preparePackMedia';
import { PackUploadSession } from '../../utils/media/uploadPackMedia';
import { PackImage } from '../../plugins/custom-emoji';
import { bytesToSize } from '../../utils/common';

export function PackOptimizationSwitch() {
  const [enabled, setEnabled] = useSetting(settingsAtom, 'optimizePackImages');
  return (
    <SettingTile
      title="Optimize emojis & stickers"
      description="Reduce upload size while keeping transparency and animation. Applies to newly selected files."
      after={
        <Switch
          aria-label="Optimize emojis & stickers"
          variant="Primary"
          value={enabled}
          onChange={setEnabled}
        />
      }
    />
  );
}

export const packOptimizationLabel = (media: PreparedPackMedia) => {
  if (media.outcome === 'optimized')
    return `Optimized · ${bytesToSize(media.originalSize)} → ${bytesToSize(media.file.size)}`;
  if (media.outcome === 'efficient') return 'Already efficient';
  return media.reason ? `Original retained · ${media.reason}` : 'Original retained';
};

export type PackUploadItem = {
  id: string;
  file: File;
  optimize: boolean;
  usage: PackPreparationOptions['usage'];
};

export function PackUpload({
  item,
  session,
  onComplete,
  onRemove,
}: {
  item: PackUploadItem;
  session: PackUploadSession;
  onComplete: (id: string, image: PackImage, media: PreparedPackMedia) => void;
  onRemove: (id: string) => void;
}) {
  const uploadClient = usePackUploadClient();
  const authentication = useMediaAuthentication();
  const config = useMediaConfig();
  const maxBytes = config['m.upload.size'] || Infinity;
  const [status, setStatus] = useState('Preparing…');
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const completeRef = useRef(onComplete);
  completeRef.current = onComplete;
  const preparation = useRef<PreparedPackMedia>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    setStatus('Preparing…');
    const run = async () => {
      const media =
        preparation.current ??
        (await preparePackMedia(item.file, { ...item, signal: controller.signal }));
      controller.signal.throwIfAborted();
      preparation.current = media;
      setStatus('Uploading…');
      const image = await session.upload(uploadClient, media, {
        controller,
        authentication,
        maxBytes,
        onProgress: (percent) => {
          if (!controller.signal.aborted) setStatus(`Uploading… ${percent}%`);
        },
      });
      controller.signal.throwIfAborted();
      completeRef.current(item.id, image, media);
    };
    run().catch((err: unknown) => {
      if (!controller.signal.aborted)
        setError(err instanceof Error ? err.message : 'Upload failed');
    });
    return () => controller.abort();
  }, [item, uploadClient, session, authentication, maxBytes, attempt]);
  return (
    <Box direction="Column" gap="200">
      <Text size="T300">{item.file.name}</Text>
      <Text size="T200" role="status">
        {error ?? status}
      </Text>
      <Box gap="200">
        {error && (
          <Button size="300" onClick={() => setAttempt((a) => a + 1)}>
            <Text size="B300">Retry</Text>
          </Button>
        )}
        <Button size="300" variant="Secondary" onClick={() => onRemove(item.id)}>
          <Text size="B300">Cancel</Text>
        </Button>
      </Box>
    </Box>
  );
}
