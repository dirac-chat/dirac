import React, {
  ImgHTMLAttributes,
  ReactNode,
  RefCallback,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import classNames from 'classnames';
import { Icons } from 'folds';
import { MATRIX_BLUR_HASH_PROPERTY_NAME } from '../../../../types/matrix/common';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { usePrefetchMakesThumbnails, useSettled } from '../../../hooks/usePrefetchMakesThumbnails';
import { useCachedMediaSrc, useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import { useConnected } from '../../../state/hooks/connectionState';
import { useStillPicture } from '../../../utils/media/firstFrame';
import { onEnterOrSpace } from '../../../utils/keyboard';
import { readableBlurHash } from '../../../utils/blurHash';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import type { ImageViewerProps } from '../../image-viewer';
import { BlurhashCanvas } from './BlurhashCanvas';
import { MessageFile, numberOr, savedAs } from './FileContent';
import {
  AskButton,
  CoverProps,
  TileCover,
  TileFileShown,
  TileFoot,
  TileHideButton,
  TileNote,
  TileSpinner,
  TryAgainButton,
  useCover,
} from './MediaTile';
import { ImageThumbnailPreference, PictureFile, PictureInfo, planPicture } from './pictureFiles';
import { PictureWait, usePicture, useShownAddress } from './usePicture';
import * as css from './style.css';

export type { ImageThumbnailPreference };

type RenderImageProps = ImgHTMLAttributes<HTMLImageElement> & { src: string; alt: string };

/** `body` is what the message says of the picture, and its name where there is no `filename`. */
export type ImageContentProps = MessageFile &
  CoverProps & {
    filename?: string;
    info?: PictureInfo;
    /** How wide it stands, for a sticker: it moves as the ones in the drawer do. */
    stickerSize?: number;
    /** It loads by itself. */
    autoPlay?: boolean;
    /** Told once the file turned out to be no picture. */
    onNotAPicture?: () => void;
    /** Opens the picture elsewhere, with what is shown of it here. */
    onImageViewerOpen?: (src: string, alt: string) => void;
    /** Opens the picture in the viewer of the room, which loads it itself. */
    onImageViewerRequest?: (alt: string) => void;
    thumbnailPreference?: ImageThumbnailPreference;
    showDeveloperTools?: boolean;
    renderImage: (props: RenderImageProps) => ReactNode;
    renderViewer: (props: ImageViewerProps) => ReactNode;
  };

/** What there is of a picture, whichever way it is loaded. */
type Showing = {
  /** What it is drawn from; nothing while there is none. */
  src?: string;
  /** Where it stands without one; nothing while it waits to be asked for. */
  wait?: PictureWait;
  /** It could not be had, so that no cover is laid over what is said of that. */
  failed: boolean;
  /** It is drawn from a small file, of so many bytes where they are here. */
  small: boolean;
  bytes?: number;
  /** Loads it, or tries again. */
  load: () => void;
  broken: (src: string) => void;
  /** Stands in front until `src` is drawn. */
  still?: string;
  /** What the viewer shows, where that is more than `src`. */
  renderWhole?: (render: (src: string) => ReactNode) => ReactNode;
};

/** Whether the pointer or the focus came to a tile last, and whether it is the pointer. */
const useAttention = () => {
  const [near, setNear] = useState(false);
  const [pointed, setPointed] = useState(false);
  const turn = (to: boolean, byPointer: boolean) => {
    setNear(to);
    if (byPointer) setPointed(to);
  };
  return {
    near,
    pointed,
    handlers: {
      // A finger brings nothing up: that would stay, and take the next press.
      onPointerEnter: ({ pointerType }: React.PointerEvent) =>
        pointerType !== 'touch' && turn(true, true),
      onPointerLeave: () => turn(false, true),
      onFocus: () => turn(true, false),
      onBlur: () => turn(false, false),
    },
  };
};

/** The tile of a picture, with everything that is laid over it. */
function PictureTile({
  tileRef,
  showing,
  near,
  handlers,
  ...props
}: ImageContentProps & {
  tileRef: RefCallback<HTMLDivElement>;
  showing: Showing;
  near: boolean;
  handlers: React.HTMLAttributes<HTMLDivElement>;
}) {
  const { body, filename, url, mimeType, info, stickerSize } = props;
  const { onImageViewerOpen, onImageViewerRequest, renderImage, renderViewer } = props;
  const { src, wait, failed, small, bytes, load, broken, still, renderWhole } = showing;
  const address = useShownMediaUrls(useMediaClient()).mxcUrlToHttp(url);
  const [drawnSrc, setDrawnSrc] = useState<string>();
  const [viewed, setViewed] = useState(false);
  const visibility = useCover(url, props);
  const covered = visibility.blurred;
  // The next picture takes the place of the last one without a gap.
  const drawn = !!src && drawnSrc !== undefined;
  const hash = readableBlurHash(info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);

  const renderPicture = (at: string) => {
    const open = () => {
      if (onImageViewerRequest) onImageViewerRequest(body);
      else if (onImageViewerOpen) onImageViewerOpen(at, body);
      else setViewed(true);
    };
    return renderImage({
      src: at,
      alt: body,
      title: body,
      loading: 'lazy',
      decoding: 'async',
      style: still ? { opacity: drawnSrc === at ? 1 : 0 } : undefined,
      onLoad: () => setDrawnSrc(at),
      onError: () => {
        setDrawnSrc(undefined);
        broken(at);
      },
      onClick: open,
      // Under a cover, what takes that off is the only thing to press.
      ...(covered
        ? { tabIndex: -1 }
        : {
            tabIndex: 0,
            role: 'button',
            'aria-label': body || 'Picture',
            onKeyDown: onEnterOrSpace(open),
          }),
    });
  };

  const renderWaiting = () => {
    if (src) return null;
    switch (wait) {
      case 'too-large':
        return <TileNote>Too large to preview</TileNote>;
      case 'no-picture':
        return <TileNote>No preview</TileNote>;
      case 'offline':
        return <TileNote small>Offline. The image will load when you reconnect.</TileNote>;
      case 'failed':
        return <TryAgainButton why="Couldn’t load the image." onClick={load} />;
      case 'queued':
        // Many are, in a long timeline, and what turns out of sight costs time too.
        return null;
      default:
        if (covered) return null;
        if (!wait)
          return (
            <AskButton
              label="View"
              icon={Icons.Photo}
              onClick={load}
              framed={!hash && stickerSize !== undefined}
            />
          );
        return <TileSpinner>{wait === 'again' && 'Trying again…'}</TileSpinner>;
    }
  };

  const told = small ? info?.thumbnail_info?.size ?? info?.size : info?.size;
  const size = bytes ?? told;

  return (
    <div ref={tileRef} className={css.RelativeBase} {...handlers}>
      {hash && !drawn && <BlurhashCanvas hash={hash} style={{ width: '100%', height: '100%' }} />}
      {src && (
        <div className={classNames(css.Layer, covered && css.Blurred)}>
          {still && (
            <img
              className={css.StillInFront}
              src={still}
              alt=""
              aria-hidden
              data-pack-poster
              decoding="async"
              style={drawnSrc === src ? { visibility: 'hidden' } : undefined}
            />
          )}
          {renderPicture(src)}
        </div>
      )}
      {covered && !failed && (
        <TileCover
          visibility={visibility}
          onUncover={() => {
            visibility.reveal();
            // Whoever takes the cover off wants to see it.
            if (!src && !wait) load();
          }}
        />
      )}
      {renderWaiting()}
      {near && src && !covered && <TileHideButton visibility={visibility} />}
      {!drawn && <TileFoot size={info?.size} />}
      {props.showDeveloperTools && !near && typeof size === 'number' && (
        <TileFileShown small={small} size={size} />
      )}
      {viewed &&
        src &&
        (renderWhole ?? ((render) => render(src)))((shown) => (
          <AttachmentViewerOverlay open requestClose={() => setViewed(false)}>
            {renderViewer({
              src: shown,
              alt: body,
              requestClose: () => setViewed(false),
              original: address
                ? {
                    ...savedAs(props),
                    src: address,
                    kind: 'image',
                    filename,
                    mimeType: mimeType ?? info?.mimetype,
                    size: numberOr(info?.size),
                  }
                : undefined,
            })}
          </AttachmentViewerOverlay>
        ))}
    </div>
  );
}

/** Gives the picture itself to what is rendered, and until that is there, what is shown of it. */
function Whole({
  file,
  shown,
  children,
}: {
  file: PictureFile;
  shown: string;
  children: (src: string) => ReactNode;
}) {
  const files = useMemo(() => [file], [file]);
  const { drawn } = usePicture(files, { wanted: true, load: true, onScreen: true });
  return children(useShownAddress(drawn) ?? shown);
}

function Picture(props: ImageContentProps) {
  const { body, url, mimeType, info, encInfo, autoPlay, thumbnailPreference, onNotAPicture } =
    props;
  const media = useShownMediaUrls(useMediaClient());
  const reducedMotion = useReducedMotion();
  const madeHere = useSettled(usePrefetchMakesThumbnails());
  const [tile, setTile] = useState<HTMLDivElement | null>(null);
  const [asked, setAsked] = useState<string>();
  const { near, pointed, handlers } = useAttention();
  const wanted = !!autoPlay || asked === url;

  const { files, animated, waits } = useMemo(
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
          madeHere,
        }
      ),
    [body, url, mimeType, encInfo, info, media, thumbnailPreference, reducedMotion, madeHere]
  );

  const turn = usePictureTurn(tile);
  const { drawn, wait, failed, small, askAgain, broken } = usePicture(files, {
    wanted: wanted && !waits,
    load: wanted && !waits && turn.load,
    onScreen: turn.onScreen,
    tile,
    name: body,
    animated,
  });
  // With less motion it moves under the pointer only.
  const src = useShownAddress(useStillPicture(drawn, reducedMotion && !pointed));

  const isOther = wait === 'no-picture';
  useEffect(() => {
    if (isOther) onNotAPicture?.();
  }, [isOther, onNotAPicture]);

  const whole = files[files.length - 1];
  const renderWhole = useCallback(
    (render: (at: string) => ReactNode) =>
      src && (
        <Whole file={whole} shown={src}>
          {render}
        </Whole>
      ),
    [whole, src]
  );

  return (
    <PictureTile
      {...props}
      tileRef={setTile}
      near={near}
      handlers={handlers}
      showing={{
        src: wanted ? src : undefined,
        wait: wanted ? wait : undefined,
        failed: wanted && failed,
        small,
        bytes: drawn?.size,
        load: wanted ? askAgain : () => setAsked(url),
        broken,
        renderWhole,
      }}
    />
  );
}

