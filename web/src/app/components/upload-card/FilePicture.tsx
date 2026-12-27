import React from 'react';
import classNames from 'classnames';
import { Chip, Icon, Icons, Spinner, Text } from 'folds';
import { useFilePreview } from '../../hooks/useFilePreview';
import type { TUploadItem } from '../../state/room/roomInputDrafts';
import { getFileName } from '../../utils/fileName';
import { kindFromType } from '../../utils/media/filePreview';
import * as css from './FileBoard.css';

/** The longer side of a preview, in pixels. */
const PREVIEW_SIZE = 640;

/** Whether a file is one that shows itself: a picture or a film. */
export const hasPicture = ({ file, compression }: TUploadItem): boolean =>
  compression?.classification.format === 'heic' ||
  file.type.startsWith('image') ||
  kindFromType(file.type) === 'video';

/** A picture or a film on the board, which can be covered for everyone. */
export function FilePicture({ item, onCover }: { item: TUploadItem; onCover: () => void }) {
  const { file, metadata } = item;
  const { preview, onError } = useFilePreview(file, PREVIEW_SIZE);
  const isFilm = kindFromType(file.type) === 'video';
  const { markedAsSpoiler } = metadata;
  // Never the browser's mark of a broken picture.
  if (preview.state === 'none' && !isFilm) return null;

  return (
    <div className={css.Picture}>
      {preview.state === 'loading' && (
        <span className={css.Sign} data-testid="upload-card-preview-loading" aria-busy>
          <Spinner variant="Secondary" size="400" />
        </span>
      )}
      {preview.state === 'none' && (
        <span className={css.Sign} data-testid="upload-card-no-preview">
          <Icon size="400" src={Icons.VideoCamera} />
        </span>
      )}
      {preview.state === 'image' && (
        <img
          className={classNames(css.Drawn, markedAsSpoiler && css.Covered)}
          src={preview.url}
          alt={getFileName(file)}
          onError={onError}
          data-testid="upload-card-preview"
        />
      )}
      {preview.state === 'image' && isFilm && (
        <span className={css.PlaySign}>
          <Icon size="400" src={Icons.Play} filled />
        </span>
      )}
      <Chip
        className={css.Cover}
        type="button"
        variant={markedAsSpoiler ? 'Warning' : 'Secondary'}
        fill="Soft"
        radii="Pill"
        aria-pressed={markedAsSpoiler}
        before={<Icon src={Icons.EyeBlind} size="50" />}
        onClick={onCover}
      >
        <Text size="B300">Spoiler</Text>
      </Chip>
    </div>
  );
}
