import React, {
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Badge,
  Box,
  Button,
  Chip,
  Icon,
  Icons,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  as,
} from 'folds';
import classNames from 'classnames';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { BlurhashCanvas } from './BlurhashCanvas';
import {
  IThumbnailContent,
  IVideoInfo,
  MATRIX_BLUR_HASH_PROPERTY_NAME,
} from '../../../../types/matrix/common';
import * as css from './style.css';
import {
  ASSEMBLE_LIMIT,
  MediaTooLargeError,
  nativeMediaBase,
  nativePlayableSrc,
  resumeNativePlayer,
} from '../../../utils/media/mediaClient';
import {
  loopsByRestart,
  notePause,
  notePlay,
  restartVideo,
  startsAfterMetadata,
} from '../../../utils/media/videoLoop';
import { holdObjectUrl, objectUrlFor } from '../../../utils/media/objectUrls';
import { observeIntersection, packScrollRoot } from '../../../utils/media/packMediaVisibility';
import { receivedBlob } from '../../../utils/media/receivedMedia';
import { usePictureTurn } from '../../../hooks/useNearViewport';
import { useMediaShownFor, useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { playAlone } from '../../../hooks/media';
import { useReducedMotion } from '../../../hooks/useCachedMediaSrc';
import { bytesToSize, millisecondsToMinutesAndSeconds } from '../../../utils/common';
import {
  decryptFile,
  downloadEncryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { validBlurHash } from '../../../utils/blurHash';
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import { nextVideoVolume } from '../../../state/videoVolume';
import { useVideoVolume } from '../../../state/hooks/videoVolume';

/** How often a player is loaded again after its file had to be fetched again. */
const MAX_RESUMES = 3;

type RenderVideoProps = {
  title: string;
  src: string;
  ref: React.Ref<HTMLVideoElement>;
  onLoadedMetadata: React.ReactEventHandler<HTMLVideoElement>;
  onError: React.ReactEventHandler<HTMLVideoElement>;
  autoPlay: boolean;
  preload?: 'metadata';
  muted: boolean;
  onVolumeChange: React.ReactEventHandler<HTMLVideoElement>;
  loop: boolean;
  onEnded?: React.ReactEventHandler<HTMLVideoElement>;
  onPause?: React.ReactEventHandler<HTMLVideoElement>;
  onPlay?: React.ReactEventHandler<HTMLVideoElement>;
  controls: boolean;
};
type VideoContentProps = {
  body: string;
  mimeType: string;
  url: string;
  info: IVideoInfo & IThumbnailContent;
  encInfo?: EncryptedAttachmentInfo;
  autoPlay?: boolean;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  senderId?: string;
  renderThumbnail?: () => ReactNode;
  renderVideo: (props: RenderVideoProps) => ReactNode;
};
export const VideoContent = as<'div', VideoContentProps>(
  (
    {
      className,
      body,
      mimeType,
      url,
      info,
      encInfo,
      autoPlay: startsByItself,
      markedAsSpoiler,
      spoilerReason,
      senderId,
      renderThumbnail,
      renderVideo,
      ...props
    },
    ref
  ) => {
    // Nothing moves by itself for someone who asked for less motion, and in a
    // browser no film that its message says is too large to be read unasked.
    const saidLarge = !nativeMediaBase() && Number(info.size) > ASSEMBLE_LIMIT;
    const autoPlay = !useReducedMotion() && startsByItself && !saidLarge;
    const VIDEO_LOOP_LIMIT_MS = 5 * 60 * 1000;
    const loops = typeof info.duration === 'number' ? info.duration <= VIDEO_LOOP_LIMIT_MS : true;
    const mx = useMediaClient();
    const shownUrls = useShownMediaUrls(mx);
    const shownFor = useMediaShownFor();
    const useAuthentication = useMediaAuthentication();
    const blurHash = validBlurHash(info.thumbnail_info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);
    const encInfoKey = useMemo(() => (encInfo ? JSON.stringify(encInfo) : ''), [encInfo]);
    const requestKey = `${url}|${mimeType}|${useAuthentication ? 'auth' : 'anon'}|${encInfoKey}`;

    const [load, setLoad] = useState(false);
    const [error, setError] = useState(false);
    const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null);
    const nearViewport = usePictureTurn(rootElement).load;
    const elementRef = useCallback(
      (node: HTMLDivElement | null) => {
        setRootElement(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) {
          const forwarded = ref as React.MutableRefObject<HTMLDivElement | null>;
          forwarded.current = node;
        }
      },
      [ref]
    );
    // See ImageContent / state/mediaVisibility.ts.
    const visibility = useMediaVisibility({
      hideKey: hiddenMediaKey(url),
      revealKey: revealedMediaKey(url),
      senderId,
      markedAsSpoiler,
      spoilerReason,
    });
    const { blurred } = visibility;
    // The short-video autoplay rule never runs while the video is hidden for
    // any reason: nothing is fetched and nothing plays under the blur. It
    // kicks in on reveal, and re-hiding tears the player down again through
    // the same re-gate path as auto-load flipping off.
    const effectiveAutoPlay = !!autoPlay && !blurred;
    const [autoPlayMuted, setAutoPlayMuted] = useState(!!autoPlay);
    const [videoVolume, setVideoVolume] = useVideoVolume();
    // Only read when a fresh element attaches, which is a later commit than any
    // change to the preference, so the ref is always current by then.
    const videoVolumeRef = useRef(videoVolume);
    const [autoLoadedKey, setAutoLoadedKey] = useState<string>();
    const [pendingKey, setPendingKey] = useState<string>();
    const [resolved, setResolved] = useState<{ key: string; src: string }>();
    // The current load, aborted once nobody watches it: the apps' backend
    // stops a fetch nobody asks for, so it does not hold memory another
    // video waits for.
    const loading = useRef<AbortController | undefined>(undefined);
    const resumes = useRef(0);
    const stopLoading = useCallback(() => loading.current?.abort(), []);

    // The film found too large to be read without being asked for: it waits.
    const [largeKey, setLargeKey] = useState<string>();
    const most = useRef<number | undefined>(undefined);
    const [srcState, loadSrc] = useAsyncCallback(
      useCallback(async () => {
        const maxBytes = most.current;
        loading.current?.abort();
        const controller = new AbortController();
        loading.current = controller;
        resumes.current = 0;
        const mediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
        if (!mediaUrl) throw new Error('Invalid media URL');
        const parsedEncInfo = encInfoKey
          ? (JSON.parse(encInfoKey) as EncryptedAttachmentInfo)
          : undefined;
        // The apps' backend serves the file, decrypted.
        const native = await nativePlayableSrc(mx, url, parsedEncInfo, controller.signal, shownFor);
        if (native) return native;
        const fileContent = parsedEncInfo
          ? await downloadEncryptedMedia(
              mediaUrl,
              (encBuf) => decryptFile(encBuf, mimeType, parsedEncInfo),
              mx.getAccessToken(),
              maxBytes
            )
          : await downloadMedia(mediaUrl, mx.getAccessToken(), undefined, maxBytes);
        return objectUrlFor(receivedBlob(fileContent, 'playback'));
      }, [mx, shownUrls, shownFor, url, useAuthentication, mimeType, encInfoKey])
    );

    const videoElementRef = useRef<HTMLVideoElement | null>(null);
    const detachVideoElement = useCallback((element: HTMLVideoElement | null) => {
      if (!element) return;
      element.pause();
      element.removeAttribute('src');
      element.load();
    }, []);

    useEffect(() => {
      videoVolumeRef.current = videoVolume;
    }, [videoVolume]);

    const applyStoredVolume = useCallback(
      (element: HTMLVideoElement | null) => {
        if (!element) {
          const prev = videoElementRef.current;
          videoElementRef.current = null;
          detachVideoElement(prev);
          return;
        }
        videoElementRef.current = element;
        const stored = videoVolumeRef.current;
        // React renders `volume` as an inert attribute, so the remembered level
        // has to be put on the element itself. It has to happen here, as the
        // element attaches, rather than once metadata loads: mounting a muted
        // element queues a `volumechange`, and that handler would otherwise
        // persist the element's default volume over the stored one.
        // eslint-disable-next-line no-param-reassign
        element.volume = stored.volume;
        // Applied once, per element, instead of through a prop: the preference
        // is what a newly opened video starts at, so reaching for the controls
        // on one video must not reach into every other video on the timeline.
        // Only ever mutes — an element starts unmuted, and the autoplay
        // force-mute rides on the `muted` prop.
        // eslint-disable-next-line no-param-reassign
        if (stored.muted) element.muted = true;
      },
      [detachVideoElement]
    );

    useEffect(
      () => () => {
        const prev = videoElementRef.current;
        videoElementRef.current = null;
        detachVideoElement(prev);
      },
      [detachVideoElement]
    );

    const handleLoad = () => {
      setLoad(true);
    };
    const afterMetadata = startsAfterMetadata();
    const fail = () => {
      setLoad(false);
      setError(true);
    };
    const handleError: React.ReactEventHandler<HTMLVideoElement> = (evt) => {
      if (!evt.currentTarget.getAttribute('src') && !evt.currentTarget.querySelector('source')) {
        return;
      }
      const signal = loading.current?.signal;
      if (resumes.current >= MAX_RESUMES || signal?.aborted) {
        fail();
        return;
      }
      resumes.current += 1;
      resumeNativePlayer(evt.currentTarget, signal).then((resumed) => {
        if (!resumed && !signal?.aborted) fail();
      });
    };

    const handleRetry = () => {
      setError(false);
      // The file that could not be played is not tried once more.
      setResolved(undefined);
      setPendingKey(requestKey);
      most.current = undefined;
      loadSrc().catch(() => undefined);
    };

    const loadCurrentSrc = useCallback(
      (asked: boolean) => {
        setPendingKey(requestKey);
        most.current = asked ? undefined : ASSEMBLE_LIMIT;
        loadSrc().catch((reason) => {
          // The apps say so of a film they cannot play at all.
          if (!asked && !nativeMediaBase() && reason instanceof MediaTooLargeError) {
            setLargeKey(requestKey);
          }
        });
      },
      [requestKey, loadSrc]
    );

    useEffect(() => {
      stopLoading();
      setLoad(false);
      setError(false);
    }, [requestKey, stopLoading]);

    useEffect(() => stopLoading, [stopLoading]);

    useEffect(() => {
      if (!effectiveAutoPlay || !nearViewport) return;
      if (autoLoadedKey === requestKey) return;
      setAutoLoadedKey(requestKey);
      loadCurrentSrc(false);
    }, [effectiveAutoPlay, nearViewport, autoLoadedKey, requestKey, loadCurrentSrc]);

    // See ImageContent: when auto-play/auto-load flips off mid-session,
    // re-gate content that only auto-load revealed; manual loads stay.
    useEffect(() => {
      if (effectiveAutoPlay || autoLoadedKey === undefined) return;
      stopLoading();
      setAutoLoadedKey(undefined);
      setPendingKey(undefined);
      setLoad(false);
      setError(false);
      setResolved(undefined);
    }, [effectiveAutoPlay, autoLoadedKey, stopLoading]);

    // Hiding (Hide / Re-hide) tears the player down whether it was auto-loaded
    // or started with Watch: a blur is only a CSS filter, so a player left
    // mounted would keep playing — audibly — underneath it. Revealing again
    // starts over (autoplay, or the Watch button).
    useEffect(() => {
      if (!blurred) return;
      if (pendingKey === undefined && resolved === undefined) return;
      stopLoading();
      setAutoLoadedKey(undefined);
      setPendingKey(undefined);
      setLoad(false);
      setError(false);
      setResolved(undefined);
    }, [blurred, pendingKey, resolved, stopLoading]);

    useEffect(() => {
      if (srcState.status !== AsyncStatus.Success || !pendingKey) return;
      setResolved((current) => {
        if (current?.key === pendingKey && current.src === srcState.data) return current;
        return {
          key: pendingKey,
          src: srcState.data,
        };
      });
    }, [srcState, pendingKey]);

    const resolvedForCurrent = resolved?.key === requestKey ? resolved.src : undefined;
    const successForCurrent =
      pendingKey === requestKey && srcState.status === AsyncStatus.Success
        ? srcState.data
        : undefined;
    const requestInFlight = pendingKey === requestKey && srcState.status === AsyncStatus.Loading;
    const requestFailed = pendingKey === requestKey && srcState.status === AsyncStatus.Error;
    const tooLarge = requestFailed && srcState.error instanceof MediaTooLargeError;
    const waits = tooLarge && largeKey === requestKey;
    const tooLargeToPlay = tooLarge && !waits;
    const srcForCurrent = successForCurrent ?? resolvedForCurrent;
    const offersToLoad =
      !blurred &&
      !srcForCurrent &&
      (waits || (!effectiveAutoPlay && !requestInFlight && !requestFailed));

    useLayoutEffect(
      () => (srcForCurrent ? holdObjectUrl(srcForCurrent) : undefined),
      [srcForCurrent]
    );

    // Pause autoplaying videos while scrolled out of view so off-screen
    // decoders/GPU frame uploads stop immediately, resuming only if we were
    // the ones who paused it.
    const pausedByScrollRef = useRef(false);
    useEffect(() => {
      if (!effectiveAutoPlay || typeof srcForCurrent !== 'string' || !rootElement) {
        pausedByScrollRef.current = false;
        return undefined;
      }
      const root = packScrollRoot(rootElement);
      return observeIntersection(
        root,
        rootElement,
        (isIntersecting) => {
          const video = videoElementRef.current;
          if (!video) return;
          if (!isIntersecting) {
            // One the user listens to, or watches in a window of its own or
            // full screen, plays on.
            const watched =
              !video.muted ||
              document.pictureInPictureElement === video ||
              document.fullscreenElement?.contains(video);
            if (!video.paused && !watched) {
              pausedByScrollRef.current = true;
              video.pause();
            }
          } else if (pausedByScrollRef.current) {
            pausedByScrollRef.current = false;
            video.play().catch(() => undefined);
          }
        },
        '0px'
      );
    }, [effectiveAutoPlay, srcForCurrent, rootElement]);

    useEffect(() => {
      if (pendingKey === requestKey && srcState.status === AsyncStatus.Success) {
        // Every new autoplay load session starts muted.
        setAutoPlayMuted(!!autoPlay && largeKey !== requestKey);
      }
    }, [autoPlay, requestKey, pendingKey, largeKey, srcState.status]);

    const revealChipLabel = visibility.label;
    const revealTooltipText = visibility.tooltip;

    return (
      <Box className={classNames(css.RelativeBase, className)} {...props} ref={elementRef}>
        {typeof blurHash === 'string' && !load && (
          <BlurhashCanvas
            style={{ width: '100%', height: '100%' }}
            width={32}
            height={32}
            hash={blurHash}
            punch={1}
          />
        )}
        {renderThumbnail && !load && (
          <Box
            className={classNames(css.AbsoluteContainer, blurred && css.Blur)}
            alignItems="Center"
            justifyContent="Center"
          >
            {renderThumbnail()}
          </Box>
        )}
        {offersToLoad && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Button
              variant="Secondary"
              fill="Solid"
              radii="300"
              size="300"
              onClick={() => loadCurrentSrc(true)}
              before={<Icon size="Inherit" src={Icons.Play} filled />}
            >
              <Text size="B300">Watch</Text>
            </Button>
          </Box>
        )}
        {typeof srcForCurrent === 'string' && !error && (
          <Box className={classNames(css.AbsoluteContainer, blurred && css.Blur)}>
            {renderVideo({
              title: body,
              src: srcForCurrent,
              ref: applyStoredVolume,
              // It plays as soon as it can; where it must, it loads its
              // metadata first and starts then (see `startsAfterMetadata`).
              onLoadedMetadata: afterMetadata
                ? (evt) => {
                    handleLoad();
                    evt.currentTarget.play().catch(() => undefined);
                  }
                : handleLoad,
              onError: handleError,
              autoPlay: !afterMetadata,
              preload: afterMetadata ? 'metadata' : undefined,
              muted: autoPlayMuted,
              onVolumeChange: (evt) => {
                const element = evt.currentTarget;
                playAlone(element);
                if (autoPlayMuted && !element.muted) {
                  setAutoPlayMuted(false);
                }
                const next = nextVideoVolume(
                  videoVolume,
                  { volume: element.volume, muted: element.muted },
                  autoPlayMuted
                );
                if (next !== videoVolume) setVideoVolume(next);
              },
              // WebKitGTK can freeze on the seek that loops a video: there it
              // is loaded again when it ends.
              loop: loops && !loopsByRestart(),
              onEnded:
                loops && loopsByRestart() ? (evt) => restartVideo(evt.currentTarget) : undefined,
              onPause:
                loops && loopsByRestart() ? (evt) => notePause(evt.currentTarget) : undefined,
              onPlay: (evt) => {
                playAlone(evt.currentTarget);
                if (loops && loopsByRestart()) notePlay(evt.currentTarget);
              },
              // A play before the metadata has loaded is what it must not
              // get there, so its controls show once it has.
              controls: !afterMetadata || load,
            })}
          </Box>
        )}
        {blurred && !error && srcState.status !== AsyncStatus.Error && (
          // See ImageContent: the whole blurred area reveals on click/tap; the
          // chip stays as the visible affordance and keyboard control.
          // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
          <Box
            className={css.AbsoluteContainer}
            style={{ cursor: 'pointer' }}
            alignItems="Center"
            justifyContent="Center"
            onClick={visibility.reveal}
          >
            <TooltipProvider
              tooltip={
                typeof revealTooltipText === 'string' && (
                  <Tooltip variant="Secondary">
                    <Text>{revealTooltipText}</Text>
                  </Tooltip>
                )
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Chip ref={triggerRef} variant="Secondary" radii="Pill" size="500" outlined>
                  <Text size="B300">{revealChipLabel}</Text>
                </Chip>
              )}
            </TooltipProvider>
          </Box>
        )}
        {requestInFlight && !load && !blurred && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Spinner variant="Secondary" />
          </Box>
        )}
        {tooLargeToPlay && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Text size="T300">Too large to play here</Text>
          </Box>
        )}
        {(error || (requestFailed && !srcForCurrent)) && !tooLarge && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <TooltipProvider
              tooltip={
                <Tooltip variant="Critical">
                  <Text>Failed to load video!</Text>
                </Tooltip>
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="300"
                  variant="Critical"
                  fill="Soft"
                  outlined
                  radii="300"
                  onClick={handleRetry}
                  before={<Icon size="Inherit" src={Icons.Warning} filled />}
                >
                  <Text size="B300">Retry</Text>
                </Button>
              )}
            </TooltipProvider>
          </Box>
        )}
        {!load && typeof info.size === 'number' && (
          <Box
            className={css.AbsoluteFooter}
            justifyContent="SpaceBetween"
            alignContent="Center"
            gap="200"
          >
            <Badge variant="Secondary" fill="Soft">
              <Text size="L400">{millisecondsToMinutesAndSeconds(info.duration ?? 0)}</Text>
            </Badge>
            <Badge variant="Secondary" fill="Soft">
              <Text size="L400">{bytesToSize(info.size)}</Text>
            </Badge>
          </Box>
        )}
      </Box>
    );
  }
);
