// The app's native side for the device settings harness, on pages opened with
// `?app`: it reserves a file for what the backend makes and "saves" it, and
// records each call. Imported before anything that looks for the app.

type NativeCall = { cmd: string; args: unknown };

type Internals = {
  metadata: { currentWindow: { label: string }; currentWebview: { label: string } };
  transformCallback: () => number;
  invoke: (cmd: string, args?: unknown) => Promise<unknown>;
};

const PLUGIN = 'plugin:dirac-host-tauri|';

export const native = {
  calls: [] as NativeCall[],
  /** What the system's Save dialog comes to. */
  saves: 'saved' as 'saved' | 'dismissed',
};

if (new URLSearchParams(window.location.search).has('app')) {
  const internals: Internals = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      if (!cmd.startsWith(PLUGIN)) return null;
      const name = cmd.slice(PLUGIN.length);
      native.calls.push({ cmd: name, args: args ?? null });
      if (name === 'reserve_file') return { id: 'reserved-1' };
      if (name === 'save') return native.saves;
      return null;
    },
  };
  (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = internals;
}
