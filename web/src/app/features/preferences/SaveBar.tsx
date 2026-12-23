import React from 'react';
import { Text } from 'folds';
import { Act } from './controls';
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
  onSave,
  onDiscard,
}: {
  words?: string;
  save?: string;
  saving: Doing;
  held?: string;
  onSave: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className={css.SaveBar} role="region" aria-label="Changes not saved yet">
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
