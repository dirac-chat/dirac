import { useEffect, useRef, useState } from 'react';

// Used until a real soft-keyboard height has been measured (e.g. the very first
// emoji-board open before any keyboard has shown). A typical Android keyboard is
// ~0.35 of the viewport; this is a safe middle ground for the inline panel.
const DEFAULT_KEYBOARD_HEIGHT = 280;
// A viewport shrink smaller than this isn't the keyboard (browser chrome,
// toolbars, etc.), so we don't treat it as one.
const KEYBOARD_MIN_HEIGHT = 150;

// Cached across mounts (room switches) so the inline panel keeps a sensible
// height without re-measuring every time.
let cachedKeyboardHeight = DEFAULT_KEYBOARD_HEIGHT;

type KeyboardHeight = {
  /** Live soft-keyboard height in px; 0 while the keyboard is closed. */
  keyboardHeight: number;
  /** Last measured keyboard height, retained while the keyboard is closed. */
  lastKeyboardHeight: number;
  /** Current visible viewport height in px (shrinks while the keyboard is up). */
  viewportHeight: number;
};

/**
 * Measures the on-screen keyboard height as the amount the layout viewport
 * shrinks when the keyboard opens. Works both when the soft keyboard overlays
 * the page (visualViewport shrinks) and when the native side resizes the
 * webview for the IME (window/innerHeight shrinks — see the Android
 * windowSoftInputMode=adjustResize + IME-inset handling). The last measured
 * value is cached so a keyboard-replacement panel (emoji board) can be sized to
 * the keyboard's footprint even after the keyboard has been dismissed.
 */
const measureViewport = (): number => window.visualViewport?.height ?? window.innerHeight;

export type ViewportMeasure = {
  width: number;
  height: number;
  /** See `isTyping`. */
  typing: boolean;
};

/**
 * The height the viewport has with the keyboard closed, after a resize from
 * `before` to `now`. It is the tallest seen, but a device that was turned and
 * a window made smaller (as on an iPad) are not a keyboard that opened.
 * `keyboard` is the keyboard's height before the resize.
 */
export const closedHeight = (
  base: number,
  before: ViewportMeasure,
  now: ViewportMeasure,
  keyboard: number
): number => {
  if (now.width !== before.width) return now.height + (now.typing ? keyboard : 0);
  if (now.height < before.height && !now.typing) return now.height;
  return Math.max(base, now.height);
};

/** Whether a field, or a frame that may hold one, has the focus: a keyboard can be up. */
export const isTyping = (): boolean =>
  !!document.activeElement?.matches(
    'input:not([type="range"]), textarea, iframe, [contenteditable="true"], [contenteditable=""]'
  );

const measure = (): ViewportMeasure => ({
  width: window.innerWidth,
  height: measureViewport(),
  typing: isTyping(),
});

export function useKeyboardHeight(): KeyboardHeight {
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [lastKeyboardHeight, setLastKeyboardHeight] = useState(cachedKeyboardHeight);
  const [viewportHeight, setViewportHeight] = useState(() => measureViewport());
  const baseHeightRef = useRef(0);
  const keyboardRef = useRef(0);

  useEffect(() => {
    const vv = window.visualViewport;

    let last = measure();
    baseHeightRef.current = Math.max(baseHeightRef.current, last.height);

    const handleResize = () => {
      const now = measure();
      const { height } = now;
      setViewportHeight(height);
      const base = closedHeight(baseHeightRef.current, last, now, keyboardRef.current);
      baseHeightRef.current = base;
      last = now;

      const next = Math.round(base - height);
      keyboardRef.current = next >= KEYBOARD_MIN_HEIGHT ? next : 0;
      if (next >= KEYBOARD_MIN_HEIGHT) {
        setKeyboardHeight(next);
        if (next !== cachedKeyboardHeight) {
          cachedKeyboardHeight = next;
          setLastKeyboardHeight(next);
        }
      } else {
        setKeyboardHeight(0);
      }
    };

    vv?.addEventListener('resize', handleResize);
    window.addEventListener('resize', handleResize);
    return () => {
      vv?.removeEventListener('resize', handleResize);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  return { keyboardHeight, lastKeyboardHeight, viewportHeight };
}
