import { Box, Spinner, Text, config } from 'folds';
import React, { ReactNode } from 'react';
import classNames from 'classnames';
import * as patternsCSS from '../../styles/Patterns.css';
import { clientDisplayName, useOptionalClientConfig } from '../../hooks/useClientConfig';
import { DiracMark } from '../dirac-mark';
import * as css from './SplashScreen.css';

type SplashScreenProps = {
  children: ReactNode;
};

/** A page of its own: the logo and the name, and under them what it has to say. */
export function SplashScreen({ children }: SplashScreenProps) {
  const clientConfig = useOptionalClientConfig();
  const displayName = clientDisplayName(clientConfig ?? {});

  return (
    <Box
      className={classNames(css.SplashScreen, patternsCSS.BackgroundDotPattern)}
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="600"
    >
      <Box direction="Column" shrink="No" alignItems="Center" gap="300" data-testid="splash-brand">
        <DiracMark size={80} label={`${displayName} logo`} />
        <Text className={css.SplashScreenName} size="H2" align="Center">
          {displayName}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

type SplashLoadingProps = {
  /** Shown under the spinner, when there is more to say than that it loads. */
  children?: ReactNode;
};

/** The splash while the app or an account starts. */
export function SplashLoading({ children }: SplashLoadingProps) {
  return (
    <SplashScreen>
      <Box
        direction="Column"
        shrink="No"
        alignItems="Center"
        gap="400"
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