/** The size that the stickers of a message are kept in. */
const STICKER_KEPT_SIZE = 160;

function Sticker(props: ImageContentProps) {
  const { url, info, autoPlay, thumbnailPreference } = props;
  const { near, handlers } = useAttention();
  const connected = useConnected();
  const [wasBroken, setWasBroken] = useState(false);
  const { src, poster, error, ref, load, onError } = useCachedMediaSrc(url, {
    info,
    size: STICKER_KEPT_SIZE,
    previewAnimation: near,
    autoLoad: !!autoPlay,
  });
  const failed = wasBroken || error;
  let wait: PictureWait | undefined;
  if (failed) wait = connected ? 'failed' : 'offline';

  return (
    <PictureTile
      {...props}
      tileRef={ref}
      near={near}
      handlers={handlers}
      showing={{
        src,
        wait,
        failed: wasBroken,
        small: !!thumbnailPreference,
        load,
        broken: (at) => {
          setWasBroken(true);
          onError(at);
        },
        still: poster !== src ? poster : undefined,
      }}
    />
  );
}

/** A picture or a sticker in the tile of its message, which has its size already. */
export function ImageContent(props: ImageContentProps) {
  const { stickerSize, encInfo } = props;
  // The homeserver has no copy of an encrypted sticker for the drawer's way.
  return stickerSize !== undefined && !encInfo ? <Sticker {...props} /> : <Picture {...props} />;
}
