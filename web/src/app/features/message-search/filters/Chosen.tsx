import React, { ReactNode } from 'react';
import { Icon, Icons, Text } from 'folds';
import { IdBeside } from '../../../components/user-id';
import * as css from './pick.css';

/** A filter that is on: a click takes it off. */
export function Chosen({
  children,
  picture,
  title,
  userId,
  onOff,
}: {
  children: string;
  picture?: ReactNode;
  title?: string;
  /** Of somebody whose name does not tell who it is: beside it. */
  userId?: string;
  onOff: () => void;
}) {
  return (
    <button
      type="button"
      className={css.Chosen}
      data-plain={!picture}
      title={title}
      aria-label={`Remove ${userId ? `${children} (${userId})` : children}`}
      onClick={onOff}
    >
      {picture}
      <Text as="span" size="T200" truncate>
        {children}
      </Text>
      {userId && <IdBeside userId={userId} />}
      <Icon size="50" src={Icons.Cross} />
    </button>
  );
}
