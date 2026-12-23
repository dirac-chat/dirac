/* eslint-disable jsx-a11y/media-has-caption */
import React, { ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Badge,
  Chip,
  Icon,
  IconButton,
  Icons,
  ProgressBar,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  toRem,
} from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { Range } from 'react-range';
import { MediaTooLargeError, nativePlayableSrc } from '../../../utils/media/mediaClient';
import { startsAfterMetadata } from '../../../utils/media/videoLoop';
import { holdObjectUrl, objectUrlFor } from '../../../utils/media/objectUrls';
import { receivedBlob } from '../../../utils/media/receivedMedia';
import { useMediaShownFor, useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { IAudioInfo } from '../../../../types/matrix/common';
import {
  PlayTimeCallback,
  playAlone,
  useMediaLoading,
  useMediaPlay,
  useMediaPlayTimeCallback,
  useMediaSeek,
  useMediaVolume,
} from '../../../hooks/media';
import { useThrottle } from '../../../hooks/useThrottle';
import { secondsToMinutesAndSeconds } from '../../../utils/common';
import {
  decryptFile,
  downloadEncryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';

const PLAY_TIME_THROTTLE_OPS = {
  wait: 500,
  immediate: true,
};

type RenderMediaControlProps = {
  after: ReactNode;
  leftControl: ReactNode;
  rightControl: ReactNode;
  children: ReactNode;
};
export type AudioContentProps = {
  mimeType: string;
  url: string;
  info: IAudioInfo;
  encInfo?: EncryptedAttachmentInfo;
  renderMediaControl: (props: RenderMediaControlProps) => ReactNode;
};
export function AudioContent({
  mimeType,
  url,
  info,
  encInfo,
  renderMediaControl,
}: AudioContentProps) {
  const mx = useMediaClient();
  const shownUrls = useShownMediaUrls(mx);
  const shownFor = useMediaShownFor();
  const useAuthentication = useMediaAuthentication();

  // The current load, aborted once nobody listens: the apps' backend stops
  // a fetch nobody asks for.
  const loadingRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => loadingRef.current?.abort(), []);
  const [srcState, loadSrc] = useAsyncCallback(
    useCallback(async () => {
      loadingRef.current?.abort();
      const controller = new AbortController();
      loadingRef.current = controller;
      // The apps' backend serves the file, decrypted.
      const native = await nativePlayableSrc(mx, url, encInfo, controller.signal, shownFor);
      if (native) return native;
      const mediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');
      const fileContent = encInfo
        ? await downloadEncryptedMedia(
            mediaUrl,
            (encBuf) => decryptFile(encBuf, mimeType, encInfo),
            mx.getAccessToken()
          )
        : await downloadMedia(mediaUrl, mx.getAccessToken());
      return objectUrlFor(receivedBlob(fileContent, 'playback'));
    }, [mx, shownUrls, shownFor, url, useAuthentication, mimeType, encInfo])
  );

  const audioSrc = srcState.status === AsyncStatus.Success ? srcState.data : undefined;
  useLayoutEffect(() => (audioSrc ? holdObjectUrl(audioSrc) : undefined), [audioSrc]);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  // The file that came and could not be played.
  const [unplayable, setUnplayable] = useState(false);
  const failed = unplayable || srcState.status === AsyncStatus.Error;
  const tooLarge =
    srcState.status === AsyncStatus.Error && srcState.error instanceof MediaTooLargeError;
  // A player that failed takes a new file only when it is told to.
  const againRef = useRef(false);
  useEffect(() => {
    if (!audioSrc || !againRef.current) return;
    againRef.current = false;
    audioRef.current?.load();
  }, [audioSrc]);
  const afterMetadata = startsAfterMetadata();
  useEffect(
    () => () => {
      const audio = audioRef.current;
      if (!audio) return;
      audio.pause();
      audio.removeAttribute('src');
      audio.querySelectorAll('source').forEach((source) => source.removeAttribute('src'));
      audio.load();
    },
    []
  );

  const [currentTime, setCurrentTime] = useState(0);
  // duration in seconds. (NOTE: info.duration is in milliseconds)
  const infoDuration = info.duration ?? 0;
  const [duration, setDuration] = useState((infoDuration >= 0 ? infoDuration : 0) / 1000);

  const getAudioRef = useCallback(() => audioRef.current, []);
  const { loading } = useMediaLoading(getAudioRef);
  const { playing, setPlaying } = useMediaPlay(getAudioRef);
  const { seek } = useMediaSeek(getAudioRef);
  const { volume, mute, setMute, setVolume } = useMediaVolume(getAudioRef);
  const handlePlayTimeCallback: PlayTimeCallback = useCallback((d, ct) => {
    // A recording without its length counts as endless: as long as the message
    // says, or as far as it has played.
    setDuration((known) => (Number.isFinite(d) ? d : Math.max(known, ct)));
    setCurrentTime(ct);
  }, []);
  useMediaPlayTimeCallback(
    getAudioRef,
    useThrottle(handlePlayTimeCallback, PLAY_TIME_THROTTLE_OPS)
  );

  const handleError = () => setUnplayable(true);

  const handlePlay = () => {
    if (failed) {
      setUnplayable(false);
      againRef.current = true;
      loadSrc().catch(() => undefined);
    } else if (srcState.status === AsyncStatus.Success) {
      // Where it must wait for its metadata, it starts by itself once that
      // has loaded (see `startsAfterMetadata`).
      if (afterMetadata && (audioRef.current?.readyState ?? 0) < 1) return;
      setPlaying(!playing);
    } else if (srcState.status !== AsyncStatus.Loading) {
      loadSrc().catch(() => undefined);
    }
  };

  return renderMediaControl({
    after: (
      <Range
        label="Position"
        step={1}
        min={0}
        max={duration || 1}
        values={[currentTime]}
        onChange={(values) => {
          seek(values[0]);
          // Also before the file is there, which then starts from here.
          setCurrentTime(values[0]);
        }}
        renderTrack={(params) => (
          <div {...params.props}>
            {params.children}
            <ProgressBar
              as="div"
              variant="Secondary"
              size="300"
              min={0}
              max={duration}
              value={currentTime}
              radii="300"
            />
          </div>
        )}
        renderThumb={(params) => (
          <Badge
            size="300"
            variant="Secondary"
            fill="Solid"
            radii="Pill"
            outlined
            {...params.props}
            style={{
              ...params.props.style,
              zIndex: 0,
            }}
          />
        )}
      />
    ),
    leftControl: (
      <>
        {tooLarge && <Text size="T200">Too large to play here</Text>}
        {failed && !tooLarge && (
          <TooltipProvider
            tooltip={
              <Tooltip variant="Critical">
                <Text>Failed to load audio!</Text>
              </Tooltip>
            }
            position="Top"
            align="Center"
          >
            {(triggerRef) => (
              <Chip
                ref={triggerRef}
                onClick={handlePlay}
                variant="Critical"
                radii="300"
                before={<Icon src={Icons.Warning} size="50" filled />}
              >
                <Text size="B300">Retry</Text>
              </Chip>
            )}
          </TooltipProvider>
        )}
        {!failed && (
          <Chip
            onClick={handlePlay}
            variant="Secondary"
            radii="300"
            disabled={srcState.status === AsyncStatus.Loading}
            before={
              srcState.status === AsyncStatus.Loading || loading ? (
                <Spinner variant="Secondary" size="50" />
              ) : (
                <Icon src={playing ? Icons.Pause : Icons.Play} size="50" filled={playing} />
              )
            }
          >
            <Text size="B300">{playing ? 'Pause' : 'Play'}</Text>
          </Chip>
        )}

        <Text size="T200">{`${secondsToMinutesAndSeconds(
          currentTime
        )} / ${secondsToMinutesAndSeconds(duration)}`}</Text>
      </>
    ),
    rightControl: (
      <>
        <IconButton
          variant="SurfaceVariant"
          size="300"
          radii="Pill"
          onClick={() => setMute(!mute)}
          aria-pressed={mute}
          aria-label="Mute"
        >
          <Icon src={mute ? Icons.VolumeMute : Icons.VolumeHigh} size="50" />
        </IconButton>
        <Range
          label="Volume"
          step={0.1}
          min={0}
          max={1}
          values={[volume]}
          onChange={(values) => setVolume(values[0])}
          renderTrack={(params) => (
            <div {...params.props}>
              {params.children}
              <ProgressBar
                style={{ width: toRem(48) }}
                variant="Secondary"
                size="300"
                min={0}
                max={1}
                value={volume}
                radii="300"
              />
            </div>
          )}
          renderThumb={(params) => (
            <Badge
              size="300"
              variant="Secondary"
              fill="Solid"
              radii="Pill"
              outlined
              {...params.props}
              style={{
                ...params.props.style,
                zIndex: 0,
              }}
            />
          )}
        />
      </>
    ),
    children: (
      // It plays as soon as it can; where it must, it loads its metadata
      // first and starts then (see `startsAfterMetadata`).
      <audio
        controls={false}
        autoPlay={!afterMetadata}
        preload={afterMetadata ? 'metadata' : undefined}
        onLoadedMetadata={
          afterMetadata ? (evt) => evt.currentTarget.play().catch(() => undefined) : undefined
        }
        onError={handleError}
        onPlay={(evt) => playAlone(evt.currentTarget)}
        onVolumeChange={(evt) => playAlone(evt.currentTarget)}
        ref={audioRef}
      >
        {srcState.status === AsyncStatus.Success && (
          // The file's failure is told here, and one while it plays above.
          <source src={srcState.data} type={mimeType} onError={handleError} />
        )}
      </audio>
    ),
  });
}
