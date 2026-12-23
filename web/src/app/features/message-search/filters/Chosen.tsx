import React, { ReactNode } from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './pick.css';

/** A filter that is on: a click takes it off. */
export function Chosen({
  children,
  picture,
  title,
  name,
  onOff,
}: {
  children: string;
  picture?: ReactNode;
  title?: string;
  /** Read out in place of the words, where the picture says a part of it. */
  name?: string;
  onOff: () => void;
}) {
  return (
    <button
      type="button"
      className={css.Chosen}
      data-plain={!picture}
      title={title}
      aria-label={`Remove ${name ?? children}`}
      onClick={onOff}
    >
      {picture}
      <Text as="span" size="T200" truncate>
        {children}
      </Text>
      <Icon size="50" src={Icons.Cross} />
    </button>
  );
}
