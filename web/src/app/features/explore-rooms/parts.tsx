import React, { ReactNode } from 'react';
import { Icon, Icons, Text, toRem } from 'folds';
import { Act } from '../../components/act';
import * as css from './explore.css';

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
      <Act icon={Icons.Reload} busy={busy} onClick={onRetry}>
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
