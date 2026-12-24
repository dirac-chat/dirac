import React, { MouseEvent, ReactNode } from 'react';
import classNames from 'classnames';
import { Button, Icon, IconSrc, Spinner, Text } from 'folds';
import { ACT } from '../../hooks/useMeantPress';
import { RoleDot } from './RoleDot';
import * as css from './act.css';

/**
 * Every button with words has this one height, corner and text size: those
 * that stand side by side differ by their color alone.
 */
export const BUTTON = { size: '300', radii: '400' } as const;
export const BUTTON_TEXT = 'B300';

type ActProps = {
  children: ReactNode;
  icon?: IconSrc;
  tone?: 'Primary' | 'Secondary' | 'Critical';
  /** It is doing it: it keeps its place and the focus, and takes no press. */
  busy?: boolean;
  disabled?: boolean;
  /** Its name for a screen reader, where its words alone do not say what it acts on. */
  label?: string;
  /** Sends the form it stands in. */
  submit?: boolean;
  /** A color shown before its words. */
  dot?: string;
  /** Whether what it opens is open; absent where it opens nothing beside it. */
  opens?: boolean;
  /** It does something for good at once: see `useMeantPress`. */
  acts?: boolean;
  className?: string;
  onClick?: (evt: MouseEvent<HTMLButtonElement>) => void;
};

/** A button with words. */
export function Act({
  children,
  icon,
  tone = 'Secondary',
  busy,
  disabled,
  label,
  submit,
  dot,
  opens,
  acts,
  className,
  onClick,
}: ActProps) {
  const before = icon ? <Icon src={icon} size="100" /> : dot && <RoleDot of={dot} />;
  const fill = tone === 'Primary' ? 'Solid' : 'Soft';
  return (
    <Button
      {...BUTTON}
      className={classNames(css.Act, className)}
      type={submit ? 'submit' : 'button'}
      variant={tone}
      fill={fill}
      before={busy ? <Spinner size="100" variant={tone} fill={fill} /> : before}
      aria-label={label}
      aria-expanded={opens}
      aria-haspopup={opens === undefined ? undefined : 'dialog'}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      disabled={disabled && !busy}
      onClick={busy ? undefined : onClick}
      {...(acts ? ACT : undefined)}
    >
      <Text as="span" size={BUTTON_TEXT}>
        {children}
      </Text>
    </Button>
  );
}
