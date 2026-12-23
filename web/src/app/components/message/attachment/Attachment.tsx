import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { toRem } from 'folds';
import * as css from './Attachment.css';

type AttachmentProps = {
  outlined?: boolean;
  /** What stands above the rest: the type and the name of the file. */
  header?: ReactNode;
  children: ReactNode;
};

/** A picture, sticker or film: a tile whose size is known before anything has loaded. */
export function AttachmentTile({
  width,
  height,
  bare,
  outlined,
  header,
  children,
}: AttachmentProps & { width: number; height: number; bare?: boolean }) {
  return (
    <div className={css.Attachment({ outlined, bare })} style={{ width: toRem(width) }}>
      {header && <div className={css.AttachmentHeader}>{header}</div>}
      <div style={{ height: toRem(height) }}>{children}</div>
    </div>
  );
}

/** A sound or another file. */
export function AttachmentCard({ outlined, header, children }: AttachmentProps) {
  return (
    <div className={classNames(css.Attachment({ outlined }), css.AttachmentCard)}>
      <div className={css.AttachmentHeader}>{header}</div>
      <div className={css.AttachmentBody}>{children}</div>
    </div>
  );
}
