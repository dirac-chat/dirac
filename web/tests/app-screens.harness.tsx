// The real app (`support/realApp.tsx`) with the account of
// `support/mockWorld.ts`, for looking at any of its screens. The clock stands
// still and nothing moves (`support/stillPage.js`).
//
//   app-screens.html?with=<variation>,<variation>&settings=<json>#<path>
//
// `path` is one of the app's own (`src/app/pages/paths.ts`). A variation
// changes the world before the app starts: `support/worldVariations.ts`.

import { MockBackend } from './support/mockBackend';
import { ME, World, makeWorld } from './support/mockWorld';
import { startRealApp } from './support/realApp';
import { StartVariation, WORLD_VARIATIONS } from './support/worldVariations';

declare global {
  interface Window {
    /** The mock backend itself, for a suite that changes what it answers. */
    mockApp: { backend: MockBackend; world: World };
    /** The page's clock (`support/stillPage.js`). */
    stillPage: {
      /** The time the page starts at. */
      START: number;
      now: () => number;
      /** Lets time pass: what is due runs. */
      pass: (ms: number) => Promise<void>;
      /** Lets time pass until nothing changes; resolves to what still moves after `limit`. */
      settle: (options?: {
        step?: number;
        quiet?: number;
        limit?: number;
      }) => Promise<string | undefined>;
      /** Where the mouse is, once it has been in the page. */
      mouse: () => [number, number] | undefined;
      /** Has `settle` wait for a promise the page cannot see. */
      load: <T>(promise: Promise<T>) => Promise<T>;
    };
  }
}

const variations = new URLSearchParams(window.location.search).get('with') ?? '';
const backend = new MockBackend({ account: ME, displayName: 'Wren' });
const world = makeWorld(backend, Date.now());
let start: StartVariation = {};
variations
  .split(',')
  .filter(Boolean)
  .forEach((name) => {
    const vary = WORLD_VARIATIONS[name as keyof typeof WORLD_VARIATIONS];
    if (!vary) throw new Error(`No variation of the world is called ${name}`);
    start = { ...start, ...vary(backend, world) };
  });
window.mockApp = { backend, world };

startRealApp(backend, {
  claim: start.claim,
  config: {
    defaultHomeserver: 0,
    homeserverList: ['example.org', 'example.net'],
    allowCustomHomeservers: true,
    featuredCommunities: {
      openAsDefault: false,
      spaces: ['#field-notes:example.org'],
      rooms: ['#general:example.org', '#upland-ponds:example.net'],
      servers: ['example.net'],
    },
  },
});
