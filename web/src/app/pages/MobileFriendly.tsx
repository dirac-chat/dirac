import React, { ReactNode } from 'react';

type MobileFriendlyClientNavProps = {
  children: ReactNode;
};

/**
 * On mobile, the nav is always rendered (visibility controlled by the layered
 * layout and swipe gesture in ClientLayout). On tablet/desktop this component
 * is transparent — it just renders children unconditionally.
 */
export function MobileFriendlyClientNav({ children }: MobileFriendlyClientNavProps) {
  // eslint-disable-next-line react/jsx-no-useless-fragment
  return <>{children}</>;
}

type MobileFriendlyPageNavProps = {
  children: ReactNode;
};

/**
 * On mobile, the page-level nav (channel list) is always rendered behind the
 * content layer. On tablet/desktop this wrapper is transparent.
 */
export function MobileFriendlyPageNav({ children }: MobileFriendlyPageNavProps) {
  // eslint-disable-next-line react/jsx-no-useless-fragment
  return <>{children}</>;
}
