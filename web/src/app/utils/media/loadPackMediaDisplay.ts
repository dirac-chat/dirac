/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue */
import { MatrixClient } from 'matrix-js-sdk';
import type { PackImage } from '../../plugins/custom-emoji/types';
import { packMediaSources, packIsAnimated } from './packMediaSource';
import { inspectAnimatedImageBytes } from './animatedImage';
import { getPackMedia, putPackMedia, removePackMedia } from '../pack-media-store';
import {
  getCachedMedia,
  loadCachedMedia,
  buildMediaCacheKey,
  invalidateCachedMedia,
} from '../media-cache';
import { downloadMedia, mxcUrlToHttp } from '../matrix';
import { packMediaGeneration } from './packMediaRegistry';
import { validatePackMedia, InvalidPackMediaError } from './validatePackMedia';
// Negative cache avoids retry storms for unsupported thumbnail endpoints.
const failedSources = new Map<string, number>();
let failedGeneration = packMediaGeneration();
const animationChecks = new WeakMap<Blob, boolean>();
export const loadPackMediaDisplay = async (
  mx: MatrixClient,
  mxcUrl: string,
  options: {
    info?: PackImage['info'];
    size: number;
    animate: boolean;
    authentication: boolean;
    persist: boolean;
    allowNetwork: boolean;
    manual: boolean;
    isCancelled?: () => boolean;
  }
): Promise<Blob | undefined> => {
  const {
    info: currentInfo,
    size,
    animate,
    authentication,
    persist,
    allowNetwork,
    manual,
  } = options;
  const isCancelled = options.isCancelled ?? (() => false);
  const generation = packMediaGeneration();
  if (generation !== failedGeneration) {
    failedSources.clear();
    failedGeneration = generation;
  }
  const sources = packMediaSources(mxcUrl, currentInfo, size, animate);
  for (const source of sources) {
    if (isCancelled()) return undefined;
    let url = mxcUrlToHttp(
      mx,
      source.mxc,
      authentication,
      source.size,
      source.size,
      source.size ? 'scale' : undefined
    );
    if (!url) continue;
    if (source.size) {
      const parsed = new URL(url);
      parsed.searchParams.set('animated', String(animate));
      url = parsed.href;
    }
    const cacheKey = buildMediaCacheKey({ url });
    try {
      let blob =
        getCachedMedia('pack', cacheKey) ??
        (persist ? await getPackMedia(source.diskKey) : undefined);
      if (!blob) {
        if (!allowNetwork || isCancelled()) continue;
        if (
          source.original &&
          !manual &&
          (currentInfo?.size === undefined || currentInfo.size > 2 * 1024 * 1024)
        )
          continue;
        if (!manual && (failedSources.get(url) ?? 0) > Date.now()) continue;
        const mediaUrl = url;
        blob = await loadCachedMedia('pack', cacheKey, async () => {
          const downloaded = await downloadMedia(
            mediaUrl,
            authentication ? mx.getAccessToken() : undefined
          );
          await validatePackMedia(downloaded);
          if (persist && generation === packMediaGeneration())
            await putPackMedia(source.diskKey, downloaded);
          return downloaded;
        });
      }
      if (isCancelled()) return undefined;
      await validatePackMedia(blob);
      let animated = animationChecks.get(blob);
      if (animated === undefined) {
        animated = inspectAnimatedImageBytes(new Uint8Array(await blob.arrayBuffer())).animated;
        animationChecks.set(blob, animated);
      }
      if (isCancelled()) return undefined;
      if (!animate && animated) continue;
      if (animate && packIsAnimated(currentInfo) === true && !animated && !source.original)
        continue;
      return blob;
    } catch (error) {
      if (error instanceof InvalidPackMediaError) {
        invalidateCachedMedia(cacheKey);
        if (persist) await removePackMedia(source.diskKey);
      }
      failedSources.set(url, Date.now() + 30_000);
      while (failedSources.size > 512) failedSources.delete(failedSources.keys().next().value!);
    }
  }
  return undefined;
};
