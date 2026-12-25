import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Chip, Icon, Icons, Text } from 'folds';
import type { IAudioInfo } from '../../../../types/matrix/common';
import { PlayableFile, usePlayableFile, usePlayer } from '../../../hooks/media';
import { playWhenLoaded, startsAfterMetadata } from '../../../utils/media/videoLoop';
import type { MediaControlProps } from '../../media';
import { Hint } from './MediaTile';

export type AudioContentProps = PlayableFile & {
  info?: IAudioInfo;
  renderMediaControl: (props: MediaControlProps) => ReactNode;
};

/** A length in seconds as a message tells it, or none. */
const toldLength = (duration: unknown): number =>
  typeof duration === 'number' && duration > 0 && duration < Infinity ? duration / 1000 : 0;

function PlayAgain({ onClick }: { onClick: () => void }) {
  return (
    <Hint text="Couldn’t load the audio." fault>
      {(ref) => (
        <Chip
          ref={ref}
          variant="Critical"
          radii="300"
          onClick={onClick}
          before={<Icon size="50" src={Icons.Warning} filled />}
        >
          <Text size="B300">Retry</Text>
        </Chip>
      )}
    </Hint>
  );
}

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
    if (!audio) return;
    if (!src) loadAndPlay();
    else if (player.playing) audio.pause();
    else playWhenLoaded(audio);
  };

  let failure: ReactNode;
  if (state === 'failed') failure = <PlayAgain onClick={loadAndPlay} />;
  if (state === 'too-large') failure = <Text size="T200">Too large to play here</Text>;

  return renderMediaControl({
    player,
    loading: state === 'loading',
    onPlay: handlePlay,
    failure,
    children: (
      // eslint-disable-next-line jsx-a11y/media-has-caption
      <audio
        ref={setAudio}
        src={src}
        preload={startsAfterMetadata() ? 'metadata' : undefined}
        onError={(evt) => broken(evt.currentTarget)}
      />
    ),
  });
}
