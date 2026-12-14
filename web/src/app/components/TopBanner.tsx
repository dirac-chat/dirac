import React, { ReactNode } from 'react';
import { Box, Line, Text } from 'folds';
import { ContainerColor } from '../styles/ContainerColor.css';
import * as css from './TopBanner.css';

type TopBannerProps = {
  variant: 'Warning' | 'Critical';
  children: string;
  'data-testid'?: string;
};

/** A line of text across the top of the window, above all of the app. */
export function TopBanner({ variant, children, 'data-testid': testId }: TopBannerProps) {
  return (
    <div className={css.TopBanner} data-top-banner>
      <Box
        className={`${ContainerColor({ variant })} ${css.TopBannerText}`}
        alignItems="Center"
        justifyContent="Center"
        data-testid={testId}
      >
        <Text size="L400" align="Center">
          {children}
        </Text>
      </Box>
      <Line variant={variant} size="300" />
    </div>
  );
}

/**
 * The app under its banners. It is there whether one shows or not, so that
 * nothing in it is mounted again when one comes or goes.
 */
export function BelowTopBanner({ children }: { children: ReactNode }) {
  return <div className={css.BelowTopBanner}>{children}</div>;
}
