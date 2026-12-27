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
import { RunsOn } from '../../styles/RunsOn.css';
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
export function PageNavContent({ scrollRef, ...content }: PageNavContentProps) {
  return (
    <Scroll
      ref={scrollRef}
      className={classNames(css.navScroller, RunsOn)}
      variant="Background"
      size="300"
      hideTrack
      visibility="Hover"
    >
      <div data-room-list {...content} />
    </Scroll>
  );
}

/** A part of a page that is one element with a look. */
const part = (look: string) =>
  as<'div'>(({ as: Element = 'div', ...given }, ref) => (
    <Element {...given} ref={ref} className={classNames(look, given.className)} />
  ));

const PageColumn = part(css.page);
export const Page = as<'div'>((props, ref) => {
  useAndroidSafeAreaBackground(color.Surface.Container);
  return <PageColumn {...props} ref={ref} />;
});

export const PageContent = part(css.content);
export const PageContentCenter = part(css.contentCenter);

export const PageHeroSection = as<'div', ComponentProps<typeof Box>>((props, ref) => (
  <Box {...props} ref={ref} className={classNames(css.heroSection, props.className)} />
));

type PageHeroProps = {
  icon: ReactNode;
  title: ReactNode;
  subTitle: ReactNode;
  children?: ReactNode;
};
export function PageHero({ icon, title, subTitle, children }: PageHeroProps) {
  return (
    <div className={css.hero}>
      <div className={css.heroIcon}>{icon}</div>
      <Text as="h2" size="H2" align="Center" className={css.heroWords}>
        <span>{title}</span>
        <Text as="span" priority="400">
          {subTitle}
        </Text>
      </Text>
      {children}
    </div>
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
