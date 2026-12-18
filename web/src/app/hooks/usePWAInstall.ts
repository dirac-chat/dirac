import { backendRuns } from '../host/ways';
import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { pwaInstallAtom, BeforeInstallPromptEvent, PWAInstallState } from '../state/pwaInstall';
import { mobileOrTablet } from '../utils/user-agent';

const PWA_DISMISS_KEY = 'pwa_install_dismissed_at';
const DISMISS_COOLDOWN_MS = 4 * 24 * 60 * 60 * 1000; // 4 days
const PROMPT_DELAY_MS = 5000;

function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isDismissedRecently(): boolean {
  const dismissedAt = localStorage.getItem(PWA_DISMISS_KEY);
  if (!dismissedAt) return false;
  const elapsed = Date.now() - Number(dismissedAt);
  return elapsed < DISMISS_COOLDOWN_MS;
}

function shouldHandlePWAInstallPrompt(): boolean {
  // Only a real mobile browser can install a PWA — never inside the native
  // Tauri app (desktop or Android), and not when already installed/standalone.
  return mobileOrTablet() && backendRuns() !== 'app' && !isStandalone();
}

/**
 * Module-level capture of the beforeinstallprompt event.
 * The browser fires this once per page load, potentially before React mounts
 * the hook inside JotaiProvider. Storing it here ensures we never miss it.
 */
let capturedPromptEvent: BeforeInstallPromptEvent | undefined;

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e: Event) => {
    if (!shouldHandlePWAInstallPrompt()) return;

    e.preventDefault();
    capturedPromptEvent = e as BeforeInstallPromptEvent;
  });
}

export function saveDismissTimestamp(): void {
  localStorage.setItem(PWA_DISMISS_KEY, String(Date.now()));
}

/**
 * Captures the browser's `beforeinstallprompt` event and manages
 * auto-prompt visibility. Mount once inside a JotaiProvider.
 *
 * Uses a module-level listener as a safety net so the event is never
 * lost if React mounts after the browser fires it.
 */
export function usePWAInstall(): void {
  const setPWA = useSetAtom(pwaInstallAtom);

  useEffect(() => {
    if (!shouldHandlePWAInstallPrompt()) return undefined;

    const seedFromEvent = (prompt: BeforeInstallPromptEvent) => {
      // Always store the deferred prompt so the About page button works
      setPWA({ deferredPrompt: prompt, visible: false });

      // Only auto-show the modal if user hasn't dismissed recently
      if (!isDismissedRecently()) {
        const timer = setTimeout(() => {
          setPWA((prev) => {
            if (!prev) return { deferredPrompt: prompt, visible: true };
            return { ...prev, visible: true };
          });
        }, PROMPT_DELAY_MS);
        return timer;
      }
      return undefined;
    };

    // If the event already fired before this hook mounted, use it now
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (capturedPromptEvent) {
      timer = seedFromEvent(capturedPromptEvent);
    }

    // Also listen for future events (e.g. if prompt() was called and dismissed,
    // some browsers re-fire the event)
    const handler = (e: Event) => {
      if (!shouldHandlePWAInstallPrompt()) return;

      e.preventDefault();
      const prompt = e as BeforeInstallPromptEvent;
      capturedPromptEvent = prompt;
      timer = seedFromEvent(prompt);
    };

    window.addEventListener('beforeinstallprompt', handler);

    return () => {
      window.removeEventListener('beforeinstallprompt', handler);
      if (timer) clearTimeout(timer);
    };
  }, [setPWA]);
}

/**
 * Returns the current PWA install state (or undefined).
 * Use in the About page to show/hide the Install button.
 */
export function usePWAInstallState(): PWAInstallState | undefined {
  return useAtomValue(pwaInstallAtom);
}
