import React, { ReactNode, useCallback, useRef } from 'react';
import classNames from 'classnames';
import { color } from 'folds';
import { useAndroidSafeAreaBackground } from '../../hooks/useAndroidSafeAreaBackground';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSwipeToRevealPanel } from '../../hooks/useSwipeToRevealPanel';
import { mobileContentOverlay } from '../../pages/client/MobileLayout.css';
import { MOBILE_NAV_PEEK_PX } from '../../state/mobileNav';
import { ContainerColor } from '../../styles/ContainerColor.css';
import * as css from './SettingsColumns.css';

type SettingsColumnsProps = {
  menu: ReactNode;
  /** Whether a phone shows the page; its menu lies under it. */
  pageOpen: boolean;
  /** Whether there is a page at all: a phone's menu can stand over the last one. */
  hasPage: boolean;
  onPageOpenChange: (open: boolean) => void;
  children: ReactNode;
};

/**
 * The menu and the page side by side; on a phone's width in layers, with the
 * swipes of the client's own. One set of elements, so that a window that
 * passes a phone's width, or a tablet that is turned or shared with another
 * app, keeps what is written on the page.
 */
export function SettingsColumns({
  menu,
  pageOpen,
  hasPage,
  onPageOpenChange,
  children,
}: SettingsColumnsProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const layers = useRef<HTMLElement | null>(null);
  const getTravel = useCallback(
    () => Math.max(0, (layers.current?.clientWidth ?? 0) - (hasPage ? MOBILE_NAV_PEEK_PX : 0)),
    [hasPage]
  );
  const { rootRef, contentRef, scrimRef } = useSwipeToRevealPanel({
    isNavOpen: !pageOpen,
    setNavOpen: (open) => onPageOpenChange(!open),
    getTravel,
    canCloseNav: hasPage,
  });
  const layersRef = useCallback(
    (node: HTMLElement | null) => {
      layers.current = node;
      rootRef(node);
    },
    [rootRef]
  );
  const phoneBackground = pageOpen ? color.Surface.Container : color.Background.Container;
  useAndroidSafeAreaBackground(phone ? phoneBackground : undefined);

  return (
    <div
      ref={phone ? layersRef : undefined}
      className={
        phone ? css.Layers : classNames(css.Columns, ContainerColor({ variant: 'Background' }))
      }
    >
      <div
        className={phone ? css.MenuLayer : css.MenuColumn}
        data-has-page={hasPage}
        inert={phone && pageOpen}
      >
        <div
          className={classNames(
            phone ? css.LayerBody : css.ColumnBody,
            ContainerColor({ variant: 'Background' })
          )}
        >
          {menu}
        </div>
      </div>
      <div
        ref={phone ? contentRef : undefined}
        className={phone ? css.PageLayer : css.PageColumn}
        data-has-page={hasPage}
      >
        <div className={phone ? css.LayerBody : css.ColumnBody} inert={phone && !pageOpen}>
          {children}
        </div>
        {phone && (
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
        )}
      </div>
    </div>
  );
}
