import React from 'react';
import { Chip, Icon, Icons, Text } from 'folds';
import { BoxBar } from './ReplyBar';
import * as css from './composer.css';

type EditBarProps = {
  isSaving: boolean;
  canCancel: boolean;
  onCancel: () => void;
};

/** Says that the box holds a message that is being edited. */
export function EditBar({ isSaving, canCancel, onCancel }: EditBarProps) {
  return (
    <BoxBar label="Cancel editing" onCancel={onCancel} isFixed={!canCancel}>
      <div className={css.BarWords}>
        <Icon src={Icons.Pencil} size="50" />
        <Text size="T300" truncate>
          {isSaving ? 'Saving edit…' : 'Editing Message'}
        </Text>
      </div>
    </BoxBar>
  );
}

/** Says that an edit was left open here, and goes on with it. */
export function EditWaits({ onContinue }: { onContinue?: () => void }) {
  return (
    <div className={`${css.Bar} ${css.WaitsBar}`} data-testid="edit-waits">
      <Icon src={Icons.Pencil} size="50" />
      <Text size="T300" truncate>
        Unsaved changes
      </Text>
      <Chip
        type="button"
        variant="SurfaceVariant"
        outlined
        radii="Pill"
        // The text keeps the focus until the edit takes its place.
        onMouseDown={(evt) => evt.preventDefault()}
        onClick={onContinue}
      >
        <Text size="B300">Resume editing</Text>
      </Chip>
    </div>
  );
}
