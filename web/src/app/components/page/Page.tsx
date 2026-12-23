import React, { ComponentProps, MutableRefObject, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import classNames from 'classnames';
import { Box, Line, Scroll, Text, as, color } from 'folds';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useMobileNavPortal } from '../../pages/client/ClientLayout';
import { mobileNavWrapper } from '../../pages/client/MobileLayout.css';
import { Garland } from '../../styles/christmas.css';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { PanelErrorBoundary } from '../error-boundary';
import * as css from './style.css';

type PageNavProps = {
  size?: '400' | '300';
  children: ReactNode;
};
/** The column of a list; on a phone the layer it stands in sets its width. */
export function PageNav({ size, children }: PageNavProps) {
  return (
    <Box direction="Column" shrink="No" className={size === '300' ? css.narrowNav : css.nav}>
      {children}
    </Box>
  );
}

/** A list, in the place the client layout has for it at every width. */
function ListInPlace({ children }: { children: ReactNode }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const place = useMobileNavPortal();

  const list = (
    <Box
      className={classNames(ContainerColor({ variant: 'Background' }), phone && mobileNavWrapper)}
    >
      <PanelErrorBoundary label="Navigation" fallbackContainer={PageNav}>
        {children}
      </PanelErrorBoundary>
    </Box>
  );
  return place ? createPortal(list, place) : list;
}

/** A list behind a page that has none beside it on a wide window: on a phone alone. */
export function PhoneNav({ children }: { children: ReactNode }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return phone ? <ListInPlace>{children}</ListInPlace> : null;
}

type PageRootProps = {
  nav: ReactNode;
  children: ReactNode;
};
/**
 * A list and the page opened from it: side by side, or the page over the list
 * on a phone. The list always stands in the client layout's place for it, and
 * the page here, so that neither starts over when the window crosses the
 * width of a phone.
 */
export function PageRoot({ nav, children }: PageRootProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  return (
    <>
      <ListInPlace>{nav}</ListInPlace>
      <Box grow="Yes" className={ContainerColor({ variant: 'Background' })}>
        {!phone && <Line variant="Background" size="300" direction="Vertical" />}
        <PanelErrorBoundary label="This page">{children}</PanelErrorBoundary>
      </Box>
    </>
  );
}

type HeaderProps = ComponentProps<'header'> & {
  /** Whether a line and a shadow set it off from what scrolls under it. */
  outlined?: boolean;
};

function Header({ outlined = true, className, ...props }: HeaderProps) {
  return (
    <header
      className={classNames(css.header, outlined && css.outlinedHeader, className)}
      {...props}
    />
  );
}

export function PageNavHeader({ className, ...props }: HeaderProps) {
  return <Header className={classNames(css.navHeader, Garland, className)} {...props} />;
}

type PageHeaderProps = HeaderProps & {
  /** The same room at both sides, for a header that starts with a button. */
  balance?: boolean;
};
export function PageHeader({ balance, outlined = true, className, ...props }: PageHeaderProps) {
  return (
    <Header
      outlined={outlined}
      className={classNames(
        balance ? css.balancedPageHeader : css.pageHeader,
        outlined && Garland,
        className
      )}
      {...props}
    />
  );
}

type PageNavContentProps = {
  children: ReactNode;
  /** Given the element that scrolls. */
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  'data-testid'?: string;
};
export function PageNavContent({
  children,
  scrollRef,
  'data-testid': testId,
}: PageNavContentProps) {
  return (
    <Box grow="Yes">
      <Scroll
        ref={scrollRef}
        variant="Background"
        direction="Vertical"
        size="300"
        hideTrack
        visibility="Hover"
      >
        <div className={css.navContent} data-testid={testId}>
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
      className={classNames(ContainerColor({ variant: 'Surface' }), css.column, className)}
      {...props}
      ref={ref}
    />
  );
});

export const PageContent = as<'div'>(({ as: AsContent = 'div', className, ...props }, ref) => (
  <AsContent className={classNames(css.content, className)} {...props} ref={ref} />
));

export const PageContentCenter = as<'div'>(({ as: AsCenter = 'div', className, ...props }, ref) => (
  <AsCenter className={classNames(css.contentCenter, className)} {...props} ref={ref} />
));

export const PageHeroSection = as<'div', ComponentProps<typeof Box>>(
  ({ className, ...props }, ref) => (
    <Box
      direction="Column"
      className={classNames(css.heroSection, className)}
      {...props}
      ref={ref}
    />
  )
);

type PageHeroProps = {
  icon: ReactNode;
  title: ReactNode;
  subTitle: ReactNode;
  children?: ReactNode;
};
export function PageHero({ icon, title, subTitle, children }: PageHeroProps) {
  return (
    <Box direction="Column" gap="400">
      <Box justifyContent="Center">{icon}</Box>
      <Box as="h2" direction="Column" gap="200">
        <Text as="span" size="H2" align="Center">
          {title}
        </Text>
        <Text as="span" size="T400" priority="400" align="Center">
          {subTitle}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

export function PageHeroEmpty({ children }: { children: ReactNode }) {
  return (
    <Box
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="200"
      className={classNames(ContainerColor({ variant: 'SurfaceVariant' }), css.heroEmpty)}
    >
      {children}
    </Box>
  );
}
