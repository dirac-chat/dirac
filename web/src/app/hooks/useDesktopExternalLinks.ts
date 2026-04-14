import { useEffect } from 'react';
import { isDesktopApp } from '../utils/desktop';

const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
let openerModulePromise: Promise<typeof import('@tauri-apps/plugin-opener')> | undefined;

const loadOpener = () => {
  if (!openerModulePromise) {
    openerModulePromise = import('@tauri-apps/plugin-opener');
  }

  return openerModulePromise;
};

const getExternalAnchor = (target: EventTarget | null): HTMLAnchorElement | null => {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!element) return null;

  const anchor = element.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.target !== '_blank') return null;
  if (anchor.hasAttribute('download')) return null;

  return anchor;
};

export const useDesktopExternalLinks = (): void => {
  useEffect(() => {
    if (!isDesktopApp()) return undefined;

    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = getExternalAnchor(event.target);
      if (!anchor) return;

      const href = anchor.href;
      if (!href) return;

      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return;
      }

      if (!OPENABLE_PROTOCOLS.has(url.protocol)) return;

      event.preventDefault();
      void loadOpener()
        .then(({ openUrl }) => openUrl(url))
        .catch(() => {
          window.open(url.toString(), '_blank', 'noopener,noreferrer');
        });
    };

    document.addEventListener('click', handleClick);
    return () => {
      document.removeEventListener('click', handleClick);
    };
  }, []);
};
