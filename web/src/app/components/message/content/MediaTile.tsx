// What pictures, films and sound in a message have in common: the word under
// the pointer, the cover, and what stands in the place of one that did not come.

import React, { ReactNode, RefCallback } from 'react';
import classNames from 'classnames';
import {
  Badge,
  Button,
  Chip,
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
} from 'folds';
import { bytesToSize } from '../../../utils/common';
import { mediaHideActionTooltip } from '../../../state/mediaVisibility';
import type { UseMediaVisibilityResult } from '../../../state/hooks/hiddenMedia';
import * as css from './style.css';

type HintProps = {
  text: string | undefined;
  children: (ref: RefCallback<HTMLElement | SVGElement>) => ReactNode;
};

/** Says `text` beside what is in it, while the pointer or the focus is there. */
export function Hint({ text, children }: HintProps) {
  if (!text) return children(() => undefined);
  return (
    <TooltipProvider
      position="Top"
      tooltip={
        <Tooltip>
          <Text size="T200">{text}</Text>
        </Tooltip>
      }
    >
      {children}
    </TooltipProvider>
  );
}

type AskButtonProps = {
  label: string;
  icon: IconSrc;
  onClick: () => void;
};

/** What loads something that waits to be asked for. */
export function AskButton({ label, icon, onClick }: AskButtonProps) {
  return (
    <div className={css.Layer}>
      <Button
        variant="Secondary"
        fill="Solid"
        radii="300"
        size="300"
        onClick={onClick}
        before={<Icon size="50" src={icon} filled />}
      >
        <Text size="B300">{label}</Text>
      </Button>
    </div>
  );
}

type RetryButtonProps = {
  /** What went wrong, said under the pointer. */
  why: string;
  onClick: () => void;
};

export function RetryButton({ why, onClick }: RetryButtonProps) {
  return (
    <Hint text={why}>
      {(ref) => (
        <Button
          ref={ref}
          variant="Critical"
          fill="Soft"
          outlined
          radii="300"
          size="300"
          onClick={onClick}
          before={<Icon size="50" src={Icons.Warning} filled />}
        >
          <Text size="B300">Retry</Text>
        </Button>
      )}
    </Hint>
  );
}

/** Words in the middle of a tile, in the place of what does not show. */
export function TileNote({ children }: { children: ReactNode }) {
  return (
    <div className={css.Layer}>
      <Badge size="500" variant="Secondary" fill="Soft" radii="300" role="status">
        <Text as="span" size="T200">
          {children}
        </Text>
      </Badge>
    </div>
  );
}

export function TileSpinner() {
  return (
    <div className={css.Layer}>
      <Spinner variant="Secondary" size="400" />
    </div>
  );
}

/** What a tile says of its file in its lower corners. */
export function TileFoot({ start, size }: { start?: string; size: unknown }) {
  const told = typeof size === 'number' && size > 0 ? bytesToSize(size) : undefined;
  if (!start && !told) return null;
  return (
    <div className={css.Foot}>
      {start && (
        <Badge variant="Secondary" fill="Soft">
          <Text size="L400">{start}</Text>
        </Badge>
      )}
      {told && (
        <Badge className={css.FootEnd} variant="Secondary" fill="Soft">
          <Text size="L400">{told}</Text>
        </Badge>
      )}
    </div>
  );
}

/** Lies over a covered picture or film. A press anywhere on it takes it off. */
export function TileCover({ visibility }: { visibility: UseMediaVisibilityResult }) {
  return (
    // The button in it has the same press for the keyboard.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
    <div className={classNames(css.Layer, css.Cover)} onClick={visibility.reveal}>
      <Hint text={visibility.tooltip}>
        {(ref) => (
          <Chip ref={ref} variant="Secondary" radii="Pill" size="500" outlined>
            <Text size="B300">{visibility.label}</Text>
          </Chip>
        )}
      </Hint>
    </div>
  );
}

/** Puts the cover on a picture or film again. */
export function TileHideButton({ visibility }: { visibility: UseMediaVisibilityResult }) {
  const { hideAction, hideLabel, reason, hide } = visibility;
  if (!hideAction) return null;
  return (
    <IconButton
      className={css.HideButton}
      variant="Secondary"
      size="300"
      radii="Pill"
      onClick={hide}
      aria-label={hideLabel}
      title={mediaHideActionTooltip(hideAction, reason)}
    >
      <Icon size="100" src={hideAction === 'hide' ? Icons.Cross : Icons.EyeBlind} />
    </IconButton>
  );
}
