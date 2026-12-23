import React, { ReactElement, ReactNode } from 'react';
import { Box, Button, Line, Text } from 'folds';
import { ContainerColor } from '../styles/ContainerColor.css';
import { Announced } from './Announced';
import * as css from './TopBanner.css';

type TopBannerProps = {
  variant: 'Warning' | 'Critical';
  children: string;
  'data-testid'?: string;
  /** A button after the text. */
  action?: { label: string; onClick: () => void };
};

/** A line of text across the top of the window, above all of the app. */
export function TopBanner({ variant, children, 'data-testid': testId, action }: TopBannerProps) {
  return (
    <div className={css.TopBanner} data-top-banner>
      <Box
        className={`${ContainerColor({ variant })} ${css.TopBannerText}`}
        alignItems="Center"
        justifyContent="Center"
        data-testid={testId}
        gap="300"
      >
        <Text size="L400" align="Center">
          {children}
        </Text>
        {action && (
          <Button size="300" variant={variant} fill="Solid" radii="300" onClick={action.onClick}>
            <Text size="B300">{action.label}</Text>
          </Button>
        )}
      </Box>
      <Line variant={variant} size="300" />
    </div>
  );
}

/** Where a banner comes and goes: it is there without one too, so that each is announced. */
export function TopBannerPlace({ children }: { children: ReactElement | null }) {
  return <Announced className={children ? css.TopBannerShown : undefined}>{children}</Announced>;
}

/**
 * The app under its banners. It is there whether one shows or not, so that
 * nothing in it is mounted again when one comes or goes.
 */
export function BelowTopBanner({ children }: { children: ReactNode }) {
  return <div className={css.BelowTopBanner}>{children}</div>;
}
