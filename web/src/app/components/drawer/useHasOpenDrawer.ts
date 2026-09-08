import { useLayoutEffect, useState } from 'react';

const hasOpenDrawer = () => !!document.querySelector('[data-vaul-drawer][data-state="open"]');

/** Pause a parent focus-trap while Radix owns focus in a portaled child drawer. */
export function useHasOpenDrawer(): boolean {
  const [open, setOpen] = useState(hasOpenDrawer);

  useLayoutEffect(() => {
    const update = () => setOpen(hasOpenDrawer());
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-state'],
    });
    update();
    return () => observer.disconnect();
  }, []);

  return open;
}
