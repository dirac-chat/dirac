import React, { ReactNode } from 'react';
import { Button, Icon, Icons, Spinner, Text, toRem } from 'folds';
import * as css from './explore.css';

/** A button with words, of the one size they all have here. */
export function Act({
  children,
  primary,
  again,
  busy,
  label,
  submit,
  onClick,
}: {
  children: ReactNode;
  primary?: boolean;
  /** It tries once more what failed. */
  again?: boolean;
  busy?: boolean;
  /** Its name for a screen reader, where its words alone do not say what it acts on. */
  label?: string;
  submit?: boolean;
  onClick?: () => void;
}) {
  const variant = primary ? 'Primary' : 'Secondary';
  const fill = primary ? 'Solid' : 'Soft';
  const icon = again ? <Icon src={Icons.Reload} size="100" /> : undefined;
  return (
    <Button
      className={css.Act}
      type={submit ? 'submit' : 'button'}
      size="300"
      radii="400"
      variant={variant}
      fill={fill}
      before={busy ? <Spinner size="100" variant={variant} fill={fill} /> : icon}
      aria-label={label}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={busy ? undefined : onClick}
    >
      <Text as="span" size="B300">
        {children}
      </Text>
    </Button>
  );
}

/** Why something is not here, with the way to try again. */
export function Failed({
  children,
  busy,
  onRetry,
}: {
  children: ReactNode;
  busy?: boolean;
  onRetry: () => void;
}) {
  return (
    <div className={css.Notice}>
      <Icon src={Icons.Warning} size="100" />
      <Text as="span" size="T300" className={css.NoticeWords} role="alert">
        {children}
      </Text>
      <Act again busy={busy} onClick={onRetry}>
        Try again
      </Act>
    </div>
  );
}

const WAITING = [
  [236, 424],
  [380, 618],
  [354, 560],
  [330, 499],
  [304, 438],
  [276, 632],
];

/** Gray rows where a list will stand. */
export function WaitingRows() {
  return (
    <div role="status" aria-label="Loading rooms" data-waiting>
      {WAITING.map(([name, topic], index) => (
        <div key={name} className={css.Waiting} style={{ opacity: 1 - index * 0.16 }} aria-hidden>
          <span className={css.WaitingFace} />
          <span className={css.WaitingLines}>
            <span
              className={css.WaitingLine}
              style={{ height: toRem(12), width: `min(${toRem(name)}, 60%)` }}
            />
            <span
              className={css.WaitingLine}
              style={{ height: toRem(9), width: `min(${toRem(topic)}, 90%)` }}
            />
          </span>
        </div>
      ))}
    </div>
  );
}
