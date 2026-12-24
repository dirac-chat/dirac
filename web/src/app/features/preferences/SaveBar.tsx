import React, { FocusEvent, useLayoutEffect, useRef } from 'react';
import { Text } from 'folds';
import { Act } from './controls';
import { useLastUsed } from './lastUsed';
import { Doing, Problem } from './useAct';
import * as css from './rows.css';

/**
 * Stays in view under what is saved together, while something of it is not
 * saved. Leaving the page keeps the changes for coming back.
 */
export function SaveBar({
  words = 'Not saved yet',
  save = 'Save',
  saving,
  /** Why it cannot be saved as it is. */
  held,
  changes,
  onSave,
  onDiscard,
}: {
  words?: string;
  save?: string;
  saving: Doing;
  held?: string;
  /** What is not saved, another value after each change. */
  changes: unknown;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<HTMLElement>(null);
  const lastUsed = useLastUsed();
  const changed = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!bar.current?.contains(lastUsed.current)) changed.current = lastUsed.current;
  }, [changes, lastUsed]);
  // It goes with the button that was pressed: the keyboard goes back to what
  // was changed last, or, once that is gone, to what it came from. Not a
  // finger, for which a field would bring up its keys.
  useLayoutEffect(() => {
    const { current } = bar;
    return () => {
      const { activeElement } = document;
      if (!current?.contains(activeElement) || !activeElement?.matches(':focus-visible')) return;
      const back = changed.current?.isConnected ? changed.current : cameFrom.current;
      back?.focus();
    };
  }, []);
  const keepWhereFrom = ({ currentTarget, relatedTarget }: FocusEvent) => {
    if (!(relatedTarget instanceof HTMLElement) || currentTarget.contains(relatedTarget)) return;
    cameFrom.current = relatedTarget;
  };
  return (
    <div
      ref={bar}
      className={css.SaveBar}
      role="region"
      aria-label="Changes not saved yet"
      onFocus={keepWhereFrom}
    >
      <div className={css.SaveWords}>
        <Text as="span" size="T300" className={css.Title}>
          {words}
        </Text>
        {held && !saving.problem && (
          <Text as="span" size="T200" priority="300" role="status">
            {held}
          </Text>
        )}
        <Problem>{saving.problem}</Problem>
      </div>
      <Act disabled={saving.busy} onClick={onDiscard}>
        Discard
      </Act>
      <Act tone="Primary" busy={saving.busy} disabled={!!held} onClick={onSave}>
        {save}
      </Act>
    </div>
  );
}
