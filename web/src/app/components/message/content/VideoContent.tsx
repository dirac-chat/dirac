import React, {
  ReactNode,
  RefAttributes,
  VideoHTMLAttributes,
  useEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Icons } from 'folds';
import {
  IThumbnailContent,
  IVideoInfo,
  MATRIX_BLUR_HASH_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import { PlayableFile, letGoOfPlayer, playAlone, usePlayableFile } from '../../../hooks/media';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import { useVideoVolume } from '../../../state/hooks/videoVolume';
import { nextVideoVolume } from '../../../state/videoVolume';
import { readableBlurHash } from '../../../utils/blurHash';
import { millisecondsToMinutesAndSeconds } from '../../../utils/common';
import { observeIntersection, packScrollRoot } from '../../../utils/media/packMediaVisibility';
import {
  loopsByRestart,
  notePause,
  notePlay,
  playWhenLoaded,
  restartVideo,
  startsAfterMetadata,
} from '../../../utils/media/videoLoop';
import { BlurhashCanvas } from './BlurhashCanvas';
import {
  AskButton,
  CoverProps,
  TileCover,
  TileFoot,
  TileNote,
  TileSpinner,
  TryAgainButton,
  useCover,
} from './MediaTile';
import * as css from './style.css';

/** Up to this long a film starts over at its end. */
const LOOP_LIMIT_MS = 5 * 60_000;

type RenderVideoProps = VideoHTMLAttributes<HTMLVideoElement> & RefAttributes<HTMLVideoElement>;

export type VideoContentProps = PlayableFile &
  CoverProps & {
    /** What the message says of the film: a caption, or its name. */
    body: string;
    info: IVideoInfo & IThumbnailContent;
    /** It starts by itself. */
    autoPlay?: boolean;
    renderThumbnail?: () => ReactNode;
    renderVideo: (props: RenderVideoProps) => ReactNode;
  };

/** Whether someone hears a film, or sees it apart from its message. */
const isFollowed = (video: HTMLVideoElement): boolean =>
  !video.muted ||
  document.pictureInPictureElement === video ||
  !!document.fullscreenElement?.contains(video);

/**
 * Pauses a film that started by itself while its tile is out of sight, unless
 * someone follows it, and lets it go on once that is back.
 */
const usePauseUnseen = (
  tile: Element | null,
  video: HTMLVideoElement | null,
  startedItself: boolean
) => {
  useEffect(() => {
    if (!tile || !video || !startedItself) return undefined;
    let paused = false;
    return observeIntersection(
      packScrollRoot(tile),
      tile,
      (seen) => {
        if (!seen && !video.paused && !isFollowed(video)) {
          paused = true;
          video.pause();
        } else if (seen && paused) {
          paused = false;
          playWhenLoaded(video);
        }
      },
      '0px'
    );
  }, [tile, video, startedItself]);
};

/** A film in the tile of its message, which has its size already. */
export function VideoContent({
  body,
  info,
  markedAsSpoiler,
  spoilerReason,
  autoPlay,
  senderId,
  renderThumbnail,
  renderVideo,
  ...file
}: VideoContentProps) {
  const { url } = file;
  const { state, src, load, drop, broken } = usePlayableFile(file);
  const [volume, setVolume] = useVideoVolume();
  const reducedMotion = useReducedMotion();
  const [tile, setTile] = useState<HTMLDivElement | null>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [askedFor, setAskedFor] = useState<string>();
  const asked = askedFor === url;
  const [drawn, setDrawn] = useState(false);
  const isNear = usePictureTurn(tile).load;
  const visibility = useCover(url, { senderId, markedAsSpoiler, spoilerReason });
  const covered = visibility.blurred;

  const byItself = !!autoPlay && !reducedMotion && !asked;
  // Nothing plays under a cover, where it would still be heard.
  const wanted = !covered && (asked || (byItself && isNear));
  useEffect(() => {
    // Uncovered, it waits to be asked for again.
    if (covered) setAskedFor(undefined);
  }, [covered]);
  useEffect(() => {
    if (wanted) load();
    else drop();
  }, [wanted, load, drop]);

  // The mute of a film that started by itself is not the person's.
  const mutedByItself = useRef(false);
  const begin = useRef<(element: HTMLVideoElement) => void>(undefined);
  begin.current = (element) => {
    mutedByItself.current = byItself;
    Object.assign(element, { volume: volume.volume, muted: byItself || volume.muted });
    playWhenLoaded(element);
  };
  useEffect(() => {
    if (!video) return undefined;
    begin.current?.(video);
    return () => {
      setDrawn(false);
      letGoOfPlayer(video);
    };
  }, [video]);
  usePauseUnseen(tile, video, byItself);

  const { duration, size, thumbnail_info: about } = info;
  const length = typeof duration === 'number' ? duration : 0;
  const loops = length <= LOOP_LIMIT_MS;
  const restarts = loops && loopsByRestart();
  const hash = readableBlurHash(about?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);

  const renderWaiting = () => {
    if (covered) return null;
    if (!wanted) {
      if (byItself) return null;
      return <AskButton label="Watch" icon={Icons.Play} onClick={() => setAskedFor(url)} />;
    }
    if (state === 'too-large') return <TileNote>Too large to play here</TileNote>;
    if (state === 'failed') return <TryAgainButton why="Couldn’t load the video." onClick={load} />;
    return src ? null : <TileSpinner />;
  };

  return (
    <div ref={setTile} className={css.RelativeBase}>
      {hash && !drawn && <BlurhashCanvas hash={hash} style={{ width: '100%', height: '100%' }} />}
      {renderThumbnail && !drawn && (
        <div className={classNames(css.Layer, covered && css.Blurred)}>{renderThumbnail()}</div>
      )}
      {wanted && src && (
        <div className={css.Layer}>
          {renderVideo({
            ref: setVideo,
            src,
            title: body,
            // One that must not be played before its metadata is there cannot be told to yet.
            controls: drawn || !startsAfterMetadata(),
            loop: loops && !restarts,
            preload: startsAfterMetadata() ? 'metadata' : undefined,
            onLoadedMetadata: () => setDrawn(true),
            onPlay: ({ currentTarget }) => {
              playAlone(currentTarget);
              if (restarts) notePlay(currentTarget);
            },
            onPause: ({ currentTarget }) => {
              if (restarts) notePause(currentTarget);
            },
            onEnded: ({ currentTarget }) => {
              if (restarts) restartVideo(currentTarget);
            },
            onVolumeChange: ({ currentTarget }) => {
              playAlone(currentTarget);
              const next = nextVideoVolume(volume, currentTarget, mutedByItself.current);
              if (!currentTarget.muted) mutedByItself.current = false;
              if (next !== volume) setVolume(next);
            },
            onError: ({ currentTarget }) => broken(currentTarget),
          })}
        </div>
      )}
      {covered && <TileCover visibility={visibility} onUncover={visibility.reveal} />}
      {renderWaiting()}
      {!drawn && <TileFoot start={millisecondsToMinutesAndSeconds(length)} size={size} />}
    </div>
  );
}
