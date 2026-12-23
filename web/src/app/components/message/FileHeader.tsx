import React, { ReactNode } from 'react';
import { Badge, Box, Text } from 'folds';
import { shownFileName } from '../../utils/downloadName';
import { normalizeMimeType } from '../../utils/mimeTypes';

/** What a type is called in short: "PNG", "MPEG", "FILE" where it says nothing. */
const shortType = (mimeType: string | undefined): string => {
  const kind = normalizeMimeType(mimeType)?.split('/').pop() ?? '';
  return kind && kind !== 'octet-stream' ? kind.replace(/^x-/, '').toUpperCase() : 'FILE';
};

type FileHeaderProps = {
  body: string;
  mimeType?: string;
  after?: ReactNode;
};

/** The type and the name of a file. */
export function FileHeader({ body, mimeType, after }: FileHeaderProps) {
  const name = shownFileName(body);
  return (
    <Box alignItems="Center" gap="200">
      <Badge style={{ maxWidth: '100px' }} variant="Secondary" radii="Pill">
        <Text size="O400" truncate>
          {shortType(mimeType)}
        </Text>
      </Badge>
      <Box grow="Yes" style={{ minWidth: 0 }}>
        <Text size="T300" truncate title={name}>
          {name}
        </Text>
      </Box>
      {after}
    </Box>
  );
}
