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
const measureViewport = (): number =>
  window.visualViewport?.height ?? window.innerHeight;

export function useKeyboardHeight(): KeyboardHeight {
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [lastKeyboardHeight, setLastKeyboardHeight] = useState(cachedKeyboardHeight);
  const [viewportHeight, setViewportHeight] = useState(() => measureViewport());
  const baseHeightRef = useRef(0);

  useEffect(() => {
    const vv = window.visualViewport;

    baseHeightRef.current = Math.max(baseHeightRef.current, measureViewport());

    const handleResize = () => {
      const height = measureViewport();
      setViewportHeight(height);
      // The keyboard closing grows the viewport back; track the tallest seen as
      // the keyboard-closed baseline (also survives orientation changes).
      const base = Math.max(baseHeightRef.current, height);
      baseHeightRef.current = base;

      const next = Math.round(base - height);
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
