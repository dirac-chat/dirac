/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { useEffect, useRef, useState } from 'react';
import { ImageUsage, PackImageReader } from '../../plugins/custom-emoji';
import { usePackUploadClient } from '../../hooks/usePackClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { getPackMedia, putPackMedia } from '../../utils/pack-media-store';
import { buildMediaCacheKey, getCachedMedia } from '../../utils/media-cache';
import { downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { preparePackMedia } from '../../utils/media/preparePackMedia';
import { PackUploadSession } from '../../utils/media/uploadPackMedia';
import { mergePackMediaInfo } from '../../utils/media/mergePackMediaInfo';
import { packOptimizationLabel } from './PackUpload';

export function useOptimizePack(
  canEdit: boolean,
  session: PackUploadSession,
  onResult: (shortcode: string, image: PackImageReader, label: string) => void
) {
  const uploadClient = usePackUploadClient();
  const authentication = useMediaAuthentication();
  const mediaConfig = useMediaConfig();
  const mounted = useRef(true);
  const allowed = useRef(canEdit);
  allowed.current = canEdit;
  const callback = useRef(onResult);
  callback.current = onResult;
  const active = useRef<AbortController>(undefined);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  // Keep only uploaded metadata, not source blobs, across runs in this editor.
  const completed = useRef(new Map<string, { image: PackImageReader; label: string }>());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!canEdit) active.current?.abort();
  }, [canEdit]);
  const start = async (images: { key: string; image: PackImageReader }[], usage: ImageUsage[]) => {
    if (!allowed.current || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    let failed = 0;
    let done = 0;
    try {
      for (const { key: shortcode, image } of images) {
        controller.signal.throwIfAborted();
        if (!allowed.current) break;
        setStatus(`Optimizing ${done + 1}/${images.length}: ${image.shortcode}`);
        try {
          const effectiveUsage = image.usage ?? usage;
          const key = JSON.stringify([image.url, effectiveUsage.slice().sort()]);
          let result = completed.current.get(key);
          if (!result) {
            const url = mxcUrlToHttp(uploadClient.media, image.url, authentication);
            if (!url) throw new Error('Invalid media URL');
            const blob =
              getCachedMedia('pack', buildMediaCacheKey({ url })) ??
              (await getPackMedia(image.url)) ??
              // The service worker adds the account's token to the request.
              (await downloadMedia(url, undefined, controller.signal));
            controller.signal.throwIfAborted();
            await putPackMedia(image.url, blob);
            const file = new File([blob], image.shortcode, {
              type: blob.type || image.info?.mimetype,
            });
            const prepared = await preparePackMedia(file, {
              usage: effectiveUsage,
              optimize: true,
              signal: controller.signal,
            });
            const uploaded = await session.upload(uploadClient, prepared, {
              controller,
              authentication,
              maxBytes: mediaConfig['m.upload.size'] || Infinity,
              existingMxc: prepared.file === file ? image.url : undefined,
            });
            result = {
              image: new PackImageReader(image.shortcode, uploaded.url, { info: uploaded.info }),
              label: packOptimizationLabel(prepared),
            };
            completed.current.set(key, result);
            completed.current.set(
              JSON.stringify([result.image.url, effectiveUsage.slice().sort()]),
              result
            );
          }
          controller.signal.throwIfAborted();
          const retained = result.image.url === image.url;
          const info = mergePackMediaInfo(image.info, result.image.info, retained);
          callback.current(
            shortcode,
            new PackImageReader(image.shortcode, result.image.url, { ...image.content, info }),
            result.label
          );
          done += 1;
        } catch (error) {
          controller.signal.throwIfAborted();
          failed += 1;
          done += 1;
          callback.current(
            shortcode,
            image,
            error instanceof Error ? `Failed: ${error.message}` : 'Failed: Optimization failed'
          );
        }
      }
      if (mounted.current)
        setStatus(
          `Processed ${done} images${
            failed ? ` · ${failed} failed; use Optimize to retry` : ''
          }. Apply Changes to save.`
        );
    } catch {
      if (mounted.current)
        setStatus(
          `Cancelled · ${done} images processed. Completed changes remain available to apply.`
        );
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        if (mounted.current) setRunning(false);
      }
    }
  };
  return { start, running, status, cancel: () => active.current?.abort() };
}
