import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Switch, Text } from 'folds';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { SettingTile } from '../setting-tile';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { useUploader } from '../../utils/upload';
import { prepareAvatarMedia } from '../../utils/media/prepareAvatarMedia';
import { PreparedPackMedia } from '../../utils/media/preparePackMedia';
import { seedAvatarMedia } from '../../utils/media/loadAvatarMedia';
import { avatarGeneration, avatarSessionActive } from '../../utils/media/avatarSession';
import { bytesToSize } from '../../utils/common';

export type AvatarUploadItem = { id: string; file: File; optimize: boolean };
export const avatarPreparationLabel = (media: PreparedPackMedia) => {
  if (media.outcome === 'optimized')
    return `Optimized · ${bytesToSize(media.originalSize)} → ${bytesToSize(media.file.size)}`;
  if (media.outcome === 'efficient') return 'Already efficient';
  return `Original retained${media.reason ? ` · ${media.reason}` : ''}`;
};

export function AvatarOptimizationSwitch() {
  const [enabled, setEnabled] = useSetting(settingsAtom, 'optimizeAvatars');
  return (
    <SettingTile
      title="Optimize profile pictures"
      description="Reduce upload size while keeping transparency and animation. Applies to newly selected files."
      after={
        <Switch
          aria-label="Optimize profile pictures"
          variant="Primary"
          value={enabled}
          onChange={setEnabled}
        />
      }
    />
  );
}

export function AvatarUpload({
  item,
  onComplete,
  onRemove,
}: {
  item: AvatarUploadItem;
  onComplete: (mxc: string, label: string) => Promise<void> | void;
  onRemove: () => void;
}) {
  const mx = useMediaClient();
  const uploader = useUploader();
  // Every homeserver this app works with serves media to logged-in users only.
  const authentication = true;
  const maxBytes = useMediaConfig()['m.upload.size'] || Infinity;
  const [status, setStatus] = useState('Preparing…');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const prepared = useRef<PreparedPackMedia>(undefined);
  const uploaded = useRef<string>(undefined);
  const complete = useRef(onComplete);
  complete.current = onComplete;
  useEffect(() => {
    const controller = new AbortController();
    const generation = avatarGeneration();
    const check = () => {
      controller.signal.throwIfAborted();
      if (!avatarSessionActive(mx, generation)) throw new Error('Avatar session ended');
    };
    setError(undefined);
    setSaving(false);
    const run = async () => {
      check();
      const media =
        prepared.current ??
        (await prepareAvatarMedia(item.file, {
          optimize: item.optimize,
          signal: controller.signal,
        }));
      check();
      prepared.current = media;
      if (media.file.size > maxBytes)
        throw new Error('File exceeds the server upload limit. Choose a smaller image.');
      if (!uploaded.current) {
        setStatus('Uploading…');
        const task = uploader(media.file, {
          mimeType: media.info.mimetype || media.file.type,
          onProgress: ({ loaded, total }) => {
            if (controller.signal.aborted || total <= 0) return;
            setStatus(`Uploading ${Math.floor((Math.min(loaded, total) / total) * 100)}%`);
          },
        });
        controller.signal.addEventListener('abort', task.cancel);
        const mxc = await task.promise;
        check();
        uploaded.current = mxc;
      }
      await seedAvatarMedia(mx, uploaded.current, media.file, authentication, generation);
      check();
      setSaving(true);
      setStatus('Saving…');
      await complete.current(uploaded.current, avatarPreparationLabel(media));
    };
    run().catch((failure: unknown) => {
      if (!controller.signal.aborted) {
        setSaving(false);
        setError(failure instanceof Error ? failure.message : 'Upload failed');
      }
    });
    return () => controller.abort();
  }, [item, mx, uploader, authentication, maxBytes, attempt]);
  return (
    <Box direction="Column" gap="200">
      <Text size="T300">{item.file.name}</Text>
      <Text size="T200" role="status">
        {error ?? status}
      </Text>
      <Box gap="200">
        {error && (
          <Button type="button" size="300" onClick={() => setAttempt((value) => value + 1)}>
            <Text>Retry</Text>
          </Button>
        )}
        <Button type="button" size="300" disabled={saving} onClick={onRemove}>
          <Text>Cancel</Text>
        </Button>
      </Box>
    </Box>
  );
}
