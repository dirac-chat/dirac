// What the start waits for longest, asked for by the page's first module
// (`boot.ts`), before the app's own code has loaded: that keeps the page busy
// for a second on a slow device, which the network and the backend's worker
// can use. Nothing here needs the page to have drawn anything.
import { backendRuns } from './app/host/ways';
import { readClientConfigAhead } from './app/state/clientConfigFile';
import { startHubAhead } from './backend/webTransport';

readClientConfigAhead();
if (backendRuns() === 'page') startHubAhead();
