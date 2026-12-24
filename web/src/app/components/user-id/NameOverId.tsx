import React from 'react';
import { Box, Text, toRem } from 'folds';
import { OwnDirection } from '../../styles/Text.css';
import { IdBeside } from './IdBeside';

/** Somebody's name in a row of a list, with the user ID below it where `shared`. */
export function NameOverId({
  name,
  userId,
  shared,
}: {
  name: string;
  userId: string;
  shared: boolean;
}) {
  return (
    <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
      <Text
        size="T400"
        dir="auto"
        className={OwnDirection}
        style={shared ? { lineHeight: toRem(18) } : undefined}
        truncate
      >
        {name}
      </Text>
      {shared && <IdBeside userId={userId} />}
    </Box>
  );
}
