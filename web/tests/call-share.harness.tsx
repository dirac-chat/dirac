// The host's two controls of a call, the call view's and the status bar's, over a
// stand-in for Element Call's page in a same-origin frame: its footer, with a
// Share button that switches `data-kind` as Element Call's does. One suite
// (`call-share.browser.mjs`) mounts a call with or without screen sharing,
// presses the host's Share, takes Element Call's footer away, and presses End;
// the other (`call-held.browser.mjs`) has a phone call hold it.

import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { CallControls } from '../src/app/features/call/CallControls';
import { HeldNotice } from '../src/app/features/call/HeldNotice';
import { CallControl as StatusCallControl } from '../src/app/features/call-status/CallControl';
import { CallControl } from '../src/app/plugins/call/CallControl';
import type { CallEmbed } from '../src/app/plugins/call/CallEmbed';
import { CallRetryContextProvider } from '../src/app/hooks/useCallEmbed';
import type { CallRetry } from '../src/app/plugins/call/CallRetry';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';

document.documentElement.classList.add(configClass, varsClass);

/** Element Call's page as far as the host reads it. */
const FRAME = `<!DOCTYPE html><body><div id="footer-container" data-testid="footer-container"><div>
  <button data-testid="incall_screenshare" data-kind="secondary">Share</button>
  <button data-testid="incall_leave">Leave</button>
</div></div></body>`;

let root: Root | undefined;
let current: { control: CallControl; iframe: HTMLIFrameElement } | undefined;
/** What Element Call was asked to do with its devices, and not looked at yet. */
const sent: Record<string, unknown>[] = [];

const says = (audio: boolean, video: boolean) =>
  current?.control.onMediaState({
    detail: { data: { audio_enabled: audio, video_enabled: video } },
  } as Parameters<CallControl['onMediaState']>[0]);

const frameDocument = () => current?.iframe.contentDocument ?? undefined;

const api = {
  /**
   * Mounts a joined call whose frame was loaded with (`offered`) or without Element Call's
   * screen sharing; resolves once both controls are there.
   */
  mount: async (offered: boolean) => {
    root?.unmount();
    current?.iframe.remove();
    const iframe = document.createElement('iframe');
    iframe.title = 'Call Embed';
    iframe.srcdoc = offered
      ? FRAME
      : FRAME.replace(/<button data-testid="incall_screenshare"[^>]*>Share<\/button>/, '');
    document.body.append(iframe);
    // The frame's first, blank document loads before the fixture's.
    while (!iframe.contentDocument?.querySelector('[data-testid="incall_leave"]')) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    // Element Call's Share switches its own state, as LiveKit publishes or unpublishes.
    iframe.contentDocument
      ?.querySelector('[data-testid="incall_screenshare"]')
      ?.addEventListener('click', (event) => {
        const button = event.currentTarget as HTMLElement;
        button.dataset.kind = button.dataset.kind === 'primary' ? 'secondary' : 'primary';
      });
    const control = new CallControl(
      { microphone: true, video: false, sound: true },
      {
        send: async (_, data) => {
          sent.push(data);
          return {};
        },
      },
      iframe
    );
    control.setScreenshareOffered(offered);
    control.startObserving();
    current = { control, iframe };
    // Its first word comes before it has looked for devices.
    says(false, false);
    const listeners = new Set<() => void>();
    const embed = {
      control,
      roomId: '!call:example.org',
      leaving: false,
      connected: true,
      error: undefined,
      joined: true,
      hangup: async () => {
        // As CallEmbed.hangup: the capture ends and Share goes at once; Element Call is
        // slow to answer, so nothing else happens yet.
        control.setLeaving();
        await new Promise<void>(() => {});
      },
      onStateChange: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as CallEmbed;
    const retry = { retry: () => undefined } as unknown as CallRetry<never>;
    const container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    root.render(
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <CallRetryContextProvider value={retry as never}>
          <div id="view" style={{ maxWidth: 900 }}>
            <HeldNotice control={control} />
            <CallControls callEmbed={embed} />
          </div>
          <div id="status">
            <HeldNotice control={control} short />
            <StatusCallControl callEmbed={embed} compact={false} running />
          </div>
        </CallRetryContextProvider>
      </ScreenSizeProvider>
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  },
  /** Element Call's footer goes: a direct call the other person left, or its error page. */
  removeFooter: () => frameDocument()?.querySelector('[data-testid="footer-container"]')?.remove(),
  /** Element Call says what its devices do. */
  report: (audio: boolean, video: boolean) => says(audio, video),
  /** What Element Call was asked since the last look. */
  sent: () => sent.splice(0),
  /** A phone call holds the call, and is over. */
  hold: () => current?.control.hold(),
  resume: () => current?.control.resume(),
  /** Element Call's Share state, `primary` while sharing. */
  frameKind: () =>
    frameDocument()?.querySelector('[data-testid="incall_screenshare"]')?.getAttribute('data-kind'),
};

declare global {
  interface Window {
    callShareHarness: typeof api;
  }
}
window.callShareHarness = api;
