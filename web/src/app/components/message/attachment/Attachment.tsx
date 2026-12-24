import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { toRem } from 'folds';
import * as css from './Attachment.css';

/** A picture that would stand higher is shown within this. */
const MAX_HEIGHT = 400;

type TileProps = {
  width: number;
  height: number;
  children: ReactNode;
};

/** A picture, sticker or film: its size is known before anything has loaded. */
export function AttachmentTile({ width, height, children }: TileProps) {
  return (
    <div
      className={css.Tile}
      style={{ width: toRem(width), height: toRem(Math.min(height, MAX_HEIGHT)) }}
    >
      {children}
    </div>
  );
}

type CardProps = {
  outlined?: boolean;
  /** What stands above the rest: the type and the name of the file. */
  header?: ReactNode;
  /** A tile, which goes from edge to edge. */
  tile?: ReactNode;
  children?: ReactNode;
};

/** The ground a file is shown on, with what can be done with it. */
export function AttachmentCard({ outlined, header, tile, children }: CardProps) {
  return (
    <div className={classNames(css.Frame, outlined && css.FrameLine)}>
      {header && <div className={css.TopLine}>{header}</div>}
      {tile}
      {children && <div className={css.Below}>{children}</div>}
    </div>
  );
}
