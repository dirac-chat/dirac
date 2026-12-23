import React, { ReactNode, useId, useMemo } from 'react';
import { Box, Text } from 'folds';
import { BreakWord } from '../../styles/Text.css';
import { SettingRowContext } from './SettingControls';
import * as css from './SettingTile.css';

type SettingTileProps = {
  title?: ReactNode;
  /** The title's ID, for a control outside the row that is named by it too. */
  titleId?: string;
  description?: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  children?: ReactNode;
  /** Gives `after` a line of its own below the text at any width. */
  stackActions?: boolean;
};
/**
 * A row of settings. Its title and description name and describe the controls
 * in it that come from `SettingControls`.
 */
export function SettingTile({
  title,
  titleId: givenTitleId,
  description,
  before,
  after,
  children,
  stackActions,
}: SettingTileProps) {
  const id = useId();
  const titleId = title ? givenTitleId ?? `${id}title` : undefined;
  const descriptionId = description ? `${id}description` : undefined;
  const names = useMemo(() => ({ titleId, descriptionId }), [titleId, descriptionId]);

  return (
    <SettingRowContext.Provider value={names}>
      <Box
        alignItems={stackActions ? 'Start' : 'Center'}
        gap="300"
        wrap={stackActions ? 'Wrap' : undefined}
        className={stackActions ? undefined : css.SettingTileRow}
      >
        {before && <Box shrink="No">{before}</Box>}
        <Box
          grow="Yes"
          basis={stackActions ? 'No' : undefined}
          direction="Column"
          gap="100"
          className={stackActions ? undefined : css.SettingTileText}
          style={{ minWidth: 0 }}
        >
          {title && (
            <Text id={titleId} className={BreakWord} size="T300">
              {title}
            </Text>
          )}
          {description && (
            <Text id={descriptionId} className={BreakWord} size="T200" priority="300">
              {description}
            </Text>
          )}
          {children}
        </Box>
        {after && (
          <Box
            shrink="No"
            className={css.SettingTileAfter}
            style={{ flexBasis: stackActions ? '100%' : undefined }}
          >
            {after}
          </Box>
        )}
      </Box>
    </SettingRowContext.Provider>
  );
}
