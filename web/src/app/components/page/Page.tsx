import React, { ComponentProps, MutableRefObject, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Box, Header, Line, Scroll, Text, as, color } from 'folds';
import classNames from 'classnames';
import { ContainerColor } from '../../styles/ContainerColor.css';
import * as css from './style.css';
import { Garland } from '../../styles/christmas.css';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { useMobileNavPortal } from '../../pages/client/ClientLayout';
import { mobileNavWrapper } from '../../pages/client/MobileLayout.css';
import { PanelErrorBoundary } from '../error-boundary';

type ClientDrawerLayoutProps = {
  children: ReactNode;
};
export function PageNav({ size, children }: ClientDrawerLayoutProps & css.PageNavVariants) {
  return (
    <Box className={css.PageNav({ size })} shrink="No">
      <Box grow="Yes" direction="Column">
        {children}
      </Box>
    </Box>
  );
}

/**
 * A phone's list in the layer behind the page, beside the rail. The
 * mobileNavWrapper makes PageNav fill the available width (overriding its
 * desktop fixed-width class). Nothing in the layouts without that layer.
 */
export function PhoneNav({ children }: { children: ReactNode }) {
  const target = useMobileNavPortal();
  if (!target) return null;
  return createPortal(
    <div className={classNames(mobileNavWrapper, ContainerColor({ variant: 'Background' }))}>
      <PanelErrorBoundary label="Navigation" fallbackContainer={PageNav}>
        {children}
      </PanelErrorBoundary>
    </div>,
    target
  );
}

type PageRootProps = {
  nav: ReactNode;
  children: ReactNode;
  mobileNavPortal?: boolean;
};

export function PageRoot({ nav, children, mobileNavPortal = true }: PageRootProps) {
  const screenSize = useScreenSizeContext();
  const mobileNavPortalTarget = useMobileNavPortal();
  const isMobile = screenSize === ScreenSize.Mobile;
  const navContent = (
    <PanelErrorBoundary label="Navigation" fallbackContainer={PageNav}>
      {nav}
    </PanelErrorBoundary>
  );
  const pageContent = <PanelErrorBoundary label="This page">{children}</PanelErrorBoundary>;

  if (isMobile) {
    // On mobile: portal the nav (channel list) into the nav layer
    // and render only the room content here in the content layer.
    // If the portal target isn't mounted yet, render nav inline as fallback.
    return (
      <>
        {mobileNavPortal && mobileNavPortalTarget ? <PhoneNav>{nav}</PhoneNav> : navContent}
        <Box grow="Yes" className={ContainerColor({ variant: 'Background' })}>
          {pageContent}
        </Box>
      </>
    );
  }

  return (
    <Box grow="Yes" className={ContainerColor({ variant: 'Background' })}>
      {navContent}
      <Line variant="Background" size="300" direction="Vertical" />
      {pageContent}
    </Box>
  );
}

export const PageNavHeader = as<'header', css.PageNavHeaderVariants>(
  ({ className, outlined, ...props }, ref) => (
    <Header
      className={classNames(css.PageNavHeader({ outlined }), Garland, className)}
      variant="Background"
      size="600"
      {...props}
      ref={ref}
    />
  )
);

export function PageNavContent({
  scrollRef,
  children,
  ...props
}: {
  children: ReactNode;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  'data-testid'?: string;
}) {
  return (
    <Box grow="Yes" direction="Column">
      <Scroll
        ref={scrollRef}
        variant="Background"
        direction="Vertical"
        size="300"
        hideTrack
        visibility="Hover"
      >
        <div className={css.PageNavContent} data-room-list {...props}>
          {children}
        </div>
      </Scroll>
    </Box>
  );
}

export const Page = as<'div'>(({ className, ...props }, ref) => {
  useAndroidSafeAreaBackground(color.Surface.Container);

  return (
    <Box
      grow="Yes"
      direction="Column"
      className={classNames(ContainerColor({ variant: 'Surface' }), css.Column, className)}
      {...props}
      ref={ref}
    />
  );
});

export const PageHeader = as<'div', css.PageHeaderVariants>(
  ({ className, outlined, balance, ...props }, ref) => (
    <Header
      as="header"
      size="600"
      className={classNames(
        css.PageHeader({ balance, outlined }),
        outlined !== false && Garland,
        className
      )}
      {...props}
      ref={ref}
    />
  )
);

export const PageContent = as<'div'>(({ className, ...props }, ref) => (
  <div className={classNames(css.PageContent, className)} {...props} ref={ref} />
));

export function PageHeroEmpty({ children }: { children: ReactNode }) {
  return (
    <Box
      className={classNames(ContainerColor({ variant: 'SurfaceVariant' }), css.PageHeroEmpty)}
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="200"
    >
      {children}
    </Box>
  );
}

export const PageHeroSection = as<'div', ComponentProps<typeof Box>>(
  ({ className, ...props }, ref) => (
    <Box
      direction="Column"
      className={classNames(css.PageHeroSection, className)}
      {...props}
      ref={ref}
    />
  )
);

export function PageHero({
  icon,
  title,
  subTitle,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  subTitle: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Box direction="Column" gap="400">
      <Box direction="Column" alignItems="Center" gap="200">
        {icon}
      </Box>
      <Box as="h2" direction="Column" gap="200" alignItems="Center">
        <Text align="Center" size="H2">
          {title}
        </Text>
        <Text align="Center" priority="400">
          {subTitle}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

export const PageContentCenter = as<'div'>(({ className, ...props }, ref) => (
  <div className={classNames(css.PageContentCenter, className)} {...props} ref={ref} />
));
