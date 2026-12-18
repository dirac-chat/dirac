import React, { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { IThumbnailContent } from '../../../../types/matrix/common';
import { isAppMediaUrl, receivedImage } from '../../../utils/media/receivedMedia';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { downloadDecryptedMedia, downloadMedia, mxcUrlToHttp } from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { imageDecodes, useObjectUrl } from '../../../utils/media/objectUrls';

export type ThumbnailContentProps = {
  info: IThumbnailContent;
  renderImage: (src: string) => ReactNode;
  renderLoading?: () => ReactNode;
};
export function ThumbnailContent({ info, renderImage, renderLoading }: ThumbnailContentProps) {
  const mx = useMediaClient();
  const shownUrls = useShownMediaUrls(mx);
  const useAuthentication = useMediaAuthentication();
  const thumbInfo = info.thumbnail_info;
  const thumbMxcUrl = info.thumbnail_file?.url ?? info.thumbnail_url;
  const encInfo = info.thumbnail_file;
  const mimeType = thumbInfo?.mimetype ?? FALLBACK_MIMETYPE;
  const encInfoKey = useMemo(() => (encInfo ? JSON.stringify(encInfo) : ''), [encInfo]);
  const requestKey = `${thumbMxcUrl ?? ''}|${mimeType}|${
    useAuthentication ? 'auth' : 'anon'
  }|${encInfoKey}`;
  // The thumbnail's bytes (the component holds their object URL while it
  // shows them), or a plain address.
  const [resolved, setResolved] = useState<{ key: string; src: Blob | string }>();
  const [sentinel, setSentinel] = useState<HTMLSpanElement | null>(null);
  const nearViewport = usePictureTurn(sentinel).load;

  const [thumbSrcState, loadThumbSrc] = useAsyncCallback(
    useCallback(async () => {
      if (typeof thumbMxcUrl !== 'string') {
        throw new Error('Failed to load thumbnail');
      }

      const mediaUrl = mxcUrlToHttp(shownUrls, thumbMxcUrl, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');
      if (encInfo) {
        const fileContent = await downloadDecryptedMedia(
          mediaUrl,
          mimeType,
          encInfo,
          mx.getAccessToken()
        );
        const thumbnail = await receivedImage(fileContent, mimeType);
        await imageDecodes(thumbnail);
        return thumbnail;
      }

      if (useAuthentication || isAppMediaUrl(mediaUrl)) {
        const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
        const thumbnail = await receivedImage(fileContent, mimeType);
        await imageDecodes(thumbnail);
        return thumbnail;
      }
      return mediaUrl as Blob | string;
    }, [mx, shownUrls, thumbMxcUrl, useAuthentication, mimeType, encInfo])
  );

  useEffect(() => {
    if (!thumbMxcUrl || !nearViewport) return;
    if (resolved?.key === requestKey) return;
    loadThumbSrc().catch(() => undefined);
  }, [thumbMxcUrl, nearViewport, loadThumbSrc, requestKey, resolved?.key]);

  useEffect(() => {
    if (thumbSrcState.status !== AsyncStatus.Success) return;
    setResolved((current) => {
      if (current?.key === requestKey && current.src === thumbSrcState.data) return current;
      return {
        key: requestKey,
        src: thumbSrcState.data,
      };
    });
  }, [thumbSrcState, requestKey]);

  const objectUrl = useObjectUrl(resolved?.src instanceof Blob ? resolved.src : undefined);
  const shown = resolved?.src instanceof Blob ? objectUrl : resolved?.src;
  if (shown && resolved?.key === requestKey) return renderImage(shown);

  if (!nearViewport && thumbMxcUrl) {
    return (
      <span
        ref={setSentinel}
        aria-hidden
        style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
      />
    );
  }

  const hasPrevious = !!resolved && resolved.key !== requestKey;
  const inProgress =
    thumbSrcState.status === AsyncStatus.Loading || thumbSrcState.status === AsyncStatus.Idle;

  if (inProgress && renderLoading) return renderLoading();
  if (hasPrevious && shown) return renderImage(shown);

  return null;
}
