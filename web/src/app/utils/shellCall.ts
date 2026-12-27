import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';

// Bridge to what the app's shell does for a call that runs in the page
// (`src-tauri/plugins/tauri-plugin-call`): it keeps the call going while the
// app is not on the screen, shows it to the user there, and knows where its
// sound goes. Only where `keepsCalls` says so.

/** The call as it is now. */
export type ShellCall = {
  /** Names the call for as long as it goes on, also through a reconnect. */
  id: string;
  account: string;
  roomId: string;
  /** The room, or the person of a direct chat. */
  name: string;
  direct: boolean;
  muted: boolean;
  camera: boolean;
  /** A phone call holds it, and nothing of the user is sent any more. */
  held: boolean;
  /** When it connected, in milliseconds since the epoch. */
  since?: number;
};

/**
 * What the user asked for outside the page, and what the shell knows of the
 * phone: whether a phone call holds this one (`hold`), or none does (`resume`),
 * also as each call begins.
 */
export type AskedOfCall = {
  request: number;
  /** The call it was asked of. */
  call: string;
  what: 'mute' | 'unmute' | 'end' | 'hold' | 'resume';
};

/** A place the sound of the call can go. */
export type CallOutput = {
  id: number;
  kind: 'earpiece' | 'speaker' | 'wired' | 'bluetooth';
  /** A Bluetooth headset's own name, where it has one. */
  name?: string;
  current: boolean;
};

/** Tells the shell the call; with `answers`, after doing what that request asked for. */
export const setShellCall = (call: ShellCall, answers?: number): Promise<void> =>
  invoke('plugin:call|set_call', { call, answers });

export const endShellCall = (id: string): Promise<void> => invoke('plugin:call|end_call', { id });

/**
 * Asks the system to go on with a call that a phone call holds, where it can: then the shell
 * says `resume`.
 */
export const resumeShellCall = (): Promise<void> => invoke('plugin:call|resume_call');

/** Where the sound can go; nothing while the shell keeps no call. */
export const callOutputs = async (): Promise<CallOutput[]> =>
  (await invoke<{ outputs: CallOutput[] }>('plugin:call|outputs')).outputs;

/** Moves the sound; fails when it could not go there, and it stays where it was. */
export const chooseCallOutput = async (id: number): Promise<CallOutput[]> =>
  (await invoke<{ outputs: CallOutput[] }>('plugin:call|choose_output', { id })).outputs;

/** Opens the system's own list of places at the button in `box` (iOS). */
export const pickCallOutput = ({ x, y, width, height }: DOMRect): Promise<void> =>
  invoke('plugin:call|pick_output', { x, y, width, height });

const listen = (adding: Promise<PluginListener>): (() => void) => {
  let listener: PluginListener | undefined;
  let stopped = false;
  const remove = (one: PluginListener) =>
    one.unregister().catch((error) => {
      // eslint-disable-next-line no-console
      console.warn('could not stop listening to the call of the app:', error);
    });
  adding.then(
    (added) => {
      if (stopped) remove(added);
      else listener = added;
    },
    (error) => {
      // eslint-disable-next-line no-console
      console.error('could not listen to the call of the app:', error);
    }
  );
  return () => {
    stopped = true;
    if (listener) remove(listener);
  };
};

/**
 * Calls `handler` with what is asked of the call outside the page. `ready` resolves once it
 * hears, or cannot: what is asked before that is lost.
 */
export const onAskedOfCall = (
  handler: (asked: AskedOfCall) => void
): { ready: Promise<unknown>; stop: () => void } => {
  const adding = addPluginListener('call', 'asked', handler);
  return { ready: adding.catch(() => undefined), stop: listen(adding) };
};

/** Calls `handler` with where the sound can go whenever that changes. */
export const onCallOutputs = (handler: (outputs: CallOutput[]) => void): (() => void) =>
  listen(
    addPluginListener<{ outputs: CallOutput[] }>('call', 'outputs', ({ outputs }) =>
      handler(outputs)
    )
  );
