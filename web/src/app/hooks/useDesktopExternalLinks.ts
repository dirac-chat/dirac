import { useEffect } from 'react';
import {
  linksGoThroughPage,
  modifiedClicksGoThroughPage,
  onNavigationRefused,
  openExternalUrl,
} from '../utils/desktop';

const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

const getAnchor = (target: EventTarget | null): HTMLAnchorElement | null => {
  let element: Element | null = null;
  if (target instanceof Element) {
    element = target;
  } else if (target instanceof Node) {
    element = target.parentElement;
  }
  if (!element) return null;

  const anchor = element.closest('a[href]');
  return anchor instanceof HTMLAnchorElement ? anchor : null;
};

const getExternalAnchor = (target: EventTarget | null): HTMLAnchorElement | null => {
  const anchor = getAnchor(target);
  if (!anchor) return null;
  if (anchor.dataset.internalMention === 'true') return null;
  if (anchor.target !== '_blank') return null;
  if (anchor.hasAttribute('download')) return null;

  return anchor;
};

/** The address of a link the app's browser may open, or nothing. */
const openableUrl = (href: string): URL | undefined => {
  try {
    const url = new URL(href);
    return OPENABLE_PROTOCOLS.has(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
};

/** Whether the words of a link read as another address than it leads to. */
const readsOtherwise = (anchor: HTMLAnchorElement | null): boolean =>
  anchor?.dataset.otherAddress !== undefined;

/** Whether a click opens a spoiler within a link, and not the link. */
const opensSpoiler = ({ type, target }: MouseEvent): boolean =>
  type === 'click' &&
  target instanceof Element &&
  !!target.closest('a [data-mx-spoiler][role="button"]');

const openOutside = (url: URL, otherAddress = false) => {
  openExternalUrl(url, otherAddress).catch(() => {
    // Ignore opener failures after preventing the default browser navigation.
  });
};

export const useDesktopExternalLinks = (): void => {
  useEffect(() => {
    // Intercept in any native build (desktop and Android) — a tapped link must
    // open in the OS browser, not navigate the in-app webview. In a real browser
    // this is skipped so the anchor's target="_blank" opens a new tab natively,
    // but for a link that reads as another address, which is asked about anywhere.
    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = getExternalAnchor(event.target);
      if (!anchor || opensSpoiler(event)) return;
      const otherwise = readsOtherwise(anchor);
      if (!otherwise && !linksGoThroughPage()) return;

      const url = openableUrl(anchor.href);
      if (!url) return;

      event.preventDefault();
      openOutside(url, otherwise);
    };

    // A link clicked with a modifier key or the middle button would open in a
    // window of the webview's own (on Windows), without the app's
    // confirmation or an address bar. Such a click on a web address offers it
    // to the browser instead, as a plain click does, and on any other link it
    // does what a plain click does.
    const handleModifiedClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const middle = event.type === 'auxclick' && event.button === 1;
      const modified =
        event.type === 'click' &&
        event.button === 0 &&
        (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
      if (!middle && !modified) return;

      const anchor = getAnchor(event.target);
      if (!anchor || opensSpoiler(event)) return;
      const otherwise = readsOtherwise(anchor);
      if (!otherwise && !modifiedClicksGoThroughPage()) return;
      // The page sees the plain click alone, not this one as well.
      event.preventDefault();
      event.stopPropagation();

      const url = anchor.dataset.internalMention === 'true' ? undefined : openableUrl(anchor.href);
      if (url && url.origin !== window.location.origin) {
        openOutside(url, otherwise);
        return;
      }
      anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    };

    // The shell kept the window from leaving the app (a link without a
    // target, or a page that set its address): offer the address to the
    // browser, with the same confirmation as a link.
    const unlisten = onNavigationRefused((address) => {
      const url = openableUrl(address);
      if (url) openOutside(url);
    });

    document.addEventListener('click', handleClick, true);
    document.addEventListener('click', handleModifiedClick, true);
    document.addEventListener('auxclick', handleModifiedClick, true);
    return () => {
      unlisten();
      document.removeEventListener('click', handleClick, true);
      document.removeEventListener('click', handleModifiedClick, true);
      document.removeEventListener('auxclick', handleModifiedClick, true);
    };
  }, []);
};
