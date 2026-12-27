import React, {
  CSSProperties,
  FocusEventHandler,
  KeyboardEventHandler,
  ReactNode,
  useRef,
} from 'react';
import classNames from 'classnames';
import { Badge, Box, Chip, Icon, IconButton, Icons, ProgressBar, Spinner, Text } from 'folds';
import type { Player } from '../../hooks/media';
import { secondsToMinutesAndSeconds } from '../../utils/common';
import { sliderValue } from './sliderValue';
import * as css from './MediaControls.css';

type SliderProps = {
  label: string;
  value: number;
  max: number;
  /** What its values are multiples of. An arrow key goes this far, a page key ten times. */
  step: number;
  className?: string;
  onChange: (value: number) => void;
};

const KEY_STEPS = new Map([
  ['ArrowRight', 1],
  ['ArrowUp', 1],
  ['PageUp', 10],
  ['ArrowLeft', -1],
  ['ArrowDown', -1],
  ['PageDown', -10],
  ['Home', -Infinity],
  ['End', Infinity],
]);

/** A value from 0 to `max` that is drawn along a line. */
export function Slider({ label, value, max, step, className, onChange }: SliderProps) {
  const change = (to: number) => onChange(sliderValue(to, max, step));
  const handleKey: KeyboardEventHandler = (evt) => {
    const steps = KEY_STEPS.get(evt.key);
    if (!steps) return;
    evt.preventDefault();
    change(value + steps * step);
  };
  const thumb = useRef<HTMLSpanElement>(null);
  // A narrow card cuts off the end of the volume: the keyboard brings it into sight.
  const handleFocus: FocusEventHandler = (evt) => {
    if (!evt.currentTarget.matches(':focus-visible')) return;
    thumb.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const at = Math.min(value / max, 1);
  return (
    <div className={classNames(css.Slider, className)}>
      <ProgressBar as="div" variant="Secondary" size="300" radii="300" value={value} max={max} />
      <div className={css.ThumbRail} style={{ '--at': at } as CSSProperties}>
        <Badge
          ref={thumb}
          className={css.Thumb}
          size="300"
          variant="Secondary"
          fill="Solid"
          radii="Pill"
          outlined
        />
      </div>
      <input
        className={css.SliderInput}
        type="range"
        min={0}
        max={max}
        step="any"
        value={Math.min(value, max)}
        onChange={(evt) => change(evt.currentTarget.valueAsNumber)}
        onFocus={handleFocus}
        onKeyDown={handleKey}
        aria-label={label}
        aria-valuemax={max}
        aria-valuenow={Math.min(value, max)}
      />
    </div>
  );
}

export type MediaControlProps = {
  player: Player;
  /** The file is on its way. */
  loading: boolean;
  onPlay: () => void;
  /** What stands in the place of Play when the file cannot be played. */
  failure?: ReactNode;
  /** The element that plays. */
  children: ReactNode;
};

/** Play, how far it is, and how loud. */
export function MediaControl({ player, loading, onPlay, failure, children }: MediaControlProps) {
  const { playing, reading, position, length, volume, muted } = player;

  let sign = <Icon size="50" src={playing ? Icons.Pause : Icons.Play} filled={playing} />;
  if (loading || reading) sign = <Spinner variant="Secondary" size="50" />;

  return (
    <Box grow="Yes" direction="Column" gap="300">
      <Box alignItems="Center" gap="200">
        <Box grow="Yes" alignItems="Center" gap="200">
          {failure ?? (
            <Chip variant="Secondary" radii="300" onClick={onPlay} disabled={loading} before={sign}>
              <Text size="B300">{playing ? 'Pause' : 'Play'}</Text>
            </Chip>
          )}
          <Text size="T200">
            {`${secondsToMinutesAndSeconds(position)} / ${secondsToMinutesAndSeconds(length)}`}
          </Text>
        </Box>
        <Box alignItems="Center" gap="200">
          <IconButton
            variant="SurfaceVariant"
            size="300"
            radii="Pill"
            onClick={() => player.setMuted(!muted)}
            aria-label="Mute"
            aria-pressed={muted}
          >
            <Icon size="50" src={muted ? Icons.VolumeMute : Icons.VolumeHigh} />
          </IconButton>
          <Slider
            className={css.VolumeSlider}
            label="Volume"
            value={volume}
            max={1}
            step={0.1}
            onChange={player.setVolume}
          />
        </Box>
      </Box>
      <Slider
        label="Playback position"
        value={position}
        max={length || 1}
        step={1}
        onChange={player.seek}
      />
      {children}
    </Box>
  );
}
