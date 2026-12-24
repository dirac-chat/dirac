// The start of the real app (`support/realApp.tsx`) with the account of
// `support/mockWorld.ts` signed in, or, with `?signed=out`, with none until
// somebody signs in on the page.
//
//   app-start.html[?signed=out]#<path>

import { MockBackend } from './support/mockBackend';
import { ME, makeWorld } from './support/mockWorld';
import { startRealApp } from './support/realApp';

const backend = new MockBackend({ account: ME, displayName: 'Wren' });
makeWorld(backend, Date.now());

if (new URLSearchParams(window.location.search).get('signed') === 'out') {
  const accounts = backend.fixture('accounts', {}, null)!;
  const account = accounts.get(ME)!;
  accounts.remove(ME);
  backend.handle('auth.loginPassword', () => {
    accounts.upsert(account);
    return { account: ME, deviceId: 'MOCKDEVICE', switched: false, sessionLeft: false };
  });
}

startRealApp(backend, {
  config: {
    defaultHomeserver: 0,
    homeserverList: ['example.org'],
    allowCustomHomeservers: true,
  },
});
