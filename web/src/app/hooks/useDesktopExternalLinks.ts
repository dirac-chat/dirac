import { useEffect } from 'react';
import { isTauriApp, openExternalUrl } from '../utils/desktop';

const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

const getExternalAnchor = (target: EventTarget | null): HTMLAnchorElement | null => {
  let element: Element | null = null;
  if (target instanceof Element) {
    element = target;
  } else if (target instanceof Node) {
    element = target.parentElement;
  }
  if (!element) return null;

  const anchor = element.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.dataset.internalMention === 'true') return null;
  if (anchor.target !== '_blank') return null;
  if (anchor.hasAttribute('download')) return null;

  return anchor;
};

export const useDesktopExternalLinks = (): void => {
  useEffect(() => {
    // Intercept in any native build (desktop and Android) — a tapped link must
    // open in the OS browser, not navigate the in-app webview. In a real browser
    // this is skipped so the anchor's target="_blank" opens a new tab natively.
    if (!isTauriApp()) return undefined;

    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = getExternalAnchor(event.target);
      if (!anchor) return;

      const { href } = anchor;
      if (!href) return;

      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return;
      }

      if (!OPENABLE_PROTOCOLS.has(url.protocol)) return;

      event.preventDefault();
      openExternalUrl(url).catch(() => {
        // Ignore opener failures after preventing the default browser navigation.
      });
    };

    document.addEventListener('click', handleClick, true);
    return () => {
      document.removeEventListener('click', handleClick, true);
    };
  }, []);
};
