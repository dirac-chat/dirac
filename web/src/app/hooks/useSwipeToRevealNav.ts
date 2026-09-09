import { useSetMobileNavOpen, useMobileNavOpenValue, getMobileNavTravel } from '../state/mobileNav';
import { SwipePanelConfig, useSwipeToRevealPanel } from './useSwipeToRevealPanel';

/** Main navigation adapter; settings panels own their visibility separately. */
export function useSwipeToRevealNav(
  config: Omit<SwipePanelConfig, 'isNavOpen' | 'setNavOpen' | 'getTravel'> = {}
) {
  const setNavOpen = useSetMobileNavOpen();
  const isNavOpen = useMobileNavOpenValue();
  return useSwipeToRevealPanel({
    ...config,
    isNavOpen,
    setNavOpen,
    getTravel: getMobileNavTravel,
  });
}
