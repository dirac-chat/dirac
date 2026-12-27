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
import { hiddenMediaKey, revealedMediaKey } from '../../../state/hiddenMedia';
import { UseMediaVisibilityResult, useMediaVisibility } from '../../../state/hooks/hiddenMedia';
import * as css from './style.css';

type HintProps = {
  text: string | undefined;
  /** It tells of a failure. */
  fault?: boolean;
  /** It stands under the start of it, for something in an upper corner. */
  below?: boolean;
  children: (ref: RefCallback<HTMLElement | SVGElement>) => ReactNode;
};

/** Says `text` beside what is in it, while the pointer or the focus is there. */
export function Hint({ text, fault, below, children }: HintProps) {
  if (text === undefined) return children(() => undefined);
  return (
    <TooltipProvider
      position={below ? 'Bottom' : 'Top'}
      align={below ? 'Start' : 'Center'}
      tooltip={
        <Tooltip variant={fault ? 'Critical' : 'Secondary'}>
          <Text>{text}</Text>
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
  /** The place it waits in is drawn, where nothing else shows it. */
  framed?: boolean;
};

/** What loads something that waits to be asked for. */
export function AskButton({ label, icon, onClick, framed }: AskButtonProps) {
  return (
    <div className={framed ? css.FramedLayer : css.Layer}>
      <Button
        variant="Secondary"
        size="300"
        radii="300"
        onClick={onClick}
        before={<Icon size="Inherit" src={icon} filled />}
      >
        <Text size="B300">{label}</Text>
      </Button>
    </div>
  );
}

type TryAgainProps = {
  /** What went wrong, said under the pointer. */
  why: string;
  onClick: () => void;
};

export function TryAgainButton({ why, onClick }: TryAgainProps) {
  return (
    <div className={css.Layer}>
      <Hint text={why} fault>
        {(ref) => (
          <Button
            ref={ref}
            variant="Critical"
            fill="Soft"
            outlined
            size="300"
            radii="300"
            onClick={onClick}
            before={<Icon size="Inherit" src={Icons.Warning} filled />}
          >
            <Text size="B300">Retry</Text>
          </Button>
        )}
      </Hint>
    </div>
  );
}

/** Words in the middle of a tile, in the place of what does not show. */
export function TileNote({ small, children }: { small?: boolean; children: ReactNode }) {
  return (
    <div className={css.Layer}>
      <Text size={small ? 'T200' : 'T300'} align={small ? 'Center' : undefined}>
        {children}
      </Text>
    </div>
  );
}

/** Something is on its way; `children` say more of it. */
export function TileSpinner({ children }: { children?: ReactNode }) {
  return (
    <div className={css.Layer}>
      <Spinner variant="Secondary" />
      {children && <Text size="T200">{children}</Text>}
    </div>
  );
}

function Mark({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <Badge className={className} variant="Secondary" fill="Soft">
      <Text size="L400">{children}</Text>
    </Badge>
  );
}

/** What a tile says of its file in its lower corners, where its message tells the size. */
export function TileFoot({ start, size }: { start?: string; size: unknown }) {
  if (typeof size !== 'number') return null;
  return (
    <div className={css.Foot}>
      {start !== undefined && <Mark>{start}</Mark>}
      <Mark className={css.FootEnd}>{bytesToSize(size)}</Mark>
    </div>
  );
}

/** What a message says of who sent its picture or film, and whether that is covered. */
export type CoverProps = {
  senderId?: string;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
};

/** Whether what is at `url` is covered, by its message or by the person who sees it. */
export const useCover = (url: string, of: CoverProps): UseMediaVisibilityResult => {
  const { senderId, markedAsSpoiler, spoilerReason } = of;
  const keys = { hideKey: hiddenMediaKey(url), revealKey: revealedMediaKey(url) };
  return useMediaVisibility({ ...keys, senderId, markedAsSpoiler, spoilerReason });
};

type TileCoverProps = {
  visibility: UseMediaVisibilityResult;
  onUncover: () => void;
};

/** Lies over a covered picture or film. A press anywhere on it takes it off. */
export function TileCover({ visibility, onUncover }: TileCoverProps) {
  return (
    // The button in it has the same press for the keyboard.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
    <div className={classNames(css.Layer, css.Cover)} onClick={onUncover}>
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

/** Puts the cover on a picture, or puts it back. */
export function TileHideButton({ visibility }: { visibility: UseMediaVisibilityResult }) {
  const { hideAction, hideLabel, reason, hide } = visibility;
  if (!hideLabel) return null;
  return (
    <div className={css.HideButton}>
      <Hint text={mediaHideActionTooltip(hideAction, reason)} below>
        {(ref) => (
          <IconButton
            ref={ref}
            variant="Secondary"
            size="300"
            radii="Pill"
            onClick={hide}
            aria-label={hideLabel}
          >
            <Icon size="100" src={Icons.Cross} />
          </IconButton>
        )}
      </Hint>
    </div>
  );
}

/** Which file a picture is shown from, and how large that is, for developers. */
export function TileFileShown({ small, size }: { small: boolean; size: number }) {
  return (
    <div className={css.FileShown}>
      <Badge variant="Secondary" fill="Soft">
        <Text size="T200">{`${small ? 'Thumb' : 'Orig'} · ${bytesToSize(size)}`}</Text>
      </Badge>
    </div>
  );
}
