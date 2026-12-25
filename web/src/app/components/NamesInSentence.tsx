import React, { Fragment, ReactNode } from 'react';
import { Text } from 'folds';
import { othersCount } from '../utils/othersCount';

/** The words between and after the names, which stand back behind them. */
export function Faint({ children }: { children: ReactNode }) {
  return (
    <Text as="span" size="Inherit" priority="300">
      {children}
    </Text>
  );
}

/** How many are named before the rest is counted. */
const NAMED = 3;

/**
 * The people a sentence is about: "**A**", "**A** and **B**", "**A**, **B**
 * and **C**", "**A**, **B**, **C** and **2 others**". In `b` each name runs
 * its own way and turns nothing around it.
 */
export function NamesInSentence({ names }: { names: readonly string[] }) {
  const parts = names.slice(0, NAMED);
  if (names.length > NAMED) parts.push(othersCount(names.length - NAMED));
  return (
    <>
      {parts.map((part, at) => {
        let before = '';
        if (at > 0) before = at === parts.length - 1 ? ' and ' : ', ';
        return (
          // Two people can have one name.
          // eslint-disable-next-line react/no-array-index-key
          <Fragment key={at}>
            {before && <Faint>{before}</Faint>}
            <b>{part}</b>
          </Fragment>
        );
      })}
    </>
  );
}
