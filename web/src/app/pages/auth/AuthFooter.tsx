import React from 'react';
import { Box, Text } from 'folds';
import * as css from './styles.css';

export function AuthFooter() {
  return (
    <Box className={css.AuthFooter} justifyContent="Center" gap="300" wrap="Wrap">
      <Text priority="400" size="T200">
        v{__APP_VERSION__}
      </Text>
      <Text as="a" size="T200" href="https://matrix.org" target="_blank" rel="noreferrer">
        Powered by Matrix
      </Text>
    </Box>
  );
}
