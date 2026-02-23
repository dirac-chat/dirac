import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { IThumbnailContent } from '../../../../types/matrix/common';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { decryptFile, downloadEncryptedMedia, downloadMedia, mxcUrlToHttp } from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';

export type ThumbnailContentProps = {
  info: IThumbnailContent;
  renderImage: (src: string) => ReactNode;
  renderLoading?: () => ReactNode;
};
export function ThumbnailContent({ info, renderImage, renderLoading }: ThumbnailContentProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const thumbInfo = info.thumbnail_info;
  const thumbMxcUrl = info.thumbnail_file?.url ?? info.thumbnail_url;
  const encInfo = info.thumbnail_file;
  const mimeType = thumbInfo?.mimetype ?? FALLBACK_MIMETYPE;
  const encInfoKey = useMemo(
    () => (encInfo ? JSON.stringify(encInfo) : ''),
    [encInfo]
  );
  const requestKey = `${thumbMxcUrl ?? ''}|${mimeType}|${useAuthentication ? 'auth' : 'anon'}|${encInfoKey}`;
  const [resolved, setResolved] = useState<{ key: string; src: string }>();

  const [thumbSrcState, loadThumbSrc] = useAsyncCallback(
    useCallback(async () => {
      if (typeof thumbMxcUrl !== 'string') {
        throw new Error('Failed to load thumbnail');
      }

      const mediaUrl = mxcUrlToHttp(mx, thumbMxcUrl, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');
      if (encInfo) {
        const fileContent = await downloadEncryptedMedia(mediaUrl, (encBuf) =>
          decryptFile(encBuf, mimeType, encInfo),
          mx.getAccessToken()
        );
        return URL.createObjectURL(fileContent);
      }

      if (useAuthentication) {
        const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
        return URL.createObjectURL(fileContent);
      }
      return mediaUrl;
    }, [mx, thumbMxcUrl, useAuthentication, mimeType, encInfo])
  );

  useEffect(() => {
    if (!thumbMxcUrl) return;
    if (resolved?.key === requestKey) return;
    loadThumbSrc();
  }, [thumbMxcUrl, loadThumbSrc, requestKey, resolved?.key]);

  useEffect(() => {
    if (thumbSrcState.status !== AsyncStatus.Success) return;
    setResolved((current) => {
      if (current?.key === requestKey && current.src === thumbSrcState.data) return current;
      return {
        key: requestKey,
        src: thumbSrcState.data,
      };
    });
  }, [thumbSrcState.status, thumbSrcState.data, requestKey]);

  const resolvedForCurrent = resolved?.key === requestKey ? resolved.src : undefined;
  if (resolvedForCurrent) return renderImage(resolvedForCurrent);

  const hasPrevious = !!resolved && resolved.key !== requestKey;
  const inProgress = thumbSrcState.status === AsyncStatus.Loading || thumbSrcState.status === AsyncStatus.Idle;

  if (inProgress && renderLoading) return renderLoading();
  if (hasPrevious) return renderImage(resolved.src);

  return null;
}
