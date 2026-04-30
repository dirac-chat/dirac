import React, { ComponentProps, useEffect, useState } from 'react';
import { PopOut as FoldsPopOut } from 'folds';

import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { MobileActionMenu } from '../mobile-action-menu';

type PopOutProps = ComponentProps<typeof FoldsPopOut>;

export function PopOut({ anchor, content, children, ...props }: PopOutProps) {
  const screenSize = useScreenSizeContext();
  const mobileMenu = screenSize === ScreenSize.Mobile || mobileOrTablet();
  const [dismissedAnchor, setDismissedAnchor] = useState<typeof anchor>();

  useEffect(() => {
    if (!anchor) {
      setDismissedAnchor(undefined);
    }
  }, [anchor]);

  if (anchor && mobileMenu && dismissedAnchor !== anchor) {
    return (
      <>
        {children}
        <MobileActionMenu open requestClose={() => setDismissedAnchor(anchor)}>
          {content}
        </MobileActionMenu>
      </>
    );
  }

  return (
    <FoldsPopOut anchor={anchor} content={content} {...props}>
      {children}
    </FoldsPopOut>
  );
}
