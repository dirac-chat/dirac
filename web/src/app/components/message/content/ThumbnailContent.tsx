import React, { ReactNode, useMemo, useState } from 'react';
import type { IThumbnailContent } from '../../../../types/matrix/common';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import { useStillPicture } from '../../../utils/media/firstFrame';
import { usePicture, useShownAddress } from './usePicture';
import * as css from './style.css';

type ThumbnailContentProps = {
  info: IThumbnailContent;
  renderImage: (src: string) => ReactNode;
};

/** The small picture a film came with. Without one, or if it does not come, nothing. */
export function ThumbnailContent({ info, renderImage }: ThumbnailContentProps) {
  const media = useShownMediaUrls(useMediaClient());
  const [place, setPlace] = useState<HTMLDivElement | null>(null);
  const { thumbnail_file: sealed, thumbnail_url: plain, thumbnail_info: about } = info;

  const files = useMemo(() => {
    const mxc: unknown = sealed ? sealed.url : plain;
    const src = typeof mxc === 'string' ? media.mxcUrlToHttp(mxc) : null;
    const mimeType = typeof about?.mimetype === 'string' ? about.mimetype : undefined;
    return src ? [{ src, encInfo: sealed, mimeType, small: true }] : [];
  }, [media, sealed, plain, about]);

  const { load, onScreen } = usePictureTurn(place);
  const { picture } = usePicture(files, { wanted: true, load, onScreen, kind: 'video-thumbnail' });
  const src = useShownAddress(useStillPicture(picture?.blob, useReducedMotion()));

  return (
    <div ref={setPlace} className={css.Layer}>
      {src && renderImage(src)}
    </div>
  );
}
