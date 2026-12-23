import React, { CSSProperties, KeyboardEventHandler, ReactNode } from 'react';
import classNames from 'classnames';
import { Box, Chip, Icon, IconButton, Icons, ProgressBar, Spinner, Text } from 'folds';
import type { Player } from '../../hooks/media';
import { secondsToMinutesAndSeconds } from '../../utils/common';
import * as css from './MediaControls.css';

type SliderProps = {
  label: string;
  value: number;
  max: number;
  /** How far an arrow key goes; a page key goes ten times as far. */
  step: number;
  valueText?: string;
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

/** Without the dust that sums of tenths leave. */
const tidy = (value: number) => Number(value.toFixed(2));

function Slider({ label, value, max, step, valueText, className, onChange }: SliderProps) {
  const at = max > 0 ? Math.min(value / max, 1) : 0;
  const handleKey: KeyboardEventHandler = (evt) => {
    const steps = KEY_STEPS.get(evt.key);
    if (!steps) return;
    evt.preventDefault();
    onChange(tidy(Math.min(Math.max(value + steps * step, 0), max)));
  };
  return (
    <span
      className={classNames(css.Slider, className)}
      style={{ '--slider-at': at } as CSSProperties}
    >
      <ProgressBar
        className={css.SliderTrack}
        variant="Secondary"
        size="300"
        value={at}
        max={1}
        outlined
        role="presentation"
        aria-hidden
      />
      <span className={css.SliderThumb} />
      <input
        className={css.SliderInput}
        type="range"
        min={0}
        max={max}
        step="any"
        value={Math.min(value, max)}
        onChange={(evt) => onChange(evt.currentTarget.valueAsNumber)}
        onKeyDown={handleKey}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={tidy(max)}
        aria-valuenow={tidy(Math.min(value, max))}
        aria-valuetext={valueText}
      />
    </span>
  );
}

export type MediaControlProps = {
  player: Player;
  /** The file is on its way. */
  loading: boolean;
  onPlay: () => void;
  /** What stands in the place of Play when the file cannot be played. */
  failure?: ReactNode;
};

/** Play, how far it is, and how loud. */
export function MediaControl({ player, loading, onPlay, failure }: MediaControlProps) {
  const { playing, position, length, volume, muted, seek, setVolume, setMuted } = player;
  const time = `${secondsToMinutesAndSeconds(position)} / ${secondsToMinutesAndSeconds(length)}`;
  const label = playing ? 'Pause' : 'Play';

  return (
    <Box direction="Column" gap="200">
      <Slider
        label="Position"
        value={position}
        max={length}
        step={1}
        valueText={time}
        onChange={seek}
      />
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Box alignItems="Center" gap="200">
          {failure ?? (
            <Chip
              variant="Secondary"
              radii="300"
              size="500"
              onClick={onPlay}
              aria-busy={loading}
              before={
                loading ? (
                  <Spinner variant="Secondary" size="50" />
                ) : (
                  <Icon size="50" src={playing ? Icons.Pause : Icons.Play} filled={playing} />
                )
              }
            >
              <Text size="B300">{label}</Text>
            </Chip>
          )}
          <Text className={css.Time} size="T200">
            {time}
          </Text>
        </Box>
        <Box alignItems="Center" justifyContent="End" gap="100" style={{ minWidth: 0 }}>
          <IconButton
            variant="SurfaceVariant"
            size="300"
            radii="Pill"
            onClick={() => setMuted(!muted)}
            aria-label="Mute"
            aria-pressed={muted}
          >
            <Icon size="50" src={muted ? Icons.VolumeMute : Icons.VolumeHigh} />
          </IconButton>
          <Slider
            className={css.VolumeSlider}
            label="Volume"
            value={muted ? 0 : volume}
            max={1}
            step={0.1}
            onChange={setVolume}
          />
        </Box>
      </Box>
    </Box>
  );
}
