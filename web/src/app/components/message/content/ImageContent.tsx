import React, { ImgHTMLAttributes, ReactNode, useCallback, useMemo, useState } from 'react';
import classNames from 'classnames';
import { Icons, Text } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { MATRIX_BLUR_HASH_PROPERTY_NAME } from '../../../../types/matrix/common';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useMediaShownFor, useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { usePrefetchMakesThumbnails, useSettled } from '../../../hooks/usePrefetchMakesThumbnails';
import { useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import type { StartDownloadParams } from '../../../hooks/useMediaDownload';
import { useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { useStillPicture } from '../../../utils/media/firstFrame';
import { onEnterOrSpace } from '../../../utils/keyboard';
import { readableBlurHash } from '../../../utils/blurHash';
import { mediaStableId, shownFileName } from '../../../utils/downloadName';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import type { ImageViewerProps } from '../../image-viewer';
import { PackMedia } from '../../PackMedia';
import { BlurhashCanvas } from './BlurhashCanvas';
import { DownloadFile } from './FileContent';
import {
  AskButton,
  RetryButton,
  TileCover,
  TileFoot,
  TileHideButton,
  TileNote,
  TileSpinner,
} from './MediaTile';
import { ImageThumbnailPreference, PictureInfo, planPicture } from './pictureFiles';
import { usePicture, useShownAddress, useTilePicture } from './usePicture';
import * as css from './style.css';

export type { ImageThumbnailPreference };

type RenderImageProps = ImgHTMLAttributes<HTMLImageElement> & { src: string; alt: string };

export type ImageContentProps = {
  /** The name of the picture. */
  body: string;
  url: string;
  mimeType?: string;
  info?: PictureInfo;
  encInfo?: EncryptedAttachmentInfo;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  /** How wide it stands, for a sticker: it moves as the ones in the drawer do. */
  stickerSize?: number;
  /** It loads by itself. */
  autoPlay?: boolean;
  senderId?: string;
  /** Opens the picture elsewhere, with what is shown of it here. */
  onImageViewerOpen?: (src: string, alt: string) => void;
  /** Opens the picture in the viewer of the room, which loads it itself. */
  onImageViewerRequest?: (alt: string) => void;
  thumbnailPreference?: ImageThumbnailPreference;
  showDeveloperTools?: boolean;
  renderImage: (props: RenderImageProps) => ReactNode;
  renderViewer: (props: ImageViewerProps) => ReactNode;
};

/** The picture as it was sent, in a viewer of its own. */
function OwnViewer({
  picture,
  shown,
  eventId,
  requestClose,
  renderViewer,
}: {
  picture: Pick<ImageContentProps, 'body' | 'url' | 'mimeType' | 'info' | 'encInfo'>;
  /** The address of what the message shows of it. */
  shown?: string;
  eventId?: string;
  requestClose: () => void;
  renderViewer: ImageContentProps['renderViewer'];
}) {
  const { body, url, mimeType, info, encInfo } = picture;
  const src = useShownMediaUrls(useMediaClient()).mxcUrlToHttp(url);
  const files = useMemo(
    () => (src ? [{ src, encInfo, mimeType, small: false }] : []),
    [src, encInfo, mimeType]
  );
  const whole = usePicture(files, { wanted: true, load: true, onScreen: true, kind: 'image' });
  const address = useShownAddress(whole.picture?.blob) ?? shown;
  const lost = whole.wait !== 'loading' && whole.wait !== 'again';
  const original: StartDownloadParams | undefined = src
    ? {
        src,
        encInfo,
        mimeType,
        body,
        stableId: mediaStableId(encInfo, url),
        nameUrl: url,
        kind: 'image',
      }
    : undefined;

  return (
    <AttachmentViewerOverlay open requestClose={requestClose}>
      {renderViewer({
        src: address,
        alt: body,
        requestClose,
        imageLoading: !whole.picture && !lost,
        loadFailed: !whole.picture && lost,
        onRetry: whole.askAgain,
        original,
        metadata: {
          sourceUrl: url,
          filename: body,
          mimeType,
          sizeBytes: info?.size,
          width: info?.w,
          height: info?.h,
          eventId,
          encrypted: !!encInfo,
        },
      })}
    </AttachmentViewerOverlay>
  );
}

/** A picture or a sticker in the tile of its message, which has its size already. */
export function ImageContent({
  body,
  url,
  mimeType,
  info,
  encInfo,
  markedAsSpoiler,
  spoilerReason,
  stickerSize,
  autoPlay,
  senderId,
  onImageViewerOpen,
  onImageViewerRequest,
  thumbnailPreference,
  showDeveloperTools,
  renderImage,
  renderViewer,
}: ImageContentProps) {
  const media = useShownMediaUrls(useMediaClient());
  const shownFor = useMediaShownFor();
  const reducedMotion = useReducedMotion();
  const madeHere = useSettled(usePrefetchMakesThumbnails());
  const [tile, setTile] = useState<HTMLDivElement | null>(null);
  const [asked, setAsked] = useState<string>();
  const [pointed, setPointed] = useState(false);
  const [viewed, setViewed] = useState(false);
  const visibility = useMediaVisibility({
    hideKey: hiddenMediaKey(url),
    revealKey: revealedMediaKey(url),
    senderId,
    markedAsSpoiler,
    spoilerReason,
  });
  const covered = visibility.blurred;
  const name = shownFileName(body);

  const wanted = !!autoPlay || asked === url;
  // The homeserver has no copy of an encrypted sticker for the drawer's way.
  const asSticker = stickerSize !== undefined && !encInfo;

  const { files, animated, moves } = useMemo(
    () =>
      planPicture(
        { name: body, url, mimeType, encInfo, info },
        {
          address: (mxc, copy) =>
            copy
              ? media.mxcUrlToHttp(mxc, copy.width, copy.height, copy.resizeMethod)
              : media.mxcUrlToHttp(mxc),
          preference: thumbnailPreference,
          reducedMotion,
          madeHere: madeHere === true,
        }
      ),
    [body, url, mimeType, encInfo, info, media, thumbnailPreference, reducedMotion, madeHere]
  );

  const turn = usePictureTurn(tile);
  const loads = wanted && !asSticker;
  const { picture, wait, askAgain, broken } = usePicture(files, {
    wanted: loads,
    // What an encrypted picture is asked for as depends on the host.
    load: loads && turn.load && (!encInfo || madeHere !== undefined),
    onScreen: turn.onScreen,
    kind: files[0]?.small ? 'thumbnail' : 'image',
  });

  const fitting = useTilePicture(picture, tile, { name: body, animated });
  const still = reducedMotion ? !(moves && pointed) : animated && !moves;
  const address = useShownAddress(useStillPicture(fitting, still));
  const src = loads ? address : undefined;

  const open = useCallback(() => {
    if (onImageViewerRequest) onImageViewerRequest(body);
    else if (onImageViewerOpen && src) onImageViewerOpen(src, body);
    else setViewed(true);
  }, [onImageViewerRequest, onImageViewerOpen, src, body]);

  const pressable = {
    alt: name || 'Image',
    title: name,
    role: 'button',
    tabIndex: covered ? -1 : 0,
    onClick: open,
    onKeyDown: onEnterOrSpace(open),
  };

  const renderWaiting = () => {
    if (covered) return null;
    if (!wanted) {
      return <AskButton label="View" icon={Icons.Photo} onClick={() => setAsked(url)} />;
    }
    if (asSticker || src) return null;
    switch (wait) {
      case 'too-large':
        return <TileNote>Too large to preview</TileNote>;
      case 'offline':
        return <TileNote>No connection. This loads by itself later.</TileNote>;
      case 'again':
        return <TileNote>Trying again…</TileNote>;
      case 'failed':
        return (
          <div className={css.Layer}>
            <RetryButton why="Failed to load image!" onClick={askAgain} />
          </div>
        );
      case 'no-picture':
        return (
          <div className={classNames(css.Layer, css.NoPicture)}>
            <div className={css.NoPictureParts}>
              <Text size="T300" truncate style={{ maxWidth: '100%' }}>
                {name}
              </Text>
              <DownloadFile
                body={body}
                mimeType={mimeType}
                url={url}
                encInfo={encInfo}
                info={info}
              />
            </div>
          </div>
        );
      default:
        return <TileSpinner />;
    }
  };

  const onItsWay = wanted && !asSticker && !src && (wait === 'loading' || wait === 'again');
  const hash = readableBlurHash(info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);

  return (
    <div
      ref={setTile}
      className={css.RelativeBase}
      onPointerEnter={(evt) => {
        if (evt.pointerType !== 'touch') setPointed(true);
      }}
      onPointerLeave={() => setPointed(false)}
    >
      {hash && !src && !asSticker && (
        <div className={classNames(css.Layer, covered && css.Blurred)} aria-hidden>
          <BlurhashCanvas hash={hash} style={{ width: '100%', height: '100%' }} />
        </div>
      )}
      {wanted && (asSticker || src) && (
        <div className={classNames(css.Layer, covered && css.Blurred)} aria-hidden={covered}>
          {asSticker ? (
            <PackMedia
              {...pressable}
              mxc={url}
              info={info}
              size={stickerSize}
              asked={wanted}
              interactive={false}
              style={{ width: '100%', height: '100%', objectFit: 'contain', cursor: 'pointer' }}
            />
          ) : (
            src &&
            renderImage({
              ...pressable,
              src,
              onError: broken,
              style: { cursor: 'pointer' },
            })
          )}
        </div>
      )}
      {renderWaiting()}
      {onItsWay && !covered && <TileFoot size={info?.size} />}
      {covered ? <TileCover visibility={visibility} /> : <TileHideButton visibility={visibility} />}
      {viewed && (
        <OwnViewer
          picture={{ body, url, mimeType, info, encInfo }}
          shown={src}
          eventId={showDeveloperTools ? shownFor?.eventId : undefined}
          requestClose={() => setViewed(false)}
          renderViewer={renderViewer}
        />
      )}
    </div>
  );
}
