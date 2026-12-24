import React, { ReactNode } from 'react';
import { Badge, Box, Text } from 'folds';
import { shownFileName } from '../../utils/downloadName';

type FileHeaderProps = {
  body: string;
  mimeType: string;
  after?: ReactNode;
};

/** The type of a file in short, as "png", and its name. */
export function FileHeader({ body, mimeType, after }: FileHeaderProps) {
  return (
    <Box grow="Yes" alignItems="Center" gap="200">
      <Box shrink="No" data-copy="skip">
        <Badge style={{ maxWidth: '6.25rem' }} variant="Secondary" radii="Pill">
          <Text size="O400" truncate>
            {mimeType.split('/').pop()}
          </Text>
        </Badge>
      </Box>
      <Box grow="Yes">
        <Text size="T300" truncate>
          {shownFileName(body)}
        </Text>
      </Box>
      {after}
    </Box>
  );
}
