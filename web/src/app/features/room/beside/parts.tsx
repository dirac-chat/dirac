import React, { ReactNode } from 'react';
import { Button, Icon, IconSrc, Text } from 'folds';
import { AvatarBase, ModernLayout } from '../../../components/message';
import { ACT } from '../../../hooks/useMeantPress';
import * as css from './beside.css';

/** A button with words, beside what it is about. */
export function Act({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <Button size="300" radii="400" variant="Secondary" fill="Soft" onClick={onClick}>
      <Text as="span" size="B300">
        {children}
      </Text>
    </Button>
  );
}

type RowButtonProps = {
  icon: IconSrc;
  label: string;
  /** Shown to the pointer, where the row says the rest. */
  title?: string;
  /** The one that opens the message: its row's own button. */
  opens?: boolean;
  /** It does something at once: see `useMeantPress`. */
  acts?: boolean;
  onClick: () => void;
};

/** A small button at the end of a row's first line. */
export function RowButton({ icon, label, title = label, opens, acts, onClick }: RowButtonProps) {
  return (
    <button
      type="button"
      className={css.RowButton}
      data-open={opens || undefined}
      aria-label={label}
      title={title}
      onClick={onClick}
      {...(acts ? ACT : undefined)}
    >
      <Icon size="100" src={icon} />
    </button>
  );
}

/** The place of a message that is not known yet. */
export function BlankRow({ short }: { short?: boolean }) {
  return (
    <ModernLayout
      before={
        <AvatarBase>
          <div className={css.BlankPicture} />
        </AvatarBase>
      }
    >
      <div className={css.BlankWords}>
        <div className={css.Blank} style={{ width: short ? '30%' : '42%', height: 11 }} />
        <div className={css.Blank} style={{ width: short ? '55%' : '80%', height: 11 }} />
      </div>
    </ModernLayout>
  );
}

/** Before anything of the list is known. */
export function BlankRows() {
  return (
    <div className={css.Rows} role="status" aria-label="Loading">
      {[false, true, false].map((short, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <div key={index} className={css.Row}>
          <BlankRow short={short} />
        </div>
      ))}
    </div>
  );
}
