import React, {
  ReactNode,
  VideoHTMLAttributes,
  RefAttributes,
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
import { PlayableFile, playAlone, usePlayableFile } from '../../../hooks/media';
import { useNearViewport } from '../../../hooks/useNearViewport';
import { useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import { useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import { useVideoVolume } from '../../../state/hooks/videoVolume';
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { nextVideoVolume } from '../../../state/videoVolume';
import { readableBlurHash } from '../../../utils/blurHash';
import { millisecondsToMinutesAndSeconds } from '../../../utils/common';
import { shownFileName } from '../../../utils/downloadName';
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
  RetryButton,
  TileCover,
  TileFoot,
  TileHideButton,
  TileNote,
  TileSpinner,
} from './MediaTile';
import * as css from './style.css';

/** Up to this long a film starts over at its end. */
const LOOP_LIMIT_MS = 5 * 60_000;

type RenderVideoProps = VideoHTMLAttributes<HTMLVideoElement> & RefAttributes<HTMLVideoElement>;

export type VideoContentProps = PlayableFile & {
  /** The name of the film. */
  body: string;
  info: IVideoInfo & IThumbnailContent;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  /** It starts by itself. */
  autoPlay?: boolean;
  senderId?: string;
  renderThumbnail?: () => ReactNode;
  renderVideo: (props: RenderVideoProps) => ReactNode;
};

/**
 * Pauses a film that started by itself while it is out of sight, unless someone
 * listens to it, and lets it go on once it is back.
 */
const usePauseUnseen = (video: HTMLVideoElement | null, wanted: boolean) => {
  useEffect(() => {
    if (!video || !wanted) return undefined;
    let paused = false;
    const observer = new IntersectionObserver((entries) => {
      const { isIntersecting } = entries[entries.length - 1];
      if (!isIntersecting && !video.paused && video.muted) {
        paused = true;
        video.pause();
      } else if (isIntersecting && paused) {
        paused = false;
        playWhenLoaded(video);
      }
    });
    observer.observe(video);
    return () => observer.disconnect();
  }, [video, wanted]);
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
  const near = useNearViewport(tile);
  const visibility = useMediaVisibility({
    hideKey: hiddenMediaKey(url),
    revealKey: revealedMediaKey(url),
    senderId,
    markedAsSpoiler,
    spoilerReason,
  });
  const covered = visibility.blurred;

  const byItself = !!autoPlay && !reducedMotion && !asked;
  const wanted = !covered && (asked || (byItself && near));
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
      // Frees what it decodes with, which a film taken out of the page may hold on to.
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [video]);
  usePauseUnseen(video, byItself);

  const { duration, size, thumbnail_info: about } = info;
  const known = typeof duration === 'number' && duration > 0;
  const loops = !known || duration <= LOOP_LIMIT_MS;
  const hash = readableBlurHash(
    about?.[MATRIX_BLUR_HASH_PROPERTY_NAME] ??
      (info as Record<string, unknown>)[MATRIX_BLUR_HASH_PROPERTY_NAME]
  );

  const renderWaiting = () => {
    if (covered || drawn) return null;
    if (!wanted && !(byItself && !near)) {
      return <AskButton label="Watch" icon={Icons.Play} onClick={() => setAskedFor(url)} />;
    }
    if (state === 'too-large') return <TileNote>Too large to play here</TileNote>;
    if (state === 'failed') {
      return (
        <div className={css.Layer}>
          <RetryButton why="Failed to load video!" onClick={load} />
        </div>
      );
    }
    return <TileSpinner />;
  };

  return (
    <div ref={setTile} className={css.RelativeBase}>
      {!drawn && (
        <div className={classNames(css.Layer, covered && css.Blurred)} aria-hidden={covered}>
          {hash && <BlurhashCanvas hash={hash} style={{ width: '100%', height: '100%' }} />}
          {renderThumbnail?.()}
        </div>
      )}
      {wanted && src && (
        <div className={css.Layer}>
          {renderVideo({
            ref: setVideo,
            src,
            title: shownFileName(body),
            controls: true,
            playsInline: true,
            loop: loops && !loopsByRestart(),
            preload: startsAfterMetadata() ? 'metadata' : 'auto',
            onLoadedData: () => setDrawn(true),
            onPlay: ({ currentTarget }) => {
              notePlay(currentTarget);
              playAlone(currentTarget);
            },
            onPause: ({ currentTarget }) => notePause(currentTarget),
            onEnded: ({ currentTarget }) => {
              if (loops && loopsByRestart()) restartVideo(currentTarget);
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
      {renderWaiting()}
      {!covered && !drawn && (
        <TileFoot
          start={known ? millisecondsToMinutesAndSeconds(duration) : undefined}
          size={size}
        />
      )}
      {covered ? <TileCover visibility={visibility} /> : <TileHideButton visibility={visibility} />}
    </div>
  );
}
