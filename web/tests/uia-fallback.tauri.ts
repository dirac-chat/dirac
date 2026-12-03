// Plays the app's native side for `uia-fallback.harness.tsx` when the page
// is opened with `?app`: the opener, which the suite can make fail, and a
// webview that opens no windows.
// Imported before anything that looks for the native side.

type Native = { openerFails: boolean; opened: string[] };

/** What the pages and suites use of Tauri's internals. */
type TauriInternals = {
  invoke: (
    cmd: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> }
  ) => Promise<unknown>;
  // What the plugin's channel hands the callback is untyped JSON.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transformCallback: (callback: (response: any) => void, once?: boolean) => number;
  convertFileSrc?: (path: string, protocol?: string) => string;
  [key: string]: unknown;
};

declare global {
  interface Window {
    native?: Native;
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

if (new URLSearchParams(window.location.search).has('app')) {
  const native: Native = { openerFails: false, opened: [] };
  window.native = native;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      if (cmd === 'plugin:opener|open_url') {
        if (native.openerFails) throw new Error('no browser to open');
        native.opened.push(String(args && !(args instanceof Uint8Array) ? args.url : undefined));
        return undefined;
      }
      throw new Error(`not played here: ${cmd}`);
    },
  };
  // The app's webview opens no windows of its own.
  window.open = () => null;
}

export {};
