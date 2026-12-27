import { addPluginListener, invoke } from '@tauri-apps/api/core';
import type { Engine, EngineState } from '../plugins/own-call/engine';

// Bridge to the app's native part of Dirac's own calls
// (`src-tauri/plugins/tauri-plugin-own-calls`), in test builds for Android
// and iOS only.

export const shellEngine: Engine = {
  listen: async (call, hears) => {
    const mine =
      <T extends { call: string }>(hear: (told: T) => void) =>
      (told: T) => {
        if (told.call === call) hear(told);
      };
    const listeners = await Promise.all([
      addPluginListener('own-calls', 'state', mine<EngineState & { call: string }>(hears.state)),
      addPluginListener(
        'own-calls',
        'reaction',
        mine<{ call: string; person: string; emoji: string }>(({ person, emoji }) =>
          hears.reaction(person, emoji)
        )
      ),
      addPluginListener(
        'own-calls',
        'ended',
        mine<{ call: string; code: string; message: string }>(hears.ended)
      ),
    ]);
    return () => listeners.forEach((one) => one.unregister().catch(() => undefined));
  },
  start: ({ begin, ...start }) =>
    invoke('plugin:own-calls|start', { ...start, begin: JSON.stringify(begin) }),
  ask: (call, asked) => invoke('plugin:own-calls|ask', { call, ...asked }),
};
