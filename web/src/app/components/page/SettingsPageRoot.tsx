import React, { ReactNode, useCallback, useRef } from 'react';
import { Box, Line, color } from 'folds';
import classNames from 'classnames';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { useSwipeToRevealPanel } from '../../hooks/useSwipeToRevealPanel';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';
import { mobileNavWrapper, mobileContentOverlay } from '../../pages/client/MobileLayout.css';
import * as css from './SettingsPageRoot.css';

type SettingsPageRootProps = {
  nav: ReactNode;
  /** Visibility is independent of selection: a revealed menu retains its page. */
  pageOpen: boolean;
  hasPage: boolean;
  onPageOpenChange: (open: boolean) => void;
  children: ReactNode;
};

function MobileSettingsLayout({
  nav,
  pageOpen,
  hasPage,
  onPageOpenChange,
  children,
}: SettingsPageRootProps) {
  const layoutElementRef = useRef<HTMLDivElement | null>(null);
  const getTravel = useCallback(
    () =>
      Math.max(
        0,
        (layoutElementRef.current?.clientWidth ?? 0) - (hasPage ? MOBILE_NAV_PEEK_PX : 0)
      ),
    [hasPage]
  );
  const { rootRef, contentRef, scrimRef } = useSwipeToRevealPanel({
    isNavOpen: !pageOpen,
    setNavOpen: (open) => onPageOpenChange(!open),
    getTravel,
    canCloseNav: hasPage,
  });
  const layoutRef = useCallback(
    (node: HTMLDivElement | null) => {
      layoutElementRef.current = node;
      rootRef(node);
    },
    [rootRef]
  );
  const menuRef = useCallback(
    (node: HTMLDivElement | null) => {
      node?.toggleAttribute('inert', pageOpen);
    },
    [pageOpen]
  );
  const pageBodyRef = useCallback(
    (node: HTMLDivElement | null) => {
      node?.toggleAttribute('inert', !pageOpen);
    },
    [pageOpen]
  );

  useAndroidSafeAreaBackground(pageOpen ? color.Surface.Container : color.Background.Container);

  return (
    <div ref={layoutRef} className={css.settingsLayoutRoot}>
      <div ref={menuRef} className={css.settingsMenuLayer} data-has-page={hasPage}>
        <div className={classNames(mobileNavWrapper, ContainerColor({ variant: 'Background' }))}>
          {nav}
        </div>
      </div>
      <div
        ref={contentRef}
        className={css.settingsPageLayer}
        data-active={pageOpen}
        data-has-page={hasPage}
      >
        <div ref={pageBodyRef} className={css.settingsPageBody}>
          {children}
        </div>
        <button
          ref={scrimRef}
          type="button"
          className={mobileContentOverlay}
          data-visible={!pageOpen && hasPage}
          disabled={pageOpen || !hasPage}
          tabIndex={!pageOpen && hasPage ? 0 : -1}
          aria-label="Return to settings page"
          onClick={() => onPageOpenChange(true)}
        />
      </div>
    </div>
  );
}

/** Side-by-side on desktop; a swipeable menu and retained page on mobile. */
export function SettingsPageRoot(props: SettingsPageRootProps) {
  const screenSize = useScreenSizeContext();
  const { nav, children } = props;

  if (screenSize !== ScreenSize.Mobile) {
    return (
      <Box grow="Yes" className={ContainerColor({ variant: 'Background' })}>
        {nav}
        <Line variant="Background" size="300" direction="Vertical" />
        {children}
      </Box>
    );
  }

  return <MobileSettingsLayout {...props} />;
}
