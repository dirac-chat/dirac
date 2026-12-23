import React from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './create.css';

/** The place of a picture still to come, or the picture that was chosen. */
export function PictureButton({
  shown,
  onChoose,
  onRemove,
}: {
  shown?: string;
  onChoose: () => void;
  onRemove: () => void;
}) {
  return (
    <div className={css.PictureSpot}>
      <button
        type="button"
        className={css.Picture}
        data-chosen={!!shown}
        aria-label={shown ? 'Change the picture' : 'Add a picture'}
        onClick={onChoose}
      >
        {shown ? (
          <img className={css.PictureImage} src={shown} alt="" draggable={false} />
        ) : (
          <>
            <Icon src={Icons.Photo} size="100" />
            <Text as="span" size="T200">
              Picture
            </Text>
          </>
        )}
      </button>
      {shown && (
        <button
          type="button"
          className={css.PictureRemove}
          aria-label="Remove the picture"
          onClick={onRemove}
        >
          <Icon src={Icons.Cross} size="50" />
        </button>
      )}
    </div>
  );
}
