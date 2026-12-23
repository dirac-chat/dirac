import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Badge, Text } from 'folds';
import type { IAudioInfo } from '../../../../types/matrix/common';
import { PlayableFile, usePlayableFile, usePlayer } from '../../../hooks/media';
import { playWhenLoaded, startsAfterMetadata } from '../../../utils/media/videoLoop';
import type { MediaControlProps } from '../../media';
import { RetryButton } from './MediaTile';

export type AudioContentProps = PlayableFile & {
  info?: IAudioInfo;
  renderMediaControl: (props: MediaControlProps) => ReactNode;
};

/** A length in seconds as a message tells it, or none. */
const toldLength = (duration: unknown): number =>
  typeof duration === 'number' && duration > 0 && duration < Infinity ? duration / 1000 : 0;

/** A sound with what plays it. Nothing of it is loaded before Play. */
export function AudioContent({ info, renderMediaControl, ...file }: AudioContentProps) {
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const { state, src, load, broken } = usePlayableFile(file);
  const player = usePlayer(audio, toldLength(info?.duration));

  /** Play was pressed, and is still to be done. */
  const pressed = useRef(false);
  useEffect(() => {
    if (!audio || !src || !pressed.current) return;
    pressed.current = false;
    playWhenLoaded(audio);
  }, [audio, src]);

  const loadAndPlay = () => {
    pressed.current = true;
    load();
  };
  const handlePlay = () => {
    if (!audio || state === 'loading') return;
    if (!src) loadAndPlay();
    else if (player.playing) audio.pause();
    else playWhenLoaded(audio);
  };

  let failure: ReactNode;
  if (state === 'failed') {
    failure = <RetryButton why="Failed to load audio!" onClick={loadAndPlay} />;
  } else if (state === 'too-large') {
    failure = (
      <Badge size="500" variant="Secondary" fill="Soft" radii="300" role="status">
        <Text as="span" size="T200">
          Too large to play here
        </Text>
      </Badge>
    );
  }

  return (
    <>
      {renderMediaControl({ player, loading: state === 'loading', onPlay: handlePlay, failure })}
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio
        ref={setAudio}
        src={src}
        preload={startsAfterMetadata() ? 'metadata' : undefined}
        onError={(evt) => {
          if (src) broken(evt.currentTarget);
        }}
        hidden
      />
    </>
  );
}
