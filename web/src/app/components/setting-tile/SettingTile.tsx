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
  const titleId = givenTitleId ?? `${id}title`;
  const descriptionId = `${id}description`;
  const hasTitle = !!title;
  const hasDescription = !!description;
  const row = useMemo(
    () => ({
      titleId: hasTitle ? titleId : undefined,
      descriptionId: hasDescription ? descriptionId : undefined,
    }),
    [hasTitle, titleId, hasDescription, descriptionId]
  );

  return (
    <SettingRowContext.Provider value={row}>
      <Box
        className={stackActions ? undefined : css.SettingTileRow}
        alignItems={stackActions ? 'Start' : 'Center'}
        gap="300"
        style={stackActions ? { flexWrap: 'wrap' } : undefined}
      >
        {before && <Box shrink="No">{before}</Box>}
        <Box
          className={stackActions ? undefined : css.SettingTileText}
          grow="Yes"
          direction="Column"
          gap="100"
          style={stackActions ? { flexBasis: 0, minWidth: 0 } : undefined}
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
            className={stackActions ? undefined : css.SettingTileAfter}
            shrink="No"
            style={stackActions ? { flexBasis: '100%', minWidth: 0 } : undefined}
          >
            {after}
          </Box>
        )}
      </Box>
    </SettingRowContext.Provider>
  );
}
