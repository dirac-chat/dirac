import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { Box, Spinner, Text, config } from 'folds';
import { clientDisplayName, useOptionalClientConfig } from '../../hooks/useClientConfig';
import { BackgroundDotPattern } from '../../styles/Patterns.css';
import { DiracMark } from '../dirac-mark';
import * as css from './SplashScreen.css';

type SplashScreenProps = {
  children?: ReactNode;
};

/** A page of its own with the app's logo and name, and below them what it is about. */
export function SplashScreen({ children }: SplashScreenProps) {
  const name = clientDisplayName(useOptionalClientConfig());
  return (
    <Box
      className={classNames(css.SplashScreen, BackgroundDotPattern)}
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="600"
    >
      <Box direction="Column" alignItems="Center" gap="300" shrink="No" data-testid="splash-brand">
        <DiracMark size={80} label={`${name} logo`} />
        <Text size="H2" align="Center" className={css.SplashScreenName}>
          {name}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

/** The same while something loads; `children` say more about it. */
export function SplashLoading({ children }: SplashScreenProps) {
  return (
    <SplashScreen>
      <Box
        direction="Column"
        alignItems="Center"
        gap="400"
        shrink="No"
        style={{ maxWidth: config.size.ModalWidth300 }}
      >
        <Box role="status" aria-label="Loading">
          <Spinner variant="Secondary" size="400" />
        </Box>
        {children}
      </Box>
    </SplashScreen>
  );
}
