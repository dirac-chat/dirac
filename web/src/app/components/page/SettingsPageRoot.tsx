import React, { ReactNode, useCallback, useEffect, useState } from 'react';
import { Box, Line, color } from 'folds';
import classNames from 'classnames';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { mobileNavWrapper } from '../../pages/client/MobileLayout.css';
import * as css from './SettingsPageRoot.css';

type SettingsPageRootProps = {
  /** The settings menu (sidebar). Always rendered. */
  nav: ReactNode;
  /** True when a settings page is shown over the menu (mobile only). */
  pageOpen: boolean;
  /** The active page content. Falsy/empty while on the menu. */
  children: ReactNode;
};

function MobileSettingsLayout({ nav, pageOpen, children }: SettingsPageRootProps) {
  // Keep the outgoing page mounted through its slide-out animation: only clear
  // it once the transition finishes, so the user sees it slide away rather than
  // vanish.
  const [rendered, setRendered] = useState<ReactNode>(pageOpen ? children : null);

  useEffect(() => {
    if (pageOpen) setRendered(children);
  }, [pageOpen, children]);

  const handleTransitionEnd = useCallback(() => {
    if (!pageOpen) setRendered(null);
  }, [pageOpen]);

  // Blend the Android safe-area strips with whichever layer is on top.
  useAndroidSafeAreaBackground(
    pageOpen ? color.Surface.Container : color.Background.Container
  );

  return (
    <div className={css.settingsLayoutRoot}>
      <div className={css.settingsMenuLayer}>
        <div className={classNames(mobileNavWrapper, ContainerColor({ variant: 'Background' }))}>
          {nav}
        </div>
      </div>
      <div
        className={css.settingsPageLayer}
        data-active={pageOpen}
        onTransitionEnd={handleTransitionEnd}
      >
        {rendered}
      </div>
    </div>
  );
}

/**
 * Layout shell for a settings surface.
 *
 * Desktop / tablet: classic side-by-side menu + page (matches `PageRoot`).
 *
 * Mobile: a full-screen layered view. The menu fills the screen as the base
 * layer; the active page slides in over it from the right and back out to the
 * right when dismissed — mirroring the app's main mobile nav/content slide.
 */
export function SettingsPageRoot({ nav, pageOpen, children }: SettingsPageRootProps) {
  const screenSize = useScreenSizeContext();

  if (screenSize !== ScreenSize.Mobile) {
    return (
      <Box grow="Yes" className={ContainerColor({ variant: 'Background' })}>
        {nav}
        <Line variant="Background" size="300" direction="Vertical" />
        {children}
      </Box>
    );
  }

  return (
    <MobileSettingsLayout nav={nav} pageOpen={pageOpen}>
      {children}
    </MobileSettingsLayout>
  );
}
